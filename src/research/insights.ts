// What the portfolio brain (src/portfolio-brain.ts) found across tests, as a
// stage sees it: the insights from the newest memo that matter to one test,
// bounded, each labelled with the tests it came from and with the kind of
// evidence it rests on. Real market evidence and synthetic panel results are
// labelled apart, and a synthetic one always says it is not market evidence.
//
// Read-only. Kept apart from the brain so a stage can read insights without
// loading what the brain needs to write them.

import { all, one } from '../db';
import type { Test } from '../types';

export type InsightBasis = 'real' | 'desk' | 'synthetic';
export type InsightKind = 'segment' | 'competitor' | 'angle' | 'duplicate' | 'next_test';

export const BASIS_LABEL: Record<InsightBasis, string> = {
  real: 'Real market evidence: what real people did (emails sent, replies, sign-ups).',
  desk: 'Desk research only (notes, briefs, hypotheses, desk scores): not market evidence.',
  synthetic: 'Synthetic: made-up respondents played by a model. A first read, not market evidence.',
};

export interface InsightRow {
  id: string;
  workspace_id: string;
  memo_id: string;
  kind: InsightKind;
  basis: InsightBasis;
  title: string;
  detail: string;
  numbers: string | null;
  candidate_id: string | null;
  created_at: string;
}

export interface InsightForModel {
  kind: InsightKind;
  evidence: string;
  insight: string;
  /** basis real only: the counted numbers, written by code. */
  numbers: string | null;
  from_tests: { test: string; idea: string; this_test: boolean }[];
}

export const MAX_INSIGHTS_FOR_A_TEST = 6;
const MAX_CHARS = 500;

const words = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 3 && !STOP.has(w)),
  );
const STOP = new Set(['that', 'this', 'with', 'from', 'they', 'their', 'there', 'which', 'have', 'into', 'over', 'more', 'than', 'only', 'test', 'tests', 'idea', 'ideas', 'companies', 'company', 'people', 'person']);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * The insights of the newest memo that matter to this test, best first: those
 * drawn from this test, then those whose words overlap its idea most. Suggested
 * next tests are left out. Empty when the brain has not run.
 */
export async function insightsForTest(test: Pick<Test, 'id' | 'workspace_id' | 'idea'>, limit = MAX_INSIGHTS_FOR_A_TEST): Promise<InsightForModel[]> {
  const ws = test.workspace_id ?? 'ws_default';
  const memo = await one<{ id: string }>('SELECT id FROM portfolio_memos WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', ws);
  if (!memo) return [];
  const rows = await all<InsightRow>("SELECT * FROM portfolio_insights WHERE memo_id = ? AND kind <> 'next_test' ORDER BY created_at, id", memo.id);
  if (!rows.length) return [];
  const links = await all<{ insight_id: string; test_id: string; slug: string; idea: string }>(
    `SELECT it.insight_id, it.test_id, t.slug, t.idea FROM portfolio_insight_tests it JOIN tests t ON t.id = it.test_id
     JOIN portfolio_insights i ON i.id = it.insight_id WHERE i.memo_id = ? ORDER BY t.slug`,
    memo.id,
  );
  const byInsight = new Map<string, typeof links>();
  for (const l of links) byInsight.set(l.insight_id, [...(byInsight.get(l.insight_id) ?? []), l]);

  const mine = words(test.idea);
  const scored = rows.map((r, i) => {
    const from = byInsight.get(r.id) ?? [];
    const own = from.some((f) => f.test_id === test.id);
    const theirs = words(`${r.title} ${r.detail} ${from.map((f) => f.idea).join(' ')}`);
    let overlap = 0;
    for (const w of mine) if (theirs.has(w)) overlap++;
    // Real evidence from anywhere is worth more than desk or synthetic reads that merely share words.
    const weight = r.basis === 'real' ? 1.5 : r.basis === 'synthetic' ? 0.5 : 1;
    return { r, from, score: (own ? 100 : 0) + overlap * weight, order: i };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, Math.max(0, limit))
    .map(({ r, from }) => ({
      kind: r.kind,
      evidence: BASIS_LABEL[r.basis],
      insight: clip(`${r.title}. ${r.detail}`.replace(/\s+/g, ' ').trim(), MAX_CHARS),
      numbers: r.basis === 'real' ? r.numbers : null,
      from_tests: from.map((f) => ({ test: f.slug, idea: clip(f.idea, 160), this_test: f.test_id === test.id })),
    }));
}
