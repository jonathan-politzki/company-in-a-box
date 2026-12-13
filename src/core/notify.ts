// Tells the owner about the few things that need them: a takeoff, a test that stopped, approvals waiting, an outside
// action whose outcome is unknown. Delivery is a Slack incoming webhook when PIVOT_SLACK_WEBHOOK_URL is set, through
// the one HTTP client (so it has a timeout and a circuit breaker). Without it, a notification is a log line only.
//
// Three promises: it never throws into the caller (a failed alert must not fail a stage); it never floods (at most
// PER_MINUTE messages a minute per process, then one message saying how many more there were); it never carries a
// prospect's contact details (email addresses are removed from any text before it leaves).

import { config } from './config';
import { alertsEnabled } from '../company/runs/company-alerts';
import { one, getTest } from './db';
import { hooks } from './engine';
import { gateHooks } from './gate';
import { request } from './http';
import { log } from './log';
import { testMetrics } from '../market/metrics';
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

const fresh = () => ({
  windowStart: 0,
  sent: 0,
  sentTakeoffs: 0,
  dropped: {} as Partial<Record<NotifyKind, number>>,
  timer: null as NodeJS.Timeout | null,
  totalDropped: 0,
});
const state = fresh();
const waiting = () => Object.values(state.dropped).reduce((a, b) => a + (b ?? 0), 0);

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

/** Post to Slack. Returns false when it could not be delivered. Never throws, never logs the webhook URL. */
async function deliver(text: string): Promise<boolean> {
  try {
    await request('slack', deps.webhookUrl(), { method: 'POST', body: { text }, timeoutMs: 5000, retries: 0, label: 'webhook' });
    return true;
  } catch (e) {
    // The HTTP client's error message contains the request path, and a Slack webhook's path is its secret: log the kind of failure only.
    const err = e as { status?: number; until?: string };
    const reason = err.until ? 'circuit open' : err.status ? 'refused or failed' : 'timeout or network error';
    log.warn('notification not delivered', { provider: 'slack', status: err.status ?? null, breakerOpenUntil: err.until ?? null, reason });
    return false;
  }
}

/** Say how many notifications were held back, in one message, and forget them. Runs by itself at the end of a minute in which some were dropped. */
export async function flushDropped(): Promise<number> {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const total = waiting();
  const dropped = state.dropped;
  state.dropped = {};
  if (!total) return 0;
  const parts = (Object.entries(dropped) as [NotifyKind, number][]).map(([k, n]) => `${n} × ${LABEL[k].toLowerCase()}`);
  log.warn('notifications dropped by the rate limit', { count: total, byKind: dropped });
  if (deps.webhookUrl()) {
    await deliver(
      `*Company in a Box*: ${total} more notification${total === 1 ? ' was' : 's were'} not sent one by one in the last minute (${parts.join(', ')}). ` +
        `Many tests stopping at once usually has one cause.\n<${dashboardLink()}|Open the dashboard>`,
    );
  }
  return total;
}

/** Tell the owner something. Safe to call from anywhere: it resolves whether or not the message was delivered, and never throws. */
export async function notify(event: NotifyEvent): Promise<void> {
  try {
    log.info('notify', { kind: event.kind, test: event.testId, title: safeText(event.title, 200) });
    if (!deps.webhookUrl()) return;
    if(alertsEnabled() && event.testId && event.kind!=='uncertain_effect' && await one('SELECT 1 FROM company_runs WHERE test_id=?',event.testId))return;

    const t = deps.now();
    if (t - state.windowStart >= WINDOW_MS) Object.assign(state, { windowStart: t, sent: 0, sentTakeoffs: 0 });
    const isTakeoff = event.kind === 'takeoff';
    if (isTakeoff ? state.sentTakeoffs >= TAKEOFFS_PER_MINUTE : state.sent >= PER_MINUTE) {
      state.dropped[event.kind] = (state.dropped[event.kind] ?? 0) + 1;
      state.totalDropped++;
      if (!state.timer) {
        state.timer = setTimeout(() => void flushDropped().catch(() => {}), Math.max(0, state.windowStart + WINDOW_MS - deps.now()));
        state.timer.unref();
      }
      return;
    }
    if (isTakeoff) state.sentTakeoffs++;
    else state.sent++;

    const slug = event.testId ? (await getTest(event.testId).catch(() => undefined))?.slug : undefined;
    const link = event.kind === 'approval' ? `${config.dashboardUrl}/#/approvals` : dashboardLink(slug ?? event.testId);
    const detail = event.detail ? `${safeText(event.detail)}\n` : '';
    await deliver(`*${LABEL[event.kind] ?? 'Company in a Box'}*: ${safeText(event.title, 300)}\n${detail}<${link}|Open in the dashboard>`);
  } catch (e) {
    log.warn('notify failed', { kind: event?.kind, error: e instanceof Error ? e.name : 'unknown' });
  }
}

/** For tests and for /metrics: what the limiter has done. */
export const notifyStats = () => ({ sentThisMinute: state.sent + state.sentTakeoffs, waitingToReport: waiting(), totalDropped: state.totalDropped });

export function resetNotify(): void {
  if (state.timer) clearTimeout(state.timer);
  Object.assign(state, fresh());
}

/** The takeoff message: the idea, the numbers behind it, and where to look. Counts only; nobody's name or address. */
export async function announceTakeoff(test: Test): Promise<void> {
  log.info('TAKEOFF', { test: test.id, slug: test.slug, idea: test.idea });
  let numbers: string;
  try {
    const m = await testMetrics(test.id);
    const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
    const s = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    numbers =
      (m.company ? `${m.company.bookedProspects} distinct recipients booked calls. ` : '') +
      `${m.sent} sent, ${s(m.positive, 'positive reply', 'positive replies')}, ${s(m.signups, 'sign-up')}, ${s(m.linkClicks, 'click')}. ` +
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
