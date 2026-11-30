// Tells the owner about the few things that need them: a takeoff, a test that
// stopped, approvals waiting, an outside action whose outcome is unknown.
//
// Delivery is a Slack incoming webhook when PIVOT_SLACK_WEBHOOK_URL is set,
// through the one HTTP client (so it has a timeout and a circuit breaker).
// Without it, a notification is a log line and nothing else.
//
// Three promises this module keeps:
//   - it never throws into the caller: a failed alert must not fail a stage;
//   - it never floods: at most PER_MINUTE messages a minute per process, then
//     one message saying how many more there were;
//   - it never carries a prospect's contact details: email addresses are
//     removed from any text before it leaves.

import { config } from './config';
import { getTest } from './db';
import { hooks } from './engine';
import { gateHooks } from './gate';
import { request } from './http';
import { log } from './log';
import { testMetrics } from './metrics';
import type { Test } from './types';

export type NotifyKind = 'takeoff' | 'paused' | 'approval' | 'uncertain_effect';

export interface NotifyEvent {
  kind: NotifyKind;
  testId?: string;
  title: string;
  detail?: string;
}

/** Messages a minute, per process. Takeoffs are what the owner is waiting for, so they have their own, larger allowance. */
export const PER_MINUTE = 10;
export const TAKEOFFS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

/** Replaceable in tests. */
export const deps = {
  now: (): number => Date.now(),
  webhookUrl: (): string => config.slackWebhookUrl,
};

const state = {
  windowStart: 0,
  sent: 0,
  sentTakeoffs: 0,
  dropped: {} as Partial<Record<NotifyKind, number>>,
  timer: null as NodeJS.Timeout | null,
  totalDropped: 0,
};

const LABEL: Record<NotifyKind, string> = {
  takeoff: 'Takeoff',
  paused: 'Test paused',
  approval: 'Waiting for your approval',
  uncertain_effect: 'Needs you: an action may or may not have happened',
};

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi;

/** Remove anything that looks like an email address, and make the text safe inside a Slack message. */
export function safeText(text: string, max = 600): string {
  const cleaned = text.replace(EMAIL, '[address removed]').replace(/\s+/g, ' ').trim();
  const clipped = cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
  return clipped.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The test's page in the dashboard. The dashboard is never the public edge. */
export const dashboardLink = (slugOrId?: string): string => (slugOrId ? `${config.dashboardUrl}/#/tests/${encodeURIComponent(slugOrId)}` : `${config.dashboardUrl}/`);

function format(event: NotifyEvent, slug: string | undefined): string {
  const lines = [`*${LABEL[event.kind] ?? 'Pivot'}*: ${safeText(event.title, 300)}`];
  if (event.detail) lines.push(safeText(event.detail));
  lines.push(`<${event.kind === 'approval' ? `${config.dashboardUrl}/#/approvals` : dashboardLink(slug ?? event.testId)}|Open in the dashboard>`);
  return lines.join('\n');
}

/** Post to Slack. Returns false when it could not be delivered. Never throws, never logs the webhook URL. */
async function deliver(text: string): Promise<boolean> {
  try {
    await request('slack', deps.webhookUrl(), { method: 'POST', body: { text }, timeoutMs: 5000, retries: 0, label: 'webhook' });
    return true;
  } catch (e) {
    // The error message from the HTTP client contains the request path, and a
    // Slack webhook's path is its secret. Log the kind of failure only.
    const err = e as { name?: string; status?: number; until?: string };
    log.warn('notification not delivered', { provider: 'slack', status: err.status ?? null, breakerOpenUntil: err.until ?? null, reason: err.until ? 'circuit open' : err.status ? 'refused or failed' : 'timeout or network error' });
    return false;
  }
}

/** Start a new minute if the old one is over. */
function roll(): void {
  const t = deps.now();
  if (t - state.windowStart >= WINDOW_MS) {
    state.windowStart = t;
    state.sent = 0;
    state.sentTakeoffs = 0;
  }
}

/**
 * Say how many notifications were held back, in one message, and forget them.
 * Runs by itself at the end of a minute in which some were dropped.
 */
export async function flushDropped(): Promise<number> {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const dropped = state.dropped;
  state.dropped = {};
  const total = Object.values(dropped).reduce((a, b) => a + (b ?? 0), 0);
  if (!total) return 0;
  const parts = (Object.entries(dropped) as [NotifyKind, number][]).map(([k, n]) => `${n} × ${LABEL[k].toLowerCase()}`);
  log.warn('notifications dropped by the rate limit', { count: total, byKind: dropped });
  if (deps.webhookUrl()) {
    await deliver(`*Pivot*: ${total} more notification${total === 1 ? ' was' : 's were'} not sent one by one in the last minute (${parts.join(', ')}). Many tests stopping at once usually has one cause.\n<${dashboardLink()}|Open the dashboard>`);
  }
  return total;
}

/**
 * Tell the owner something. Safe to call from anywhere: it resolves whether
 * or not the message was delivered, and never throws.
 */
export async function notify(event: NotifyEvent): Promise<void> {
  try {
    log.info('notify', { kind: event.kind, test: event.testId, title: safeText(event.title, 200) });
    if (!deps.webhookUrl()) return;

    roll();
    const isTakeoff = event.kind === 'takeoff';
    const allowed = isTakeoff ? state.sentTakeoffs < TAKEOFFS_PER_MINUTE : state.sent < PER_MINUTE;
    if (!allowed) {
      state.dropped[event.kind] = (state.dropped[event.kind] ?? 0) + 1;
      state.totalDropped++;
      if (!state.timer) {
        const wait = Math.max(0, state.windowStart + WINDOW_MS - deps.now());
        state.timer = setTimeout(() => void flushDropped().catch(() => {}), wait);
        state.timer.unref();
      }
      return;
    }
    if (isTakeoff) state.sentTakeoffs++;
    else state.sent++;

    let slug: string | undefined;
    if (event.testId) slug = (await getTest(event.testId).catch(() => undefined))?.slug;
    await deliver(format(event, slug));
  } catch (e) {
    log.warn('notify failed', { kind: event?.kind, error: e instanceof Error ? e.name : 'unknown' });
  }
}

/** For tests and for /metrics: what the limiter has done. */
export const notifyStats = () => ({ sentThisMinute: state.sent + state.sentTakeoffs, waitingToReport: Object.values(state.dropped).reduce((a, b) => a + (b ?? 0), 0), totalDropped: state.totalDropped });

export function resetNotify(): void {
  if (state.timer) clearTimeout(state.timer);
  Object.assign(state, { windowStart: 0, sent: 0, sentTakeoffs: 0, dropped: {}, timer: null, totalDropped: 0 });
}

/** The takeoff message: the idea, the numbers behind it, and where to look. Counts only; nobody's name or address. */
export async function announceTakeoff(test: Test): Promise<void> {
  log.info('TAKEOFF', { test: test.id, slug: test.slug, idea: test.idea });
  let numbers = '';
  try {
    const m = await testMetrics(test.id);
    const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
    numbers =
      `${m.sent} sent, ${m.positive} positive ${m.positive === 1 ? 'reply' : 'replies'}, ${m.signups} sign-up${m.signups === 1 ? '' : 's'}, ${m.linkClicks} click${m.linkClicks === 1 ? '' : 's'}. ` +
      (test.signal_score != null ? `Signal score ${pct(test.signal_score)} (the cautious end of the 95% interval; the bar is ${pct(config.takeoffBar)} after ${config.takeoffMinSent} sent). ` : '') +
      `Spent $${test.spent_usd.toFixed(2)} of $${test.budget_usd.toFixed(2)}, cycle ${test.cycle + 1}.`;
  } catch {
    numbers = 'The numbers could not be read; open the test.';
  }
  await notify({ kind: 'takeoff', testId: test.id, title: test.idea, detail: numbers });
}

/** Wire notifications into the engine's hooks. Call once at startup. */
export function installNotifications(): void {
  hooks.onTakeoff = announceTakeoff;
  hooks.onPaused = (test, reason) => notify({ kind: 'paused', testId: test.id, title: test.idea, detail: reason });
  hooks.onUncertain = (test, detail) => notify({ kind: 'uncertain_effect', testId: test.id, title: test.idea, detail });
  gateHooks.onRequested = (approval) => notify({ kind: 'approval', testId: approval.test_id ?? undefined, title: approval.summary });
}
