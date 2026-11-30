// The portfolio: with thousands of tests, the scarce things are send slots,
// money and one person's attention. This module decides which tests get them
// and notices when one takes off.
//
// The funnel:
//   every idea   -> research, hypothesis, desk score        (cents each)
//   the best N   -> page, prospects, outreach, real signal  (limited by maxInMarket and the daily send cap)
//   the few      -> takeoff: real responses beyond the bar  (your attention)

import { config } from './config';
import { all, count, now, run, tx, update } from './db';
import { enqueueStage } from './jobs';
import type { Test } from './types';

/**
 * The lower end of the 95% Wilson interval for a rate. With small samples it
 * is deliberately cautious: 1 yes out of 2 scores 0.09, not 0.5.
 */
export function wilsonLower(successes: number, n: number, z = 1.96): number {
  if (n <= 0) return 0;
  const p = Math.min(1, successes / n);
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, (centre - margin) / (1 + z2 / n));
}

export interface SignalInput {
  sent: number;
  positive: number;
  signups: number;
}

/** A positive response is a positive reply or a sign-up. Null until something was sent. */
export function signalScore(m: SignalInput): number | null {
  if (m.sent <= 0) return null;
  return wilsonLower(Math.min(m.sent, m.positive + m.signups), m.sent);
}

export const isTakeoff = (m: SignalInput): boolean => m.sent >= config.takeoffMinSent && (signalScore(m) ?? 0) >= config.takeoffBar;

/** Job priority: real signal outranks any desk score; desk score orders the rest. */
export const priorityOf = (t: Pick<Test, 'desk_score' | 'signal_score' | 'takeoff_at'>): number =>
  (t.takeoff_at ? 1000 : 0) + (t.signal_score != null ? 100 + t.signal_score * 100 : (t.desk_score ?? 50));

/** Stages that occupy a place in the market. */
export const MARKET_STAGES = ['page', 'prospects', 'outreach', 'awaiting_approval', 'send', 'signal', 'learn'] as const;

/**
 * Store the latest signal for a test. Returns true the first time it crosses
 * the takeoff bar, so the caller can raise the alert exactly once.
 */
export async function recordSignal(testId: string, m: SignalInput): Promise<boolean> {
  const score = signalScore(m);
  if (!isTakeoff(m)) {
    await update('tests', testId, { signal_score: score });
    return false;
  }
  const first = await run('UPDATE tests SET signal_score = ?, takeoff_at = ? WHERE id = ? AND takeoff_at IS NULL', score, now(), testId);
  if (!first) await update('tests', testId, { signal_score: score });
  return first > 0;
}

/**
 * Let the best waiting tests into the market, up to the limit. Runs as a
 * system job; safe to run from several workers at once.
 */
export async function allocate(workspaceId = 'ws_default'): Promise<string[]> {
  return tx(async () => {
    const placeholders = MARKET_STAGES.map(() => '?').join(', ');
    const inMarket = await count(
      `SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = ? AND status = 'active' AND stage IN (${placeholders})`,
      workspaceId,
      ...MARKET_STAGES,
    );
    const free = config.maxInMarket - inMarket;
    if (free <= 0) return [];
    const next = await all<Test>(
      `SELECT * FROM tests WHERE workspace_id = ? AND status = 'active' AND stage = 'awaiting_capacity'
       ORDER BY desk_score DESC NULLS LAST, created_at LIMIT ? FOR UPDATE SKIP LOCKED`,
      workspaceId,
      free,
    );
    for (const t of next) {
      await update('tests', t.id, { stage: 'page', promoted_at: now(), updated_at: now() });
      await enqueueStage(t.id, { priority: priorityOf(t) });
    }
    return next.map((t) => t.id);
  });
}
