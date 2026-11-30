// The portfolio brain: the one place that holds the whole picture across tests.
//
// A system job ('system.brain'). At most every few hours, and only when
// something changed, it reads every test of a workspace (hypotheses, research
// briefs, desk scores, synthetic panels and any real evidence) and writes:
//   - a portfolio memo (portfolio_memos), in separate sections for real market
//     evidence, desk research and synthetic panels;
//   - structured insights (portfolio_insights): segments that keep showing up
//     with evidence, competitors that recur, angles that worked or failed with
//     numbers, ideas that are near-duplicates, and suggested next tests, each
//     linked to the tests it came from (portfolio_insight_tests).
// Hypothesize (and learn) read the insights that matter to their test through
// src/research/insights.ts.
//
// Real, desk and synthetic are kept apart by construction:
//   - the model is given each test's real evidence, desk research and
//     synthetic panel under separate keys, and each insight must name its basis;
//   - an insight on a "real" basis may cite only tests that sent real email;
//     one that cites any other test is dropped. Its numbers are written by
//     code from the counted metrics, never by the model;
//   - when no test has sent a real email, the memo's real-evidence section is
//     written by code and says there is none, whatever the model wrote;
//   - a synthetic insight is always shown with the label that says it is not
//     market evidence.
//
// Bounded: one model call per run, at most MAX_TESTS tests read, a daily spend
// cap (PIVOT_BRAIN_DAILY_USD, default $2). Its spend belongs to no test; it is
// recorded in llm_calls with no test id and on the memo.
//
// Safe to repeat: a memo is keyed by the fingerprint of what was read, written
// with its insights (and any idea candidates) in one transaction after the
// model work. An unchanged portfolio is not read twice.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { all, insert, insertIfAbsent, newId, now, one, tx } from './db';
import { complete, enqueue, type Job } from './jobs';
import { generateJson, type CostSink } from './llm';
import { log } from './log';
import { testMetrics, type TestMetrics } from './metrics';
import { readPanel } from './panel';
import { latestBrief } from './research/brief';
import { BASIS_LABEL, type InsightBasis, type InsightKind, type InsightRow } from './research/insights';
import { numbersLine } from './stages/learn';
import type { CandidateEvidence, HypothesisRow, Icp, IdeaCandidate, PitchAngle, ResearchNote, Test } from './types';

export const BRAIN_KIND = 'system.brain';
export const MAX_TESTS = 60;
const HOUR_MS = 3_600_000;

const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v >= 0 ? v : fallback;
};

const clip = (s: string | null | undefined, n: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

// ---------------------------------------------------------------------------
// What the brain reads

interface TestState {
  ref: string;
  test: Test;
  metrics: TestMetrics;
  input: Record<string, unknown>;
}

async function readTest(test: Test, ref: string): Promise<TestState> {
  const hyps = await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version', test.id);
  const active = hyps.find((h) => h.status === 'active') ?? hyps.at(-1) ?? null;
  const brief = await latestBrief(test.id);
  const competitors = await all<Pick<ResearchNote, 'claim' | 'confidence'>>(
    "SELECT claim, confidence FROM research_notes WHERE test_id = ? AND kind = 'competitor' ORDER BY (confidence = 'sourced') DESC, created_at, id LIMIT 6",
    test.id,
  );
  const metrics = await testMetrics(test.id);
  const panel = active ? await readPanel(test.id, active.id) : null;
  const icp = (h: HypothesisRow) => {
    try {
      return (JSON.parse(h.icp_json) as Icp).summary;
    } catch {
      return '';
    }
  };
  const angles = (h: HypothesisRow) => {
    try {
      return (JSON.parse(h.angles_json) as PitchAngle[]).map((a) => a.name);
    } catch {
      return [];
    }
  };

  return {
    ref,
    test,
    metrics,
    input: {
      ref,
      test: test.slug,
      idea: clip(test.idea, 300),
      kind: test.kind,
      stage: test.stage,
      status: test.status,
      verdict: test.verdict ? { verdict: test.verdict, reason: clip(test.verdict_reason, 300) } : null,
      // What the desk found. Not market evidence.
      desk: {
        desk_score: test.desk_score == null ? null : Math.round(test.desk_score),
        hypothesis: active ? { version: active.version, status: active.status, customer: icp(active), pain: clip(active.pain, 240), angles: angles(active) } : null,
        earlier_hypotheses: hyps.filter((h) => h !== active).map((h) => ({ version: h.version, status: h.status, customer: icp(h) })),
        research_brief: brief
          ? {
              summary: clip(brief.summary, 400),
              segments: brief.segments.map((s) => ({ name: s.name, strength: s.strength, sourced_notes: s.sourced_evidence })),
              gaps: brief.gaps.slice(0, 3).map((g) => clip(g, 200)),
            }
          : null,
        competitor_notes: competitors.map((c) => ({ claim: clip(c.claim, 200), confidence: c.confidence })),
      },
      // Made-up respondents played by a model. Never market evidence.
      synthetic_panel: panel?.tally.seats
        ? {
            label: BASIS_LABEL.synthetic,
            seats: panel.tally.seats,
            has_pain: panel.tally.hasPain,
            would_reply: panel.tally.wouldReply,
            score_0_to_100: panel.score,
            angle_that_landed_best: panel.tally.angles[0]?.angle ?? null,
            top_objection: panel.tally.objections[0]?.label ?? null,
          }
        : null,
      // What real people did. Null when no real email was sent: then this test has no market evidence.
      real_evidence:
        metrics.sent > 0
          ? {
              numbers: numbersLine(metrics),
              by_angle: metrics.byVariant.filter((v) => v.sent > 0).map((v) => ({ angle: v.label, sent: v.sent, replies: v.replies, positive: v.positive, signups: v.signups })),
            }
          : null,
      dry_run_drafts: metrics.dryRun || undefined,
    },
  };
}

/** Every test the brain reads for a workspace, newest activity first, bounded. */
export async function readPortfolio(workspaceId: string, maxTests = MAX_TESTS): Promise<TestState[]> {
  const tests = await all<Test>('SELECT * FROM tests WHERE workspace_id = ? ORDER BY updated_at DESC, id LIMIT ?', workspaceId, maxTests);
  const states: TestState[] = [];
  for (const [i, t] of tests.entries()) states.push(await readTest(t, `T${i + 1}`));
  return states;
}

export function brainInput(states: TestState[]) {
  return {
    tests: states.map((s) => s.input),
    counts: {
      tests: states.length,
      with_real_sends: states.filter((s) => s.metrics.sent > 0).length,
      with_a_synthetic_panel: states.filter((s) => s.input.synthetic_panel).length,
      with_a_research_brief: states.filter((s) => (s.input.desk as { research_brief: unknown }).research_brief).length,
      concluded: states.filter((s) => s.test.status === 'concluded').length,
    },
  };
}

/** sha256 of what the brain read: the same portfolio gives the same fingerprint. */
export const fingerprintOf = (input: unknown): string => createHash('sha256').update(JSON.stringify(input)).digest('hex');

// ---------------------------------------------------------------------------
// What the model writes

const refs = z.array(z.string()).describe('The refs of the tests this rests on, e.g. ["T2","T5"].');
const basis = z.enum(['real', 'desk', 'synthetic']).describe('real: rests only on real_evidence. desk: on the desk research. synthetic: on a synthetic_panel.');

export const brainSchema = z.object({
  memo: z.object({
    real_evidence: z.string().describe('What real people did across tests, quoting the numbers in real_evidence. Empty when no test has real_evidence.'),
    desk_research: z.string().min(1).describe('What the desk research across tests shows: segments, competitors, gaps.'),
    synthetic_panels: z.string().describe('What the synthetic panels said, as a first read. Empty when there are none.'),
    where_to_go_next: z.string().min(1).describe('Where attention should go next, and why, naming the kind of evidence each reason rests on.'),
  }),
  insights: z
    .array(
      z.object({
        kind: z.enum(['segment', 'competitor', 'angle', 'duplicate']),
        basis,
        title: z.string().min(1).describe('One line.'),
        detail: z.string().min(1).describe('Two or three sentences, naming the tests by ref.'),
        tests: refs,
      }),
    )
    .describe('What holds across tests. At most 16.'),
  next_tests: z
    .array(
      z.object({
        title: z.string().min(1),
        idea: z.string().min(1).describe('The idea as it would be dropped into Pivot, one or two sentences.'),
        why: z.string().min(1).describe('What across the portfolio suggests it, naming tests by ref.'),
        basis,
        tests: refs,
      }),
    )
    .describe('Up to four new tests worth running. Empty when nothing is suggested.'),
});
export type BrainOutput = z.infer<typeof brainSchema>;

const MAX_INSIGHTS = 16;
const MAX_NEXT = 4;

export interface CleanInsight {
  kind: InsightKind;
  basis: InsightBasis;
  title: string;
  detail: string;
  numbers: string | null;
  testIds: string[];
  /** kind next_test only. */
  idea?: string;
}

/** Apply the rules: known tests only, "real" only on tests that sent, numbers from code, duplicates across two or more tests. */
export function cleanBrain(out: BrainOutput, states: TestState[]): { insights: CleanInsight[]; dropped: string[]; memo: BrainOutput['memo'] } {
  const byRef = new Map(states.map((s) => [s.ref.toLowerCase(), s]));
  const dropped: string[] = [];
  const resolve = (list: string[]) => [...new Set(list.map((r) => r.trim().toLowerCase()))].map((r) => byRef.get(r)).filter((s): s is TestState => !!s);

  const one = (kind: InsightKind, b: InsightBasis, title: string, detail: string, list: string[], idea?: string): CleanInsight | null => {
    const cited = resolve(list);
    const name = clip(title, 200);
    if (!cited.length) return dropped.push(`"${name}": cites no test that was read`), null;
    if (b === 'real') {
      const noSends = cited.filter((s) => s.metrics.sent === 0);
      if (noSends.length) return dropped.push(`"${name}": called real evidence, but ${noSends.map((s) => s.test.slug).join(', ')} sent no real email`), null;
    }
    if (kind === 'duplicate' && cited.length < 2) return dropped.push(`"${name}": a duplicate needs two tests`), null;
    const numbers = b === 'real' ? cited.map((s) => `${s.test.slug}: ${numbersLine(s.metrics)}`).join(' | ') : null;
    return { kind, basis: b, title: name, detail: clip(detail, 1200), numbers, testIds: cited.map((s) => s.test.id), ...(idea ? { idea: clip(idea, 1000) } : {}) };
  };

  const insights: CleanInsight[] = [];
  for (const i of out.insights.slice(0, MAX_INSIGHTS)) {
    const c = one(i.kind, i.basis, i.title, i.detail, i.tests);
    if (c) insights.push(c);
  }
  for (const n of out.next_tests.slice(0, MAX_NEXT)) {
    const c = one('next_test', n.basis, n.title, n.why, n.tests, n.idea);
    if (c) insights.push(c);
  }
  const anyReal = states.some((s) => s.metrics.sent > 0);
  const memo = {
    ...out.memo,
    real_evidence: anyReal ? out.memo.real_evidence : 'No test has sent a real email yet, so there is no market evidence. Everything below is desk research or synthetic.',
  };
  return { insights, dropped, memo };
}

const SECTION = { real: 'Real market evidence', desk: 'Desk research (not market evidence)', synthetic: 'Synthetic panels (made-up respondents played by a model; not market evidence)' };

/** The memo as stored: real, desk and synthetic in their own sections, then the insights by basis. Built in code. */
export function memoText(opts: { at: string; states: TestState[]; memo: BrainOutput['memo']; insights: CleanInsight[] }): string {
  const slug = new Map(opts.states.map((s) => [s.test.id, s.test.slug]));
  const real = opts.states.filter((s) => s.metrics.sent > 0).length;
  const list = (b: InsightBasis) =>
    opts.insights
      .filter((i) => i.basis === b && i.kind !== 'next_test')
      .map((i) => `- [${i.kind}] ${i.title}. ${i.detail} (tests: ${i.testIds.map((id) => slug.get(id)).join(', ')})${i.numbers ? ` [numbers: ${i.numbers}]` : ''}`);
  const next = opts.insights.filter((i) => i.kind === 'next_test').map((i) => `- ${i.title}: ${i.idea ?? ''} Why: ${i.detail} [${i.basis}]`);
  const block = (title: string, text: string, items: string[]) => [title, text.trim() || '(nothing)', ...items].join('\n');
  return [
    `Portfolio memo, ${opts.at.slice(0, 16).replace('T', ' ')} UTC: ${opts.states.length} tests read, ${real} with real email sent.`,
    block(SECTION.real, opts.memo.real_evidence, list('real')),
    block(SECTION.desk, opts.memo.desk_research, list('desk')),
    block(SECTION.synthetic, opts.memo.synthetic_panels, list('synthetic')),
    block('Where to go next', opts.memo.where_to_go_next, next.length ? ['Suggested next tests:', ...next] : []),
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// A run

export interface BrainOptions {
  workspaceId?: string;
  generateJson?: typeof generateJson;
  /** Run even when the last memo is recent (not when nothing changed). */
  force?: boolean;
  /** No new memo sooner than this after the last one. Default PIVOT_BRAIN_EVERY_HOURS (3) hours. */
  minIntervalMs?: number;
  /** Model spend in 24 hours, USD. Default PIVOT_BRAIN_DAILY_USD (2). */
  maxDailyUsd?: number;
  /** File suggested next tests as idea candidates. Default PIVOT_BRAIN_CANDIDATES=on. */
  fileCandidates?: boolean;
  fileCandidate?: (c: any) => Promise<Pick<IdeaCandidate, 'id'>>;
  maxTests?: number;
  now?: () => number;
}

export interface BrainResult {
  workspaceId: string;
  status: 'written' | 'unchanged' | 'too_soon' | 'no_tests' | 'over_budget';
  reason: string;
  memoId: string | null;
  insights: number;
  candidates: number;
  testsRead: number;
  costUsd: number;
}

export const latestMemo = (workspaceId: string) =>
  one<{ id: string; fingerprint: string; memo: string; created_at: string; cost_usd: number }>('SELECT * FROM portfolio_memos WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', workspaceId);

const slugKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'idea';

/** One look across the tests of a workspace. Writes a memo only when something changed. */
export async function thinkAcrossTests(opts: BrainOptions = {}): Promise<BrainResult> {
  const workspaceId = opts.workspaceId ?? 'ws_default';
  const at = (opts.now ?? Date.now)();
  const result = (status: BrainResult['status'], reason: string, extra: Partial<BrainResult> = {}): BrainResult => ({ workspaceId, status, reason, memoId: null, insights: 0, candidates: 0, testsRead: 0, costUsd: 0, ...extra });

  const states = await readPortfolio(workspaceId, opts.maxTests ?? MAX_TESTS);
  if (!states.length) return result('no_tests', 'There are no tests to think across.');
  const input = brainInput(states);
  const fingerprint = fingerprintOf(input);
  const last = await latestMemo(workspaceId);
  if (last?.fingerprint === fingerprint) return result('unchanged', 'Nothing changed since the last memo.', { memoId: last.id, testsRead: states.length });
  const minInterval = opts.minIntervalMs ?? envNum('PIVOT_BRAIN_EVERY_HOURS', 3) * HOUR_MS;
  if (!opts.force && last && at - Date.parse(last.created_at) < minInterval) {
    return result('too_soon', `The last memo is from ${last.created_at}; the next may be written ${new Date(Date.parse(last.created_at) + minInterval).toISOString()} or later.`, { memoId: last.id, testsRead: states.length });
  }
  const maxDaily = opts.maxDailyUsd ?? envNum('PIVOT_BRAIN_DAILY_USD', 2);
  const spentToday = Number((await one<{ n: number }>('SELECT COALESCE(SUM(cost_usd), 0) AS n FROM portfolio_memos WHERE workspace_id = ? AND created_at > ?', workspaceId, new Date(at - 24 * HOUR_MS).toISOString()))?.n ?? 0);
  if (spentToday >= maxDaily) return result('over_budget', `The brain spent $${spentToday.toFixed(2)} in the last 24 hours (limit $${maxDaily.toFixed(2)}).`, { testsRead: states.length });

  let cost = 0;
  const sink: CostSink = { log: (line) => log.info('portfolio brain', { line }), addCost: async (usd) => void (cost += usd > 0 ? usd : 0) };
  const out = await (opts.generateJson ?? generateJson)({ ctx: sink, playbook: 'brain', input, schema: brainSchema, maxTokens: 12_000 });
  const { insights, dropped, memo } = cleanBrain(out, states);
  for (const d of dropped) log.info('portfolio brain: insight dropped', { reason: d });

  const stamp = new Date(at).toISOString();
  const text = memoText({ at: stamp, states, memo, insights });
  const file = opts.fileCandidates ?? process.env.PIVOT_BRAIN_CANDIDATES === 'on';
  // 'brain' is a candidate source the schema allows (idea_candidates.source is free text); the shared types do not list it yet.
  const fileCandidate: ((c: any) => Promise<Pick<IdeaCandidate, 'id'>>) | null = file ? (opts.fileCandidate ?? (await import('./ideas')).fileCandidate) : null;

  const written = await tx(async () => {
    const memoId = newId('pm');
    const first = await insertIfAbsent('portfolio_memos', {
      id: memoId,
      workspace_id: workspaceId,
      fingerprint,
      memo: text,
      tests_read: states.length,
      tests_with_real_evidence: states.filter((s) => s.metrics.sent > 0).length,
      cost_usd: cost,
      created_at: stamp,
    });
    if (!first) return null;
    let candidates = 0;
    for (const i of insights) {
      let candidateId: string | null = null;
      if (i.kind === 'next_test' && fileCandidate && i.idea) {
        const slugs = states.filter((s) => i.testIds.includes(s.test.id)).map((s) => s.test.slug);
        // Evidence kind 'brain': a model's reading across tests, never a person's words. See the note on shared types in the report.
        const evidence = [
          { kind: 'brain', text: `Suggested by Pivot's portfolio brain (a model reading across tests, not a person): ${i.detail}` },
          { kind: 'brain', text: `${BASIS_LABEL[i.basis]} Tests it draws on: ${slugs.join(', ')}.` },
          ...(i.numbers ? [{ kind: 'brain', text: `Numbers: ${i.numbers}` }] : []),
        ] as unknown as CandidateEvidence[];
        const c = await fileCandidate({ workspaceId, source: 'brain', dedupeKey: slugKey(i.title), title: i.title, idea: i.idea, evidence });
        candidateId = c.id;
        candidates++;
      }
      const row: InsightRow = { id: newId('pi'), workspace_id: workspaceId, memo_id: memoId, kind: i.kind, basis: i.basis, title: i.title, detail: i.detail, numbers: i.numbers, candidate_id: candidateId, created_at: stamp };
      await insert('portfolio_insights', row);
      for (const t of i.testIds) await insertIfAbsent('portfolio_insight_tests', { insight_id: row.id, test_id: t });
    }
    return { memoId, candidates };
  });
  if (!written) return result('unchanged', 'Another run wrote the memo for this portfolio first.', { testsRead: states.length, costUsd: cost });
  return result('written', `Read ${states.length} tests; wrote ${insights.length} insights${dropped.length ? ` (${dropped.length} dropped by the rules)` : ''}.`, {
    memoId: written.memoId,
    insights: insights.length,
    candidates: written.candidates,
    testsRead: states.length,
    costUsd: cost,
  });
}

/**
 * The handler for 'system.brain'. A declared function, not a const: the engine
 * reads it while its own module is still loading. It runs every workspace that
 * has tests, then queues itself again PIVOT_BRAIN_EVERY_HOURS (3) later,
 * unless PIVOT_BRAIN=off. payload { force: true } skips the interval check.
 */
export async function runBrainJob(job: Job, workerId: string): Promise<void> {
  let force = false;
  try {
    force = JSON.parse(job.payload_json || '{}')?.force === true;
  } catch {}
  const workspaces = await all<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM tests ORDER BY workspace_id');
  for (const { workspace_id } of workspaces) {
    try {
      const r = await thinkAcrossTests({ workspaceId: workspace_id, force });
      log.info('portfolio brain', { workspace: workspace_id, status: r.status, reason: r.reason, insights: r.insights, costUsd: r.costUsd });
    } catch (e) {
      // Let the queue retry with backoff. On the last attempt, give up on this run but keep the schedule.
      if (job.attempts < job.max_attempts) throw e;
      log.error('portfolio brain failed; waiting for the next run', { workspace: workspace_id, error: (e as Error).message });
    }
  }
  await tx(async () => {
    await complete(job, workerId);
    if (process.env.PIVOT_BRAIN !== 'off') await enqueue({ kind: BRAIN_KIND, runAt: new Date(Date.now() + envNum('PIVOT_BRAIN_EVERY_HOURS', 3) * HOUR_MS).toISOString() });
  });
}
