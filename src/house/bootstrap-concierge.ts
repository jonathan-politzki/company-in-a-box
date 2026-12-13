// Self-Bootstrapping Computer-Use + SMS/Voice Concierge.
//
// Vision: Boot Company in a Box, enter your phone number, click "Set Yourself Up", and the
// concierge audits every missing piece of your company stack, dispatches Cloud Computer-Use
// browser seats to open each setup/API-key flow as far as possible, and texts/calls you
// whenever it hits a login, 2FA, CAPTCHA, or question — advancing automatically as you reply.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { all, getTest, insert, newId, now, one, update } from '../core/db';
import { request } from '../core/http';
import { log } from '../core/log';
import { ensureMiniCompany } from '../company/catalog';
import { ingestHouseEvent } from './log';
import { runQueuedComputerUseTasks, type ComputerUseExecutionResult, type ComputerUseTask } from './computer-seat';

export interface StackCapability {
  id: string;
  label: string;
  requiredEnvKeys: string[];
  optional?: boolean;
  ready: boolean;
  setupUrl: string;
  allowedDomains: string[];
  computerUseInstructions: string;
  humanPrompt: string;
}

export const ALLOWED_BOOTSTRAP_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'EXA_API_KEY',
  'APOLLO_API_KEY',
  'CRUSTDATA_API_KEY',
  'INSTANTLY_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'CLOUDFLARE_API_TOKEN',
  'GITHUB_TOKEN',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_FROM_NUMBER',
  'PHONE_OWNER_NUMBERS',
  'JEAN_API_KEY',
]);

const STACK_BLUEPRINT: Omit<StackCapability, 'ready'>[] = [
  {
    id: 'email_sending',
    label: 'Outbound Email (Instantly)',
    requiredEnvKeys: ['INSTANTLY_API_KEY'],
    setupUrl: 'https://app.instantly.ai/app/settings/integrations',
    allowedDomains: ['instantly.ai', 'app.instantly.ai'],
    computerUseInstructions: 'Open Instantly Integrations settings, locate the API key page, and stop at login/2FA so the owner can sign in and copy INSTANTLY_API_KEY.',
    humanPrompt: 'Need your Instantly login/API key to enable outbound email. Sign in at https://app.instantly.ai/app/settings/integrations and reply: KEY INSTANTLY_API_KEY=<your_key> (or reply SKIP).',
  },
  {
    id: 'people_search',
    label: 'Lead Sourcing (Apollo or Crustdata)',
    requiredEnvKeys: ['APOLLO_API_KEY'],
    setupUrl: 'https://app.apollo.io/#/settings/integrations/api',
    allowedDomains: ['apollo.io', 'app.apollo.io'],
    computerUseInstructions: 'Open Apollo API key settings and stop at login so the owner can create a master API key.',
    humanPrompt: 'Need a people-search key (Apollo or Crustdata). Sign in at https://app.apollo.io/#/settings/integrations/api and reply: KEY APOLLO_API_KEY=<your_key> (or KEY CRUSTDATA_API_KEY=..., or SKIP).',
  },
  {
    id: 'stripe_billing',
    label: 'Stripe Billing & Checkout',
    requiredEnvKeys: ['STRIPE_SECRET_KEY'],
    setupUrl: 'https://dashboard.stripe.com/apikeys',
    allowedDomains: ['stripe.com', 'dashboard.stripe.com'],
    computerUseInstructions: 'Open Stripe API keys dashboard and stop at login/2FA so the owner can copy STRIPE_SECRET_KEY.',
    humanPrompt: 'Need your Stripe secret key to collect payments on /pay/:token. Open https://dashboard.stripe.com/apikeys and reply: KEY STRIPE_SECRET_KEY=<your_key> (or SKIP).',
  },
  {
    id: 'domain_dns',
    label: 'Cloudflare DNS Automation',
    requiredEnvKeys: ['CLOUDFLARE_API_TOKEN'],
    optional: true,
    setupUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    allowedDomains: ['cloudflare.com', 'dash.cloudflare.com'],
    computerUseInstructions: 'Open Cloudflare API tokens page and pause at login so the owner can create a DNS-edit token.',
    humanPrompt: 'Optional: enable automated domain DNS via Cloudflare at https://dash.cloudflare.com/profile/api-tokens and reply: KEY CLOUDFLARE_API_TOKEN=<your_token> (or SKIP).',
  },
  {
    id: 'github_repo',
    label: 'GitHub Autonomous Repo Export',
    requiredEnvKeys: ['GITHUB_TOKEN'],
    optional: true,
    setupUrl: 'https://github.com/settings/tokens/new',
    allowedDomains: ['github.com'],
    computerUseInstructions: 'Open GitHub token creation page and pause at login so the owner can authorize a repo token.',
    humanPrompt: 'Optional: enable one-click GitHub repo publishing at https://github.com/settings/tokens/new and reply: KEY GITHUB_TOKEN=<your_token> (or SKIP).',
  },
  {
    id: 'jean_research',
    label: 'Jean Real-Person Research Lab (Optional)',
    requiredEnvKeys: ['JEAN_API_KEY'],
    optional: true,
    setupUrl: 'https://app.jeantechnologies.com',
    allowedDomains: ['app.jeantechnologies.com', 'jeantechnologies.com'],
    computerUseInstructions: 'Open Jean Research Lab at https://app.jeantechnologies.com and pause at sign-in so the owner can generate a workspace API key.',
    humanPrompt: 'Optional: connect Jean for real-person voice studies at https://app.jeantechnologies.com and reply: KEY JEAN_API_KEY=<your_key> (or SKIP).',
  },
];

/** Inspect which parts of the company stack are configured vs missing. */
export function inspectBootstrapStack(env: NodeJS.ProcessEnv = process.env): StackCapability[] {
  return STACK_BLUEPRINT.map((item) => {
    const ready =
      item.id === 'people_search'
        ? Boolean(env.APOLLO_API_KEY?.trim() || env.CRUSTDATA_API_KEY?.trim() || env.APIFY_TOKEN?.trim())
        : item.requiredEnvKeys.every((k) => Boolean(env[k]?.trim()));
    return { ...item, ready };
  });
}

/** Safely upsert an allowlisted key into local `.env` and `process.env` without ever logging its value. */
export function saveBootstrapEnvKey(key: string, value: string, envPath = join(process.cwd(), '.env')): void {
  const cleanKey = key.trim().toUpperCase();
  const cleanVal = value.trim();
  if (!ALLOWED_BOOTSTRAP_ENV_KEYS.has(cleanKey)) {
    throw new Error(`Key "${cleanKey}" is not in the self-bootstrap allowlist.`);
  }
  if (!cleanVal || /[\r\n]/.test(cleanVal)) {
    throw new Error(`Invalid value for ${cleanKey}.`);
  }

  process.env[cleanKey] = cleanVal;

  const lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split(/\r?\n/) : [];
  let replaced = false;
  const next = lines.map((line) => {
    if (line.startsWith(`${cleanKey}=`)) {
      replaced = true;
      return `${cleanKey}=${cleanVal}`;
    }
    return line;
  });
  if (!replaced) next.push(`${cleanKey}=${cleanVal}`);
  writeFileSync(envPath, `${next.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
}

export interface ConciergeNotificationResult {
  channel: 'twilio_sms' | 'twilio_voice' | 'house_log_only';
  delivered: boolean;
  to: string | null;
  preview: string;
}

/**
 * Send a live progress update or question to the owner's phone via Twilio SMS (when configured),
 * and always record the message into `house_events` so the live `/bootstrap` UI shows the thread.
 */
export async function sendConciergeUpdate(
  testId: string,
  workspaceId: string,
  ownerPhone: string | null,
  message: string,
  opts: {
    call?: boolean;
    httpRequest?: typeof request;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ConciergeNotificationResult> {
  const env = opts.env ?? process.env;
  const sid = env.TWILIO_ACCOUNT_SID?.trim();
  const auth = env.TWILIO_AUTH_TOKEN?.trim();
  const from = env.TWILIO_FROM_NUMBER?.trim();
  const to = ownerPhone?.trim() || env.PHONE_OWNER_NUMBERS?.split(',')[0]?.trim() || null;

  let channel: ConciergeNotificationResult['channel'] = 'house_log_only';
  let delivered = false;

  if (sid && auth && from && to) {
    const http = opts.httpRequest ?? request;
    const basic = Buffer.from(`${sid}:${auth}`).toString('base64');
    try {
      if (opts.call) {
        channel = 'twilio_voice';
        const twiml = `<Response><Say voice="alice">${message.replace(/[<>&]/g, ' ').slice(0, 350)}</Say></Response>`;
        const form = new URLSearchParams({ To: to, From: from, Twiml: twiml });
        await http('twilio', `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
          method: 'POST',
          headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          timeoutMs: 15_000,
          label: 'twilio concierge voice call',
        });
        delivered = true;
      } else {
        channel = 'twilio_sms';
        const form = new URLSearchParams({ To: to, From: from, Body: message.slice(0, 1400) });
        await http('twilio', `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
          method: 'POST',
          headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          timeoutMs: 15_000,
          label: 'twilio concierge sms',
        });
        delivered = true;
      }
    } catch (err) {
      log.warn('concierge twilio notification failed; falling back to house log', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await ingestHouseEvent({
    workspaceId,
    testId,
    source: 'concierge',
    kind: opts.call ? 'outbound_call' : 'outbound_update',
    externalId: `msg:${newId('cm')}`,
    actorIdentity: to || 'owner',
    subject: opts.call ? 'Concierge Voice Call' : 'Concierge Update',
    body: message,
    metadata: { channel, delivered, to },
  }).catch(() => {});

  return { channel, delivered, to, preview: message };
}

export interface BootstrapSessionStatus {
  testId: string;
  companyName: string;
  ownerPhone: string | null;
  stack: StackCapability[];
  tasks: {
    id: string;
    stepId: string;
    title: string;
    targetUrl: string;
    status: string;
    note: string | null;
  }[];
  nextHumanQuestion: string | null;
  messages: { id: string; kind: string; body: string; occurredAt: string }[];
}

/** Read current self-bootstrap status, waiting questions, and recent concierge thread. */
export async function getBootstrapStatus(testId: string, env: NodeJS.ProcessEnv = process.env): Promise<BootstrapSessionStatus> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const stack = inspectBootstrapStack(env);

  const rawTasks = await all<any>(
    "SELECT * FROM operator_tasks WHERE test_id = ? AND kind = 'account_setup' ORDER BY created_at ASC",
    testId,
  );
  const tasks = rawTasks.map((t) => {
    let stepId = '';
    try {
      stepId = JSON.parse(t.result_json || '{}').stepId || '';
    } catch {
      stepId = '';
    }
    return {
      id: t.id,
      stepId,
      title: t.title,
      targetUrl: t.target_url,
      status: t.status,
      note: t.live_view_note ?? null,
    };
  });

  const waiting = tasks.find((t) => t.status === 'awaiting_login' || t.status === 'queued');
  const nextCap = waiting ? stack.find((s) => s.id === waiting.stepId || waiting.title.includes(s.label)) : stack.find((s) => !s.ready);

  const msgs = await all<any>(
    "SELECT id, kind, body, occurred_at FROM house_events WHERE test_id = ? AND source = 'concierge' ORDER BY occurred_at DESC LIMIT 20",
    testId,
  );
  const ownerPhone = env.PHONE_OWNER_NUMBERS?.split(',')[0]?.trim() || null;

  return {
    testId,
    companyName: bp.display_name,
    ownerPhone,
    stack,
    tasks,
    nextHumanQuestion: nextCap ? nextCap.humanPrompt : null,
    messages: msgs.reverse().map((m) => ({ id: m.id, kind: m.kind, body: m.body, occurredAt: m.occurred_at })),
  };
}

/**
 * Start (or resume) the Self-Bootstrapping Concierge:
 * 1. Saves ownerPhone if provided so SMS/Voice updates work immediately once Twilio is configured.
 * 2. Audits the stack and queues a Cloud Computer-Use task for each missing capability.
 * 3. Runs the first queued task in the Computer-Use seat; if it hits a login/2FA/question, texts the owner!
 */
export async function startSelfBootstrap(
  testId: string,
  opts: {
    ownerPhone?: string;
    includeOptional?: boolean;
    envPath?: string;
    env?: NodeJS.ProcessEnv;
    executor?: (task: ComputerUseTask) => Promise<ComputerUseExecutionResult>;
    httpRequest?: typeof request;
  } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const env = opts.env ?? process.env;

  if (opts.ownerPhone?.trim()) {
    saveBootstrapEnvKey('PHONE_OWNER_NUMBERS', opts.ownerPhone.trim(), opts.envPath);
  }

  const stack = inspectBootstrapStack(env);
  const missing = stack.filter((s) => !s.ready && (opts.includeOptional !== false || !s.optional));

  if (missing.length === 0) {
    const note = await sendConciergeUpdate(
      testId,
      test.workspace_id,
      opts.ownerPhone ?? null,
      `[${bp.display_name}] Everything in your stack is already connected and ready to run!`,
      { httpRequest: opts.httpRequest, env },
    );
    return { queuedSteps: 0, notification: note, status: await getBootstrapStatus(testId, env) };
  }

  let queuedSteps = 0;
  for (const cap of missing) {
    const existing = await one<{ id: string }>(
      "SELECT id FROM operator_tasks WHERE test_id = ? AND kind = 'account_setup' AND target_url = ? AND status IN ('queued', 'running', 'awaiting_login') LIMIT 1",
      testId,
      cap.setupUrl,
    );
    if (existing) continue;
    const ts = now();
    await insert('operator_tasks', {
      id: newId('opt'),
      workspace_id: test.workspace_id,
      test_id: testId,
      connector_id: null,
      kind: 'account_setup',
      title: `Setup: ${cap.label}`,
      target_url: cap.setupUrl,
      instructions: cap.computerUseInstructions,
      allowed_domains_json: JSON.stringify(cap.allowedDomains),
      status: 'queued',
      live_view_note: cap.humanPrompt,
      result_json: JSON.stringify({ stepId: cap.id }),
      created_at: ts,
      updated_at: ts,
    });
    queuedSteps++;
  }

  // Advance the first step in the Cloud Computer-Use seat immediately.
  const firstRun = await runQueuedComputerUseTasks({ limit: 1, executor: opts.executor });
  const firstMissing = missing[0];
  const openingText = [
    `[${bp.display_name} Auto-Setup] Found ${missing.length} step(s) to wire up (${missing.map((m) => m.label).join(', ')}).`,
    `Step 1/${missing.length}: ${firstMissing.humanPrompt}`,
  ].join('\n\n');

  const notification = await sendConciergeUpdate(testId, test.workspace_id, opts.ownerPhone ?? null, openingText, {
    httpRequest: opts.httpRequest,
    env,
  });

  return {
    queuedSteps,
    firstRun,
    notification,
    status: await getBootstrapStatus(testId, env),
  };
}

/**
 * Handle an owner's reply (from SMS or the live `/bootstrap` web UI):
 * - `KEY <NAME>=<VALUE>` -> saves secret safely to `.env`, marks active step completed, advances to next step!
 * - `DONE` / `SKIP` -> marks active step completed/skipped and advances to next step!
 * - `STATUS` -> replies with current progress!
 * - Any other text -> logs the owner's answer into `house_events` so Residents/Concierge can use it!
 */
export async function handleConciergeReply(
  testId: string,
  rawMessage: string,
  opts: {
    ownerPhone?: string | null;
    envPath?: string;
    env?: NodeJS.ProcessEnv;
    executor?: (task: ComputerUseTask) => Promise<ComputerUseExecutionResult>;
    httpRequest?: typeof request;
  } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const env = opts.env ?? process.env;
  const msg = String(rawMessage ?? '').trim();
  const upper = msg.toUpperCase();

  // Record non-secret inbound reply in house_events (redact KEY values!)
  const safeAuditBody = /^KEY\s+[A-Z0-9_]+\s*=/i.test(msg)
    ? `${msg.split('=')[0].trim()}=***redacted***`
    : msg;
  await ingestHouseEvent({
    workspaceId: test.workspace_id,
    testId,
    source: 'concierge',
    kind: 'owner_reply',
    externalId: `in:${newId('cr')}`,
    actorIdentity: opts.ownerPhone || 'owner',
    subject: 'Owner Reply',
    body: safeAuditBody,
  }).catch(() => {});

  const activeTask = await one<any>(
    "SELECT * FROM operator_tasks WHERE test_id = ? AND kind = 'account_setup' AND status IN ('awaiting_login', 'queued') ORDER BY created_at ASC LIMIT 1",
    testId,
  );

  let replyText = '';

  const keyMatch = /^KEY\s+([A-Z0-9_]+)\s*=\s*(.+)$/i.exec(msg);
  if (keyMatch) {
    const [, keyName, keyVal] = keyMatch;
    saveBootstrapEnvKey(keyName, keyVal, opts.envPath);
    if (activeTask) {
      await update('operator_tasks', activeTask.id, {
        status: 'completed',
        live_view_note: `Saved ${keyName.toUpperCase()} via Concierge reply.`,
        updated_at: now(),
      });
    }
    await runQueuedComputerUseTasks({ limit: 1, executor: opts.executor });
    const nextStatus = await getBootstrapStatus(testId, env);
    replyText = nextStatus.nextHumanQuestion
      ? `Saved ${keyName.toUpperCase()}! Moving on -> ${nextStatus.nextHumanQuestion}`
      : `Saved ${keyName.toUpperCase()}! All setup steps are complete — ${bp.display_name} is ready to run.`;
  } else if (upper === 'DONE' || upper === 'SKIP') {
    if (activeTask) {
      await update('operator_tasks', activeTask.id, {
        status: upper === 'DONE' ? 'completed' : 'blocked',
        live_view_note: `Marked ${upper.toLowerCase()} by owner.`,
        updated_at: now(),
      });
    }
    await runQueuedComputerUseTasks({ limit: 1, executor: opts.executor });
    const nextStatus = await getBootstrapStatus(testId, env);
    replyText = nextStatus.nextHumanQuestion
      ? `Got it (${upper.toLowerCase()}). Next -> ${nextStatus.nextHumanQuestion}`
      : `All setup steps done! ${bp.display_name} is ready.`;
  } else if (upper === 'STATUS') {
    const st = await getBootstrapStatus(testId, env);
    const readyCount = st.stack.filter((s) => s.ready).length;
    replyText = `[${bp.display_name}] ${readyCount}/${st.stack.length} integrations ready.${st.nextHumanQuestion ? ` Next: ${st.nextHumanQuestion}` : ' Everything is ready!'}`;
  } else {
    replyText = `Logged your answer for ${bp.display_name}. Reply KEY <NAME>=<VALUE> to save a credential, DONE when finished with the current step, SKIP to move on, or STATUS for progress.`;
  }

  const notification = await sendConciergeUpdate(testId, test.workspace_id, opts.ownerPhone ?? null, replyText, {
    httpRequest: opts.httpRequest,
    env,
  });

  return { replyText, notification, status: await getBootstrapStatus(testId, env) };
}
