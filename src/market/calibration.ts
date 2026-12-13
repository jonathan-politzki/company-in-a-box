// Calibration: how good is the synthetic panel? For every test and hypothesis with both a panel and real evidence,
// compare predicted with actual, grouped by the panel-interview playbook version (llm_calls.playbook_hash):
//   pain   yes + 0.5 x somewhat     vs the same share among real study respondents (passed Jean's check)
//   reply  yes + 0.25 x maybe       vs human replies / emails sent to that hypothesis's variants
// The weights are the panel score's own (src/market/panel.ts). Reads only: real evidence judges the panel here, and
// nothing synthetic flows the other way. correctPanelScore() is for the screen stage; nothing calls it yet.

import { all } from '../core/db';
import { PAIN_SHARE, PAIN_SOMEWHAT, REPLY_MAYBE, REPLY_SHARE } from './panel';
import type { PanelResponse } from '../core/types';

export type CalibrationMetric = 'pain' | 'reply';

/** Fewer real respondents than this in a study, or emails sent, and the pair is left out as too noisy. */
export const MIN_STUDY_RESPONDENTS = 3;
export const MIN_EMAILS_SENT = 10;
/** A correction from n tests is trusted n / (n + PRIOR_TESTS): with 5 tests, half of the measured bias is applied. */
export const PRIOR_TESTS = 5;
export const UNKNOWN_VERSION = 'unknown';

export interface CalibrationPair {
  testId: string;
  hypothesisId: string;
  /** The panel-interview playbook hash that played this panel, or "unknown". */
  playbookHash: string;
  metric: CalibrationMetric;
  /** 0-1, from the synthetic panel. */
  predicted: number;
  /** 0-1, from real people. */
  actual: number;
  /** predicted - actual. Positive: the panel was too hopeful. */
  error: number;
  panelSeats: number;
  /** Real respondents (pain) or emails sent (reply). */
  realN: number;
  realFrom: 'study' | 'email';
}

export interface CalibrationCell {
  playbookHash: string;
  metric: CalibrationMetric;
  /** Test and hypothesis pairs in the cell. */
  tests: number;
  panelSeats: number;
  realN: number;
  /** Mean of predicted - actual. */
  bias: number;
  mae: number;
  rmse: number;
  meanPredicted: number;
  meanActual: number;
}

export interface CalibrationReport {
  generatedAt: string;
  pairs: CalibrationPair[];
  cells: CalibrationCell[];
  /** Panels with no real evidence to compare with, and pairs left out for too little of it. */
  skipped: { noRealEvidence: number; tooLittleRealEvidence: number };
  note: string;
}

type Seat = Pick<PanelResponse, 'has_pain' | 'would_reply'>;

const painWeight = (p: string | null) => (p === 'yes' ? 1 : p === 'somewhat' ? PAIN_SOMEWHAT : 0);
const replyWeight = (r: string | null) => (r === 'yes' ? 1 : r === 'maybe' ? REPLY_MAYBE : 0);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** The panel's predicted rates, with the panel score's weights. */
export function panelRates(seats: Seat[]): { pain: number; reply: number } | null {
  if (!seats.length) return null;
  return { pain: mean(seats.map((r) => painWeight(r.has_pain))), reply: mean(seats.map((r) => replyWeight(r.would_reply))) };
}

/** The real pain rate from study answers, on the same weights. Null when nobody answered the pain question. */
export function studyPainRate(rows: { has_pain: string | null }[]): { rate: number; n: number } | null {
  const answered = rows.filter((r) => r.has_pain === 'yes' || r.has_pain === 'somewhat' || r.has_pain === 'no');
  return answered.length ? { rate: mean(answered.map((r) => painWeight(r.has_pain))), n: answered.length } : null;
}

/** Summarise pairs into one cell per playbook version and metric. */
export function summarise(pairs: CalibrationPair[]): CalibrationCell[] {
  const groups = new Map<string, CalibrationPair[]>();
  for (const p of pairs) {
    const k = `${p.playbookHash}\u0000${p.metric}`;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return [...groups.values()]
    .map((g): CalibrationCell => ({
      playbookHash: g[0].playbookHash,
      metric: g[0].metric,
      tests: g.length,
      panelSeats: sum(g.map((p) => p.panelSeats)),
      realN: sum(g.map((p) => p.realN)),
      bias: mean(g.map((p) => p.error)),
      mae: mean(g.map((p) => Math.abs(p.error))),
      rmse: Math.sqrt(mean(g.map((p) => p.error ** 2))),
      meanPredicted: mean(g.map((p) => p.predicted)),
      meanActual: mean(g.map((p) => p.actual)),
    }))
    .sort((a, b) => b.tests - a.tests || a.playbookHash.localeCompare(b.playbookHash) || a.metric.localeCompare(b.metric));
}

/** The panel-interview playbook hash most used for this test while its panel was answering. */
export async function panelVersion(testId: string, firstAt: string, lastAt: string): Promise<string> {
  const from = new Date(Date.parse(firstAt) - 15 * 60_000).toISOString();
  const to = new Date(Date.parse(lastAt) + 60_000).toISOString();
  const rows = await all<{ playbook_hash: string; n: number }>(
    `SELECT playbook_hash, COUNT(*)::int AS n FROM llm_calls
     WHERE test_id = ? AND playbook = 'panel-interview' AND created_at >= ? AND created_at <= ?
     GROUP BY playbook_hash ORDER BY n DESC, playbook_hash LIMIT 1`,
    testId, from, to,
  );
  return rows[0]?.playbook_hash ?? UNKNOWN_VERSION;
}

/** Emails sent to the variants of one hypothesis, and the human replies to them. */
async function emailEvidence(testId: string, hypothesisId: string): Promise<{ sent: number; replies: number }> {
  const sent = await all<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM messages m JOIN variants v ON v.id = m.variant_id
     WHERE m.test_id = ? AND m.direction = 'out' AND m.status = 'sent' AND v.hypothesis_id = ?`,
    testId, hypothesisId,
  );
  // A reply belongs to the variant its sender was last sent (as in src/market/metrics.ts). Bounces, auto-replies and unsubscribes are not replies.
  const replies = await all<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM messages r
     JOIN LATERAL (
       SELECT o.variant_id FROM messages o
       WHERE o.test_id = r.test_id AND o.prospect_id = r.prospect_id AND o.direction = 'out' AND o.status = 'sent'
       ORDER BY o.sent_at DESC LIMIT 1
     ) o ON true
     JOIN variants v ON v.id = o.variant_id
     WHERE r.test_id = ? AND r.direction = 'in' AND r.classification IN ('positive', 'neutral', 'negative') AND v.hypothesis_id = ?`,
    testId, hypothesisId,
  );
  return { sent: Number(sent[0]?.n ?? 0), replies: Number(replies[0]?.n ?? 0) };
}

/** The calibration report across every test in the workspace. Reads only. */
export async function calibrationReport(workspaceId = 'ws_default'): Promise<CalibrationReport> {
  const panels = await all<{ test_id: string; hypothesis_id: string; first_at: string; last_at: string }>(
    `SELECT p.test_id, p.hypothesis_id, MIN(p.created_at) AS first_at, MAX(p.created_at) AS last_at
     FROM panel_responses p JOIN tests t ON t.id = p.test_id
     WHERE t.workspace_id = ?
     GROUP BY p.test_id, p.hypothesis_id ORDER BY p.test_id, p.hypothesis_id`,
    workspaceId,
  );
  const pairs: CalibrationPair[] = [];
  const skipped = { noRealEvidence: 0, tooLittleRealEvidence: 0 };

  for (const g of panels) {
    const seats = await all<Seat>('SELECT has_pain, would_reply FROM panel_responses WHERE test_id = ? AND hypothesis_id = ?', g.test_id, g.hypothesis_id);
    const predicted = panelRates(seats)!;
    const studyRows = await all<{ has_pain: string | null }>(
      "SELECT has_pain FROM study_responses WHERE test_id = ? AND hypothesis_id = ? AND source = 'real' AND passed = 1",
      g.test_id,
      g.hypothesis_id,
    );
    const study = studyPainRate(studyRows);
    const email = await emailEvidence(g.test_id, g.hypothesis_id);
    if (!study && email.sent === 0) {
      skipped.noRealEvidence++;
      continue;
    }
    const base = { testId: g.test_id, hypothesisId: g.hypothesis_id, playbookHash: await panelVersion(g.test_id, g.first_at, g.last_at), panelSeats: seats.length };
    const add = (metric: CalibrationMetric, actual: number, realN: number, min: number, realFrom: CalibrationPair['realFrom']) => {
      if (realN < min) return void skipped.tooLittleRealEvidence++;
      pairs.push({ ...base, metric, predicted: predicted[metric], actual, error: predicted[metric] - actual, realN, realFrom });
    };
    if (study) add('pain', study.rate, study.n, MIN_STUDY_RESPONDENTS, 'study');
    if (email.sent > 0) add('reply', email.replies / email.sent, email.sent, MIN_EMAILS_SENT, 'email');
  }

  return {
    generatedAt: new Date().toISOString(),
    pairs,
    cells: summarise(pairs),
    skipped,
    note: `Synthetic panel against real people, per panel-interview playbook version. Error is predicted minus actual: positive means the panel was too hopeful. Pain is compared with real study respondents (at least ${MIN_STUDY_RESPONDENTS}), replies with emails actually sent (at least ${MIN_EMAILS_SENT}). Few tests make a weak estimate; read the counts.`,
  };
}

type Part = { shift: number; weight: number; tests: number };

export interface PanelCorrection {
  playbookHash: string;
  /** Subtracted from the predicted rate: the measured bias times its weight. */
  pain: Part;
  reply: Part;
  basis: string;
}

/**
 * The correction for panels played by one playbook version: the measured bias, shrunk toward none by
 * tests / (tests + PRIOR_TESTS). No tests for that version (or "unknown"): nothing is shifted.
 */
export function panelCorrection(report: Pick<CalibrationReport, 'cells'>, playbookHash: string): PanelCorrection {
  const part = (metric: CalibrationMetric): Part => {
    const c = report.cells.find((x) => x.playbookHash === playbookHash && x.metric === metric);
    if (!c || playbookHash === UNKNOWN_VERSION) return { shift: 0, weight: 0, tests: 0 };
    const weight = c.tests / (c.tests + PRIOR_TESTS);
    return { shift: c.bias * weight, weight, tests: c.tests };
  };
  const pain = part('pain');
  const reply = part('reply');
  const words = (name: string, p: Part) =>
    p.tests
      ? `${name} ${p.shift >= 0 ? 'lowered' : 'raised'} by ${(Math.abs(p.shift) * 100).toFixed(1)} points (bias from ${p.tests} test${p.tests > 1 ? 's' : ''}, weight ${p.weight.toFixed(2)})`
      : `${name} unchanged (no real evidence for this version)`;
  return { playbookHash, pain, reply, basis: `${words('Pain', pain)}; ${words('reply', reply)}.` };
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** The panel's rates with a correction applied, held to 0-1. */
export function correctPanelRates(rates: { pain: number; reply: number }, c: Pick<PanelCorrection, 'pain' | 'reply'>): { pain: number; reply: number } {
  return { pain: clamp01(rates.pain - c.pain.shift), reply: clamp01(rates.reply - c.reply.shift) };
}

/**
 * A corrected panel score, 0-100, on the panel score's weights. With no correction it equals the mean-rate form
 * of panelScore() (which rounds per seat, so they can differ by a point). Still synthetic, never market evidence.
 */
export function correctPanelScore(seats: Seat[], c: Pick<PanelCorrection, 'pain' | 'reply'>): number | null {
  const rates = panelRates(seats);
  if (!rates) return null;
  const r = correctPanelRates(rates, c);
  return Math.round(100 * (PAIN_SHARE * r.pain + REPLY_SHARE * r.reply));
}
