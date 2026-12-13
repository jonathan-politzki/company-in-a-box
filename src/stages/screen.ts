// Screen: score the idea from the desk (0 to 100) before it may use scarce resources. One model
// call, judged only on the hypothesis and the research notes; the allocator (src/portfolio/portfolio.ts)
// admits the best scores into the market, so a score that flatters every idea makes the queue
// useless. The model rates four factors; enforced in code:
//   - the desk score is the sum of the ratings, never a separate number the model could set;
//   - a cited note must be one it was given; invented ids are dropped;
//   - pain no cited, sourced note supports cannot rate above PAIN_CAP_UNSOURCED;
//   - a customer outside the countries Company in a Box may email cannot rate above TESTABLE_CAP_ABROAD.
// The synthetic panel, when asked, is one more input, labelled synthetic: it can colour a
// rating but never stands in for a source, and is never a citable note.
//
// Safe to repeat: the score is written once per hypothesis version.

import { z } from 'zod';
import { all, getActiveHypothesis, getTest, run } from '../core/db';
import { generateJson } from '../model/llm';
import { PANEL_MIN_ANSWERED, SYNTHETIC_LABEL, readPanel, type PanelRead } from '../market/panel';
import { calibrationReport, correctPanelScore, panelCorrection, panelVersion } from '../market/calibration';
import type { Hypothesis, ResearchNote, StageContext, StageFn } from '../core/types';
import { hypothesisForModel, notesForModel } from './hypothesize';

const MAX_NOTES = 60;
const MAX_REASON_CHARS = 1800;
/** Countries a send is not held for (see the guards). */
const SENDABLE = new Set(['united states', 'usa', 'us', 'u.s.', 'u.s.a.', 'united states of america']);

export const FACTOR_MAX = 25;
/** The most "is the pain evidenced" can rate when no cited pain note was read on a page. */
export const PAIN_CAP_UNSOURCED = 8;
/** The most "can a cold email test it" can rate when the customer is outside the countries Company in a Box emails. */
export const TESTABLE_CAP_ABROAD = 8;

export const FACTORS = ['buyer', 'pain', 'space', 'testable'] as const;
export type Factor = (typeof FACTORS)[number];

const LABEL: Record<Factor, string> = { buyer: 'Buyer', pain: 'Pain', space: 'Space', testable: 'Testable' };

const factor = (what: string) =>
  z.object({
    rating: z.number().describe(`0 to ${FACTOR_MAX}: ${what}`),
    reason: z.string().min(1).describe('One or two sentences. Say what the rating rests on and what is missing.'),
    notes: z.array(z.string()).describe('Ids of the research notes this rating leans on, e.g. ["n3","n7"]. Empty when it rests on no note.'),
  });

export const screenSchema = z.object({
  buyer: factor('is the buyer identifiable and reachable by business email'),
  pain: factor('is the pain evidenced by sourced notes, or only guessed'),
  space: factor('how open is the space (crowded with good, cheap answers rates low)'),
  testable: factor('can a short cold email plausibly test this'),
  score: z.number().describe('0 to 100: the sum of the four ratings.'),
  summary: z.string().min(1).describe('Two sentences for the person reading a list of scores: the strongest reason for and the strongest reason against.'),
});
export type ScreenOutput = z.infer<typeof screenSchema>;

type NoteLike = Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'>;

export interface PanelCalibrationNote {
  score: number | null;
  basis: string;
}

/** The panel as the screen playbook sees it: counts and the summary, every part of it under a label that says synthetic. */
export function panelForScreen(
  panel: Pick<PanelRead, 'score' | 'summary' | 'tally'> | null | undefined,
  calibration?: PanelCalibrationNote | null,
) {
  if (!panel || !panel.tally.seats) return null;
  const t = panel.tally;
  const best = t.angles[0];
  return {
    what_this_is: `${SYNTHETIC_LABEL} Weigh it below every sourced note. It is not a note and cannot be cited.`,
    seats: t.seats,
    has_pain: t.hasPain,
    would_reply_to_a_cold_email: t.wouldReply,
    panel_score_0_to_100: panel.score,
    ...(calibration
      ? {
          calibrated_panel_score_0_to_100: calibration.score,
          calibration_basis: calibration.basis,
        }
      : {}),
    top_objections: t.objections.slice(0, 3).map((o) => ({ kind: o.label, seats: o.count, example: o.example })),
    angle_that_landed_best: best ? { angle: best.angle, seats: best.count } : null,
    summary: panel.summary,
  };
}

/** What the screen playbook is given. Also used by the evals, so they judge what production sends. */
export function screenInput(opts: {
  idea: string;
  hypothesis: Parameters<typeof hypothesisForModel>[0];
  notes: NoteLike[];
  /** What the synthetic panel said about this hypothesis, when one was asked. */
  panel?: Pick<PanelRead, 'score' | 'summary' | 'tally'> | null;
  /** Historical bias correction applied to the synthetic panel score, when available. */
  panelCalibration?: PanelCalibrationNote | null;
}) {
  const sourced = opts.notes.filter((n) => n.confidence === 'sourced');
  return {
    idea: opts.idea,
    hypothesis: hypothesisForModel(opts.hypothesis),
    research_notes: notesForModel(opts.notes),
    note_counts: {
      total: opts.notes.length,
      sourced: sourced.length,
      guesses: opts.notes.length - sourced.length,
      sourced_pain: sourced.filter((n) => n.kind === 'pain').length,
      sourced_buyer: sourced.filter((n) => n.kind === 'buyer').length,
      competitors: opts.notes.filter((n) => n.kind === 'competitor').length,
    },
    synthetic_panel: panelForScreen(opts.panel, opts.panelCalibration),
    rules: { factor_max: FACTOR_MAX, pain_cap_without_a_sourced_note: PAIN_CAP_UNSOURCED, testable_cap_outside_the_united_states: TESTABLE_CAP_ABROAD },
  };
}

export interface DeskScore {
  /** 0 to 100: the sum of the four ratings after the rules. */
  score: number;
  ratings: Record<Factor, number>;
  /** Note ids each factor cited that exist. */
  cited: Record<Factor, string[]>;
  /** What the rules changed, in plain words. Empty when nothing was changed. */
  adjustments: string[];
  /** The text stored on the test. */
  reason: string;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const clampRating = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.min(FACTOR_MAX, Math.round(n))) : 0);

/** The marker a stored reason starts with, so a repeated run can tell which hypothesis was scored. */
export const reasonPrefix = (version: number): string => `Hypothesis v${version}.`;

/** Apply the rules to what the model wrote and build the stored score and reason. */
export function deskScore(out: ScreenOutput, opts: { hypothesis: Pick<Hypothesis, 'version' | 'icp'>; notes: NoteLike[] }): DeskScore {
  const byId = new Map(notesForModel(opts.notes).map((n) => [n.id, n]));
  const adjustments: string[] = [];
  const ratings = {} as Record<Factor, number>;
  const cited = {} as Record<Factor, string[]>;
  let invented = 0;
  for (const f of FACTORS) {
    ratings[f] = clampRating(out[f].rating);
    const ids = [...new Set(out[f].notes.map((id) => id.trim().toLowerCase()))];
    cited[f] = ids.filter((id) => byId.has(id));
    invented += ids.length - cited[f].length;
  }
  if (invented) adjustments.push(`${invented} cited note id${invented > 1 ? 's do' : ' does'} not exist and ${invented > 1 ? 'were' : 'was'} dropped`);

  // Pain counts as evidenced only when a cited note about it was read on a page.
  const painSourced = cited.pain.some((id) => byId.get(id)!.confidence === 'sourced');
  if (!painSourced && ratings.pain > PAIN_CAP_UNSOURCED) {
    adjustments.push(`pain lowered from ${ratings.pain} to ${PAIN_CAP_UNSOURCED}: no sourced note supports it`);
    ratings.pain = PAIN_CAP_UNSOURCED;
  }
  const locations = opts.hypothesis.icp.locations.map((l) => l.trim().toLowerCase()).filter(Boolean);
  if (locations.length && !locations.some((l) => SENDABLE.has(l)) && ratings.testable > TESTABLE_CAP_ABROAD) {
    adjustments.push(`testable lowered from ${ratings.testable} to ${TESTABLE_CAP_ABROAD}: outreach outside the United States is held`);
    ratings.testable = TESTABLE_CAP_ABROAD;
  }

  const score = FACTORS.reduce((sum, f) => sum + ratings[f], 0);
  const stated = Math.round(out.score);
  if (Number.isFinite(stated) && Math.abs(stated - score) > 2 && !adjustments.length) adjustments.push(`the model stated ${stated}; the sum of its ratings is ${score}`);

  const parts = FACTORS.map((f) => `${LABEL[f]} ${ratings[f]}/${FACTOR_MAX}: ${squash(out[f].reason)}${cited[f].length ? ` [${cited[f].join(', ')}]` : ''}`);
  const sources = [...new Set(FACTORS.flatMap((f) => cited[f]))]
    .map((id) => ({ id, url: byId.get(id)!.source_url, confidence: byId.get(id)!.confidence }))
    .map((n) => `${n.id} ${n.confidence === 'sourced' && n.url ? n.url : '(guess)'}`);
  let reason = `${reasonPrefix(opts.hypothesis.version)} ${squash(out.summary)} ${parts.join(' ')}`;
  if (adjustments.length) reason += ` Adjusted: ${adjustments.join('; ')}.`;
  if (reason.length > MAX_REASON_CHARS) reason = `${reason.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…`;
  if (sources.length) reason += ` Notes: ${sources.join('; ')}`.slice(0, 1200);
  return { score, ratings, cited, adjustments, reason };
}

export interface ScreenDeps {
  generateJson: typeof generateJson;
  /**
   * Writes the decision memo once the score is recorded, and returns a sentence for the summary. Null: no memo.
   * The engine hands in the real one (deskMemoStep in src/market/memo.ts): the memo reads the desk report, which reads
   * this file, so it cannot be imported here.
   */
  memo: ((ctx: StageContext, hypothesis: Hypothesis) => Promise<string>) | null;
}

export function makeScreen(overrides: Partial<ScreenDeps> = {}): StageFn {
  const deps: ScreenDeps = { generateJson, memo: null, ...overrides };
  const memoFor = async (ctx: StageContext, hypothesis: Hypothesis) => (deps.memo ? ` ${await deps.memo(ctx, hypothesis)}` : '');
  const already = (score: number, version: number, memo = '') => ({
    next: 'awaiting_capacity' as const,
    summary: `Desk score ${Math.round(score)} of 100 was already recorded for hypothesis v${version}; nothing was repeated.${memo}`,
  });

  return async (ctx) => {
    const { test } = ctx;
    const hypothesis = await getActiveHypothesis(test.id);
    if (!hypothesis) return { next: 'hypothesize', summary: 'There is no hypothesis to score; writing one first.' };

    // The context may be older than the database (a retry after a crash): ask the database.
    const fresh = (await getTest(test.id)) ?? test;
    const prefix = reasonPrefix(hypothesis.version);
    // A retry after the score was stored still owes the memo.
    if (fresh.desk_score != null && fresh.desk_score_reason?.startsWith(prefix)) return already(fresh.desk_score, hypothesis.version, await memoFor(ctx, hypothesis));

    const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id LIMIT ?', test.id, MAX_NOTES);
    const panel = await readPanel(test.id, hypothesis.id);
    let panelCalibration: PanelCalibrationNote | null = null;
    if (panel && panel.rows.length >= PANEL_MIN_ANSWERED) {
      const times = panel.rows.map((r) => r.created_at).sort();
      const dominantHash = await panelVersion(test.id, times[0], times[times.length - 1]);
      const report = await calibrationReport(test.workspace_id);
      const correction = panelCorrection(report, dominantHash);
      panelCalibration = {
        score: correctPanelScore(panel.rows, correction),
        basis: correction.basis,
      };
    }
    const out = await deps.generateJson({
      ctx,
      playbook: 'screen',
      // The panel for this hypothesis version only: an earlier version's panel says nothing about this one.
      input: screenInput({ idea: test.idea, hypothesis, notes, panel, panelCalibration }),
      schema: screenSchema,
    });

    const desk = deskScore(out, { hypothesis, notes });
    for (const a of desk.adjustments) ctx.log(`screen: ${a}`);
    // One statement, after the model work. A score already written for this version is left alone.
    const wrote = await run(
      'UPDATE tests SET desk_score = ?, desk_score_reason = ?, updated_at = ? WHERE id = ? AND (desk_score IS NULL OR desk_score_reason IS NULL OR left(desk_score_reason, ?) <> ?)',
      desk.score,
      desk.reason,
      new Date().toISOString(),
      test.id,
      prefix.length,
      prefix,
    );
    if (!wrote) return already((await getTest(test.id))!.desk_score ?? desk.score, hypothesis.version, await memoFor(ctx, hypothesis));
    ctx.log(`desk score ${desk.score}: ${FACTORS.map((f) => `${f} ${desk.ratings[f]}`).join(', ')}`);
    const memo = await memoFor(ctx, hypothesis);
    return {
      next: 'awaiting_capacity',
      summary: `Desk score ${desk.score} of 100 (${FACTORS.map((f) => `${LABEL[f].toLowerCase()} ${desk.ratings[f]}`).join(', ')}). ${squash(out.summary)}${memo} Waiting for a place in the market.`,
    };
  };
}

/** The screen without a memo. The engine runs it with one (STAGES in src/core/engine.ts). */
export const screen = makeScreen();
