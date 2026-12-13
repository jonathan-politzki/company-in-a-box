// Runtime primitives for autonomous Mini-Companies:
// 1. Train-by-Doing Apprentice Onboarding & Graduated Cadence (`daily` -> `weekly` -> `monthly` + auto-demotion)
// 2. Peer-to-Peer `@agent` Inter-Agent Mailbox (zero channel/account collision across specialist seats)
// 3. Zero-Secret Runtime Tool Forge (isolated child Node process execution with scrubbed environment)
// 4. Signed Twilio Voice & SMS Operator Line (HMAC-SHA1 + caller allowlist + DTMF PIN gate)

import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { config } from '../core/config';
import { all, getTest, insert, newId, now, one, run, tx, update } from '../core/db';
import { generateJson as defaultGenerateJson, type CostSink } from '../model/llm';
import { log } from '../core/log';
import { escapeHtml } from '../market/page-template';
import { connectCanvasNodes, ensureMiniCompany, type CompanyAgent } from './catalog';
import { companyCostSink } from './cost';
import { buildExecutiveDigest, decideSwipeCard, getUnifiedSwipeDeck } from './swipe-and-digest';

export type AgentCadence = 'daily' | 'weekly' | 'monthly';

export const CADENCE_LADDER: Record<
  AgentCadence,
  { label: string; hours: number; promoteAfterCleanApprovals: number; next: AgentCadence; demoteTo: AgentCadence }
> = {
  daily: { label: 'Apprentice (Daily check-in)', hours: 24, promoteAfterCleanApprovals: 5, next: 'weekly', demoteTo: 'daily' },
  weekly: { label: 'In a Groove (Weekly check-in)', hours: 24 * 7, promoteAfterCleanApprovals: 20, next: 'monthly', demoteTo: 'daily' },
  monthly: { label: 'Autopilot (Monthly check-in)', hours: 24 * 30, promoteAfterCleanApprovals: Number.POSITIVE_INFINITY, next: 'monthly', demoteTo: 'weekly' },
};

export const apprenticeRoleSchema = z.object({
  slug: z.string().min(2).max(36),
  name: z.string().min(2).max(80),
  title: z.string().min(2).max(80),
  department: z.enum(['executive', 'research', 'sales', 'marketing', 'product', 'operations']),
  ownedChannel: z.string().min(1).max(32),
  objective: z.string().min(10).max(500),
  grooveSteps: z.array(z.string().min(5).max(240)).min(2).max(8),
  doRules: z.array(z.string().min(5).max(240)).min(1).max(10),
  neverRules: z.array(z.string().min(5).max(240)).min(1).max(10),
  dailyActionCap: z.number().int().min(1).max(50),
  dailyBudgetUsd: z.number().min(0.5).max(25),
});

/**
 * Distill a raw operator / Computer-Use session transcript into an Apprentice specialist agent
 * (`cadence: 'daily'`, `autonomy: 'approval_required'`) wired into the Mini-Company's org chart & canvas.
 */
export async function onboardApprenticeFromTranscript(
  testId: string,
  input: { transcript: string; channelHint?: string },
  opts: { generateJson?: typeof defaultGenerateJson } = {},
) {
  const transcript = String(input.transcript ?? '').trim();
  if (transcript.length < 20) throw new Error('Paste at least a short coaching transcript or session log to onboard an apprentice role.');
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const gen = opts.generateJson ?? defaultGenerateJson;

  const sink = await companyCostSink(testId, 'apprentice-onboard');

  let distilled: z.infer<typeof apprenticeRoleSchema>;
  try {
    distilled = await gen({
      ctx: sink,
      playbook: 'apprentice-onboard',
      modelOverride: bp.model_smart ?? undefined,
      vendorOverride: bp.model_provider,
      baseUrlOverride: bp.model_base_url ?? undefined,
      input: {
        company_name: bp.display_name,
        north_star: bp.north_star,
        channel_hint: input.channelHint ?? null,
        raw_training_transcript: transcript.slice(0, 24_000),
      },
      schema: apprenticeRoleSchema,
    });
  } finally {
    await sink.release();
  }

  const slug = distilled.slug.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'apprentice';
  const instructions = [
    `Objective: ${distilled.objective}`,
    `Owned Surface: ${distilled.ownedChannel} (never open another specialist's signed-in account; message them on the @agent bus instead).`,
    '',
    'Groove Steps:',
    ...distilled.grooveSteps.map((s, i) => `${i + 1}. ${s}`),
    '',
    'Owner Do Rules:',
    ...distilled.doRules.map((r) => `- DO: ${r}`),
    '',
    'Owner Never-Do Corrections:',
    ...distilled.neverRules.map((r) => `- NEVER: ${r}`),
  ].join('\n');

  const chief = await one<{ id: string }>("SELECT id FROM company_agents WHERE test_id = ? AND department = 'executive' LIMIT 1", testId);
  const existing = await one<{ id: string }>('SELECT id FROM company_agents WHERE test_id = ? AND slug = ?', testId, slug);
  const t = now();
  let agentId: string;

  if (existing) {
    agentId = existing.id;
    await update('company_agents', agentId, {
      name: distilled.name,
      title: distilled.title,
      department: distilled.department,
      owned_channel: distilled.ownedChannel,
      role_summary: distilled.objective.slice(0, 300),
      instructions,
      budget_usd: distilled.dailyBudgetUsd,
      daily_action_cap: distilled.dailyActionCap,
      cadence: 'daily',
      autonomy: 'approval_required',
      training_playbook_json: JSON.stringify(distilled),
      enabled: 1,
      updated_at: t,
    });
  } else {
    agentId = newId('agt');
    await insert('company_agents', {
      id: agentId,
      test_id: testId,
      workspace_id: bp.workspace_id,
      slug,
      name: distilled.name,
      title: distilled.title,
      department: distilled.department,
      reports_to_id: chief?.id ?? null,
      adapter_kind: 'builtin_llm',
      adapter_config_json: '{}',
      role_summary: distilled.objective.slice(0, 300),
      instructions,
      subscribe_signals_json: JSON.stringify([distilled.ownedChannel]),
      produce_actions_json: JSON.stringify(['email_outreach', 'social_post']),
      connectors_json: JSON.stringify([distilled.ownedChannel]),
      schedule_cron: null,
      heartbeat_minutes: 60,
      model_tier: 'smart',
      budget_usd: distilled.dailyBudgetUsd,
      spent_usd: 0,
      autonomy: 'approval_required',
      enabled: 1,
      clean_approvals: 0,
      skipped_drafts: 0,
      pos_x: 520,
      pos_y: 420,
      cadence: 'daily',
      owned_channel: distilled.ownedChannel,
      daily_action_cap: distilled.dailyActionCap,
      consecutive_errors: 0,
      training_playbook_json: JSON.stringify(distilled),
      created_at: t,
      updated_at: t,
    });

    const nodeId = newId('nd');
    await insert('company_canvas_nodes', {
      id: nodeId,
      test_id: testId,
      workspace_id: bp.workspace_id,
      kind: 'agent',
      subtype: slug,
      label: distilled.name,
      ref_id: agentId,
      pos_x: 520,
      pos_y: 420,
      config_json: '{}',
      status: 'ready',
      created_at: t,
      updated_at: t,
    });
    if (chief?.id) {
      const chiefNode = await one<{ id: string }>('SELECT id FROM company_canvas_nodes WHERE test_id = ? AND ref_id = ?', testId, chief.id);
      if (chiefNode) await connectCanvasNodes(testId, chiefNode.id, nodeId, 'reports_to', 'directs').catch(() => {});
    }
    const gateNode = await one<{ id: string }>("SELECT id FROM company_canvas_nodes WHERE test_id = ? AND kind = 'gate' LIMIT 1", testId);
    if (gateNode) await connectCanvasNodes(testId, nodeId, gateNode.id, 'approval', 'review').catch(() => {});
  }

  return { agentId, slug, cadence: 'daily' as AgentCadence, playbook: distilled };
}

/**
 * Evaluate graduated check-in cadence (`daily` -> `weekly` -> `monthly`) or auto-demote one rung on block/errors.
 */
export async function recordAgentOutcomeAndAdjustCadence(
  agentId: string,
  outcome: 'clean_run' | 'blocked_or_error',
): Promise<{ previousCadence: AgentCadence; cadence: AgentCadence; changed: boolean }> {
  const row = await one<CompanyAgent & { cadence?: AgentCadence; consecutive_errors?: number }>(
    'SELECT * FROM company_agents WHERE id = ?',
    agentId,
  );
  if (!row) throw new Error(`No agent ${agentId}`);
  const prev: AgentCadence = row.cadence ?? 'daily';
  const spec = CADENCE_LADDER[prev];

  if (outcome === 'blocked_or_error') {
    const errs = Number(row.consecutive_errors ?? 0) + 1;
    const nextCadence = errs >= 2 ? spec.demoteTo : prev;
    await update('company_agents', agentId, {
      consecutive_errors: errs,
      cadence: nextCadence,
      updated_at: now(),
    });
    return { previousCadence: prev, cadence: nextCadence, changed: nextCadence !== prev };
  }

  const nextCadence =
    row.clean_approvals >= spec.promoteAfterCleanApprovals && row.skipped_drafts <= Math.floor(row.clean_approvals * 0.25)
      ? spec.next
      : prev;
  await update('company_agents', agentId, {
    consecutive_errors: 0,
    cadence: nextCadence,
    updated_at: now(),
  });
  return { previousCadence: prev, cadence: nextCadence, changed: nextCadence !== prev };
}

// ---------- 2. Peer-to-Peer `@agent` Inter-Agent Mailbox ----------

export async function sendAgentBusMessage(
  testId: string,
  input: { fromAgentSlug: string; toAgentSlug: string; subject: string; body: string },
) {
  const bp = await ensureMiniCompany(testId);
  const fromSlug = input.fromAgentSlug.trim().toLowerCase().replace(/^@/, '');
  const toSlug = input.toAgentSlug.trim().toLowerCase().replace(/^@/, '');
  if (!fromSlug || !toSlug || fromSlug === toSlug) throw new Error('Specify distinct fromAgentSlug and toAgentSlug.');
  const recipient = await one<{ id: string }>('SELECT id FROM company_agents WHERE test_id = ? AND slug = ? AND enabled = 1', testId, toSlug);
  if (!recipient) throw new Error(`No active teammate @${toSlug} in this company.`);

  const id = newId('amsg');
  await insert('company_agent_messages', {
    id,
    workspace_id: bp.workspace_id,
    test_id: testId,
    from_agent_slug: fromSlug,
    to_agent_slug: toSlug,
    subject: input.subject.trim().slice(0, 160) || 'Teammate request',
    body: input.body.trim().slice(0, 4000),
    reply_body: null,
    status: 'unread',
    created_at: now(),
    replied_at: null,
  });
  return { id, from: fromSlug, to: toSlug, status: 'unread' as const };
}

export async function replyAgentBusMessage(testId: string, messageId: string, replyBody: string) {
  const msg = await one<{ id: string }>('SELECT id FROM company_agent_messages WHERE id = ? AND test_id = ?', messageId, testId);
  if (!msg) throw new Error(`No agent message ${messageId}`);
  await update('company_agent_messages', messageId, {
    reply_body: replyBody.trim().slice(0, 4000),
    status: 'replied',
    replied_at: now(),
  });
  return { id: messageId, status: 'replied' as const };
}

export async function listAgentBusMessages(testId: string, toAgentSlug?: string) {
  if (toAgentSlug) {
    return all<any>(
      'SELECT * FROM company_agent_messages WHERE test_id = ? AND to_agent_slug = ? ORDER BY created_at DESC LIMIT 30',
      testId,
      toAgentSlug.trim().toLowerCase().replace(/^@/, ''),
    );
  }
  return all<any>('SELECT * FROM company_agent_messages WHERE test_id = ? ORDER BY created_at DESC LIMIT 50', testId);
}

export async function formatTeammateRosterForPrompt(testId: string, selfSlug: string): Promise<string> {
  const [peers, inbox] = await Promise.all([
    all<{ slug: string; title: string; owned_channel: string | null; cadence: string; role_summary: string }>(
      'SELECT slug, title, owned_channel, cadence, role_summary FROM company_agents WHERE test_id = ? AND enabled = 1 ORDER BY created_at',
      testId,
    ),
    all<{ id: string; from_agent_slug: string; subject: string; body: string }>(
      "SELECT id, from_agent_slug, subject, body FROM company_agent_messages WHERE test_id = ? AND to_agent_slug = ? AND status = 'unread' ORDER BY created_at LIMIT 8",
      testId,
      selfSlug,
    ),
  ]);

  const others = peers.filter((p) => p.slug !== selfSlug);
  const lines: string[] = [];
  if (others.length > 0) {
    lines.push('## Teammate Directory (never open another specialist’s social/account seat; message them via `@slug`):');
    for (const p of others) {
      lines.push(`- @${p.slug} (${p.title}${p.owned_channel ? `, surface: ${p.owned_channel}` : ''}, cadence: ${p.cadence || 'daily'}): ${p.role_summary}`);
    }
  }
  if (inbox.length > 0) {
    lines.push('', '## Unread Teammate Requests in Your Inbox:');
    for (const m of inbox) {
      lines.push(`- [${m.id}] from @${m.from_agent_slug} — "${m.subject}": ${m.body}`);
    }
  }
  return lines.join('\n');
}

// ---------- 3. Zero-Secret Runtime Tool Forge (`data/forged/<testId>/<name>.mjs`) ----------

const VALID_TOOL_NAME = /^[a-z][a-z0-9_-]{1,39}$/;
const MAX_FORGED_CODE_BYTES = 32_000;
const MAX_FORGED_OUTPUT_BYTES = 24_000;

export async function forgeCompanyTool(
  testId: string,
  input: {
    name: string;
    description: string;
    codeMjs: string;
    sampleInput?: Record<string, unknown>;
  },
) {
  const name = String(input.name ?? '').trim();
  if (!VALID_TOOL_NAME.test(name)) {
    throw new Error('Tool name must match /^[a-z][a-z0-9_-]{1,39}$/ (e.g. "parse_rate_sheet").');
  }
  const codeMjs = String(input.codeMjs ?? '').trim();
  if (codeMjs.length < 15 || codeMjs.length > MAX_FORGED_CODE_BYTES) {
    throw new Error(`Forged tool code must be between 15 and ${MAX_FORGED_CODE_BYTES} characters.`);
  }
  const bp = await ensureMiniCompany(testId);

  // Self-test in isolated zero-secret subprocess before marking ready
  const testResult = await executeForgedMjsInSubprocess(testId, name, codeMjs, input.sampleInput ?? {});
  const t = now();
  const existing = await one<{ id: string }>('SELECT id FROM company_forged_tools WHERE test_id = ? AND name = ?', testId, name);

  if (existing) {
    await update('company_forged_tools', existing.id, {
      description: input.description.trim().slice(0, 300),
      code_mjs: codeMjs,
      last_test_ok: testResult.ok ? 1 : 0,
      updated_at: t,
    });
  } else {
    await insert('company_forged_tools', {
      id: newId('ftool'),
      workspace_id: bp.workspace_id,
      test_id: testId,
      name,
      description: input.description.trim().slice(0, 300),
      code_mjs: codeMjs,
      input_schema_json: '{}',
      last_test_ok: testResult.ok ? 1 : 0,
      created_at: t,
      updated_at: t,
    });
  }
  return { name, ok: testResult.ok, testOutput: testResult.output };
}

export async function runForgedCompanyTool(testId: string, name: string, payload: Record<string, unknown> = {}) {
  const row = await one<{ code_mjs: string }>('SELECT code_mjs FROM company_forged_tools WHERE test_id = ? AND name = ?', testId, name);
  if (!row) throw new Error(`No forged tool "${name}" on company ${testId}`);
  return executeForgedMjsInSubprocess(testId, name, row.code_mjs, payload);
}

export async function listForgedCompanyTools(testId: string) {
  return all<{ id: string; name: string; description: string; last_test_ok: number; updated_at: string }>(
    'SELECT id, name, description, last_test_ok, updated_at FROM company_forged_tools WHERE test_id = ? ORDER BY name',
    testId,
  );
}

function executeForgedMjsInSubprocess(
  testId: string,
  toolName: string,
  codeMjs: string,
  payload: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<{ ok: boolean; output: string }> {
  const baseDir = join(config.dataDir, 'forged', testId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  const workDir = join(baseDir, 'work', toolName);
  mkdirSync(workDir, { recursive: true });
  const modulePath = join(baseDir, `${toolName}.mjs`);
  const runnerPath = join(baseDir, `_run_${toolName}.mjs`);
  writeFileSync(modulePath, codeMjs, 'utf8');
  writeFileSync(
    runnerPath,
    [
      `import * as mod from ${JSON.stringify(modulePath)};`,
      `const fn = mod.run ?? mod.default;`,
      `if (typeof fn !== 'function') { console.error('Tool must export run(input) or default function'); process.exit(2); }`,
      `const input = JSON.parse(process.argv[2] || '{}');`,
      `const out = await fn(input);`,
      `process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));`,
    ].join('\n'),
    'utf8',
  );

  // Scrubbed child environment: NEVER pass ANTHROPIC_API_KEY, OPENAI_API_KEY, STRIPE_SECRET_KEY, DATABASE_URL, or tokens.
  const scrubbedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workDir,
    TMPDIR: workDir,
    TZ: 'America/Chicago',
    LANG: 'en_US.UTF-8',
    NODE_NO_WARNINGS: '1',
    FORGE_TOOL: toolName,
  };

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runnerPath, JSON.stringify(payload)], {
      cwd: workDir,
      env: scrubbedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_FORGED_OUTPUT_BYTES) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_FORGED_OUTPUT_BYTES) stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true, output: stdout.slice(0, MAX_FORGED_OUTPUT_BYTES) });
      else resolve({ ok: false, output: (stderr || stdout || `Exited with code ${code}`).slice(0, MAX_FORGED_OUTPUT_BYTES) });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: err.message });
    });
  });
}

// ---------- 4. Signed Twilio Phone / SMS Operator Door In (`POST /webhooks/twilio/*`) ----------

/** Verify Twilio's `X-Twilio-Signature` (`base64(HMAC-SHA1(authToken, fullUrl + sortedFormPairs))`) in constant time. */
export function verifyTwilioWebhookSignature(
  fullUrl: string,
  params: Record<string, string>,
  signatureHeader: string,
  authToken = process.env.TWILIO_AUTH_TOKEN?.trim() ?? '',
): boolean {
  if (!authToken || !signatureHeader || !fullUrl) return false;
  const payload =
    fullUrl +
    Object.keys(params)
      .sort()
      .map((k) => k + (params[k] ?? ''))
      .join('');
  const expected = createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAllowedOwnerPhone(fromE164: string): boolean {
  const allow = (process.env.PHONE_OWNER_NUMBERS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allow.length > 0 && allow.includes(fromE164.trim());
}

/** Handle an authenticated owner SMS (`SCOREBOARD`, `APPROVE`, `SKIP <reason>`) and return TwiML `<Response>`. */
export async function handleOwnerPhoneSms(params: Record<string, string>, workspaceId = 'ws_default'): Promise<string> {
  const from = String(params.From ?? '').trim();
  if (!isAllowedOwnerPhone(from)) return '<?xml version="1.0" encoding="UTF-8"?><Response/>';

  const body = String(params.Body ?? '').trim();
  const upper = body.toUpperCase();
  let replyText: string;

  if (upper === 'SETUP' || upper === 'DONE' || /^KEY\s+[A-Z0-9_]+\s*=/i.test(body)) {
    const active = await one<{ id: string }>(
      "SELECT id FROM tests WHERE workspace_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      workspaceId,
    );
    if (!active) {
      replyText = 'No active company found. Create one in Studio first.';
    } else {
      const { startSelfBootstrap, handleConciergeReply } = await import('../house/bootstrap-concierge');
      if (upper === 'SETUP') {
        const started = await startSelfBootstrap(active.id, { ownerPhone: from });
        replyText = started.notification.preview;
      } else {
        const handled = await handleConciergeReply(active.id, body, { ownerPhone: from });
        replyText = handled.replyText;
      }
    }
  } else if (upper === 'APPROVE' || upper === '1') {
    const cards = await getUnifiedSwipeDeck(workspaceId, 1);
    if (!cards[0]) {
      replyText = 'Swipe queue is empty.';
    } else {
      try {
        await decideSwipeCard(workspaceId, cards[0].id, 'approve');
        replyText = `Approved: ${cards[0].companyName} — ${cards[0].title}`;
      } catch (e) {
        // Spending and playbook changes are approved by the operator in the dashboard, never by text.
        replyText = e instanceof Error ? e.message : 'That cannot be approved by text.';
      }
    }
  } else if (upper.startsWith('SKIP')) {
    const reason = body.slice(4).trim() || 'Skipped via SMS';
    const cards = await getUnifiedSwipeDeck(workspaceId, 1);
    if (!cards[0]) {
      replyText = 'Swipe queue is empty.';
    } else {
      await decideSwipeCard(workspaceId, cards[0].id, 'skip', { reason });
      replyText = `Skipped & saved taste rule: "${reason}"`;
    }
  } else {
    const d = await buildExecutiveDigest(workspaceId, 24);
    replyText = `${d.totals.activeCompanies} companies · ${d.totals.bookedCalls} booked calls · $${d.totals.revenueUsd.toFixed(0)} paid · ${d.waitingSwipes} waiting swipes. Reply 1 to approve top card or SKIP <reason>.`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeHtml(replyText.slice(0, 320))}</Message></Response>`;
}

/** Handle an authenticated owner voice call with mandatory `PHONE_PIN` DTMF check (since caller ID can be spoofed). */
export async function handleOwnerPhoneVoice(params: Record<string, string>, workspaceId = 'ws_default'): Promise<string> {
  const from = String(params.From ?? '').trim();
  const requiredPin = (process.env.PHONE_PIN ?? '').trim();
  if (!requiredPin || !isAllowedOwnerPhone(from)) {
    return '<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>';
  }

  const digits = String(params.Digits ?? '').trim();
  if (!digits) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="dtmf" numDigits="${requiredPin.length}" timeout="8"><Say>Company O S. Enter your operator PIN.</Say></Gather><Hangup/></Response>`;
  }

  if (digits === `${requiredPin}1`) {
    const cards = await getUnifiedSwipeDeck(workspaceId, 1);
    if (cards[0]) {
      try {
        await decideSwipeCard(workspaceId, cards[0].id, 'approve');
      } catch {
        return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>That one can only be approved by the operator in the dashboard.</Say><Hangup/></Response>`;
      }
      return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Approved ${escapeHtml(cards[0].companyName)}.</Say><Hangup/></Response>`;
    }
  }

  const pinBuf = Buffer.from(digits, 'utf8');
  const reqBuf = Buffer.from(requiredPin, 'utf8');
  if (pinBuf.length !== reqBuf.length || !timingSafeEqual(pinBuf, reqBuf)) {
    return '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Invalid PIN.</Say><Hangup/></Response>';
  }

  const d = await buildExecutiveDigest(workspaceId, 24);
  const cards = await getUnifiedSwipeDeck(workspaceId, 1);
  const topLine = cards[0] ? `Top swipe card: ${cards[0].companyName}, ${cards[0].title}.` : 'No drafts waiting for approval.';
  const summary = `You have ${d.totals.activeCompanies} active companies, ${d.totals.bookedCalls} booked calls, and ${Math.round(d.totals.revenueUsd)} dollars collected. ${topLine}`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeHtml(summary)}</Say><Hangup/></Response>`;
}
