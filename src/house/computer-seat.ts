// Cloud Computer-Use Seat Worker for Company in a Box.
// Claims queued `operator_tasks`, enforces SSRF + domain allowlists + hard-stop gates
// (never solves CAPTCHAs or bypasses auth/KYC), runs in a sandboxed Chromium/Playwright seat
// when available on the VM/container, and logs every result back into `house_events`.

import { all, now, one, run, update } from '../core/db';
import { log } from '../core/log';
import { assertSafeOutboundUrl } from '../company/provisioner';
import { ingestHouseEvent } from './log';

export interface ComputerUseTask {
  id: string;
  workspace_id: string;
  test_id: string;
  kind: string;
  title: string;
  target_url: string;
  instructions: string;
  allowed_domains_json: string;
  status: string;
}

export interface ComputerUseExecutionResult {
  ok: boolean;
  status: 'completed' | 'needs_human' | 'failed';
  finalUrl: string;
  pageTitle?: string;
  textExcerpt?: string;
  reason: string;
}

const HARD_STOP_PATTERNS = [
  /captcha/i,
  /cloudflare.*turnstile/i,
  /verify you are human/i,
  /recaptcha/i,
  /hcaptcha/i,
];

/** Validate target URL against SSRF rules and optional allowedDomains list. */
export function validateComputerUseTarget(targetUrl: string, allowedDomains: string[]): string {
  const safe = assertSafeOutboundUrl(targetUrl);
  if (allowedDomains.length > 0) {
    const host = new URL(safe).hostname.toLowerCase();
    const ok = allowedDomains.some((d) => {
      const clean = d.trim().toLowerCase().replace(/^\.+/, '');
      return clean && (host === clean || host.endsWith(`.${clean}`));
    });
    if (!ok) {
      throw new Error(`Target host "${host}" is not in allowed_domains (${allowedDomains.join(', ')}).`);
    }
  }
  return safe;
}

/**
 * Default browser executor: uses Playwright Chromium on the cloud VM/container when installed,
 * navigates to the target URL, checks for CAPTCHA / human-verification hard stops, and returns
 * the observed page title and sanitized text excerpt.
 */
export async function defaultPlaywrightExecutor(task: ComputerUseTask): Promise<ComputerUseExecutionResult> {
  const allowed: string[] = (() => {
    try {
      const parsed = JSON.parse(task.allowed_domains_json || '[]');
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  })();

  const safeUrl = validateComputerUseTarget(task.target_url, allowed);

  let pw: any;
  try {
    // Dynamic import so local installs without Playwright still build and pass tests cleanly.
    const modName = 'playwright';
    pw = await import(modName);
  } catch {
    return {
      ok: false,
      status: 'needs_human',
      finalUrl: safeUrl,
      reason: 'Playwright Chromium is not installed on this host. Run inside `deploy/Dockerfile.computer-use` or a cloud VM provisioned via `deploy/vm-setup.sh`.',
    };
  }

  const browser = await pw.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const pageTitle = await page.title();
    const bodyText = String(await page.evaluate('((document.body && document.body.innerText) || "").slice(0, 4000)'));
    const finalUrl = page.url();

    if (HARD_STOP_PATTERNS.some((re) => re.test(pageTitle) || re.test(bodyText))) {
      return {
        ok: false,
        status: 'needs_human',
        finalUrl,
        pageTitle,
        textExcerpt: bodyText.slice(0, 600),
        reason: 'Stopped at CAPTCHA / human-verification gate. Complete manually in a supervised browser session.',
      };
    }

    return {
      ok: true,
      status: 'completed',
      finalUrl,
      pageTitle,
      textExcerpt: bodyText.slice(0, 1200),
      reason: `Loaded ${finalUrl} ("${pageTitle}") in cloud Chromium seat.`,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Claim and execute up to `limit` queued `operator_tasks` in the cloud Computer-Use seat,
 * updating `operator_tasks` and logging each outcome into `house_events`.
 */
export async function runQueuedComputerUseTasks(
  opts: {
    limit?: number;
    executor?: (task: ComputerUseTask) => Promise<ComputerUseExecutionResult>;
  } = {},
): Promise<{ processed: number; completed: number; needsHuman: number; failed: number }> {
  const limit = Math.max(1, Math.min(20, opts.limit ?? 3));
  const exec = opts.executor ?? defaultPlaywrightExecutor;

  const queued = await all<ComputerUseTask>(
    "SELECT * FROM operator_tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?",
    limit,
  );

  let completed = 0;
  let needsHuman = 0;
  let failed = 0;

  for (const task of queued) {
    // Atomic claim so two seat workers never double-run the same browser task.
    const claimed = await one<{ id: string }>(
      "UPDATE operator_tasks SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued' RETURNING id",
      now(),
      task.id,
    );
    if (!claimed) continue;

    let result: ComputerUseExecutionResult;
    try {
      result = await exec(task);
    } catch (err) {
      result = {
        ok: false,
        status: 'failed',
        finalUrl: task.target_url,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.status === 'completed') completed++;
    else if (result.status === 'needs_human') needsHuman++;
    else failed++;

    const ts = now();
    await update('operator_tasks', task.id, {
      status: result.status,
      live_view_note: result.reason.slice(0, 500),
      result_json: JSON.stringify(result),
      updated_at: ts,
    });

    await ingestHouseEvent({
      workspaceId: task.workspace_id,
      testId: task.test_id,
      source: 'computer_use',
      kind: `browser_${result.status}`,
      externalId: `${task.id}:${result.status}`,
      actorIdentity: result.finalUrl,
      subject: `Computer-Use (${result.status}): ${task.title}`,
      body: [result.pageTitle, result.reason, result.textExcerpt].filter(Boolean).join('\n\n'),
      metadata: { taskId: task.id, kind: task.kind, pageTitle: result.pageTitle ?? null, finalUrl: result.finalUrl },
      occurredAt: ts,
    }).catch(() => {});

    log.info('computer-use task finished', { task: task.id, test: task.test_id, status: result.status });
  }

  return { processed: completed + needsHuman + failed, completed, needsHuman, failed };
}
