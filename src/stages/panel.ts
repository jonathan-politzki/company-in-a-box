// Panel: a fast first answer. Before any real market test, ask a synthetic
// panel of the customer profile about the active hypothesis, so the owner
// learns at the start whether the idea should be shot down, has promise, and
// what it is up against.
//
//   1. One model call writes the personas: made-up people, varied on purpose
//      (company size, seniority, how much the problem bites, people for whom
//      it is not a problem, sceptics), grounded in the research notes.
//   2. Each persona is interviewed in its own call on the fast model, a few at
//      a time, in character, shown the pain, the offer and the angles as a
//      cold email would put them.
//   3. One panel_responses row per seat; the score and the summary are
//      computed in code (src/panel.ts) and written to the test.
//
// Synthetic answers are never market evidence. This stage writes only
// panel_responses and tests.panel_score / tests.panel_summary: no message, no
// event, nothing src/metrics.ts counts.
//
// Safe to repeat: a seat is unique per test and hypothesis, so a second
// attempt asks only for the seats that are still empty, and the score is
// always recomputed from the rows that exist.

import { all, getActiveHypothesis, insertIfAbsent, newId, now, run } from '../db';
import { generateJson } from '../llm';
import { PANEL_MIN_ANSWERED, askPersonas, askSeat, panelRows, panelScore, panelSize, panelSummary, parsePersona, pool, tallyPanel } from '../panel';
import type { PanelPersona, ResearchNote, StageFn, StageResult } from '../types';

const MAX_NOTES = 60;

export interface PanelDeps {
  generateJson: typeof generateJson;
  /** How many seats. Read on every run, so a changed PIVOT_PANEL_SIZE applies to the next panel. */
  size: () => number;
  /** Interviews in flight at once. */
  concurrency: number;
  /** With less budget than this left, no persona call is made. */
  minBudgetUsd: number;
  /** With less budget than this left, no further interview is started. */
  minInterviewBudgetUsd: number;
}

const defaults: PanelDeps = { generateJson, size: () => panelSize(), concurrency: 4, minBudgetUsd: 0.1, minInterviewBudgetUsd: 0.01 };

export function makePanel(overrides: Partial<PanelDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx) => {
    const { test } = ctx;
    // The context may be older than the database (a retry after a crash): ask the database.
    const hypothesis = await getActiveHypothesis(test.id);
    if (!hypothesis) return { next: 'hypothesize', summary: 'There is no hypothesis to ask a panel about; writing one first.' };

    const size = deps.size();

    /** Score what is stored and write it to the test. The only place panel numbers are written. */
    const finish = async (why: string | null): Promise<StageResult> => {
      const rows = await panelRows(test.id, hypothesis.id);
      if (rows.length < PANEL_MIN_ANSWERED) {
        const summary = `Synthetic panel: ${rows.length} of ${size} seats answered${why ? ` (${why})` : ''}, too few to read anything from. No panel score was written.`;
        await run('UPDATE tests SET panel_score = NULL, panel_summary = ?, updated_at = ? WHERE id = ?', summary, now(), test.id);
        return { next: 'screen', summary };
      }
      const score = panelScore(rows)!;
      const summary = panelSummary(tallyPanel(rows));
      await run('UPDATE tests SET panel_score = ?, panel_summary = ?, updated_at = ? WHERE id = ?', score, summary, now(), test.id);
      ctx.log(`panel score ${score} from ${rows.length} synthetic seats (hypothesis v${hypothesis.version})`);
      return { next: 'screen', summary: `${summary} Panel score ${score} of 100 (synthetic)${why ? `; ${why}` : ''}.` };
    };

    const seated = await panelRows(test.id, hypothesis.id);
    const taken = new Set(seated.map((r) => r.seat));
    const missing = Array.from({ length: size }, (_, i) => i).filter((seat) => !taken.has(seat));
    if (!missing.length) return finish(null);

    if ((await ctx.remainingBudgetUsd()) < deps.minBudgetUsd) {
      ctx.log(`panel: too little budget left to ask ${missing.length} seats`);
      return finish('the budget for this test is nearly spent');
    }

    const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id LIMIT ?', test.id, MAX_NOTES);
    const existing: PanelPersona[] = seated.map((r) => parsePersona(r.persona_json));
    const personas = await askPersonas({ generateJson: deps.generateJson, ctx, idea: test.idea, hypothesis, notes, count: missing.length, existing });
    if (!personas.length) throw new Error('The model wrote no usable personas for the panel');
    if (personas.length < missing.length) ctx.log(`panel: asked for ${missing.length} personas, got ${personas.length} usable`);

    const errors: unknown[] = [];
    let outOfBudget = false;
    await pool(personas, deps.concurrency, async (persona, i) => {
      const seat = missing[i];
      if (outOfBudget || (await ctx.remainingBudgetUsd()) < deps.minInterviewBudgetUsd) {
        outOfBudget = true;
        return;
      }
      try {
        const answer = await askSeat({ generateJson: deps.generateJson, ctx, persona, hypothesis });
        // Another attempt may have filled this seat meanwhile: the first answer is kept.
        await insertIfAbsent('panel_responses', { id: newId('pr'), test_id: test.id, hypothesis_id: hypothesis.id, seat, persona_json: JSON.stringify(persona), ...answer, created_at: now() });
      } catch (err) {
        errors.push(err);
        ctx.log(`panel: seat ${seat} was not answered: ${(err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200)}`);
      }
    });

    const answered = (await panelRows(test.id, hypothesis.id)).length;
    // Too few answers because calls failed: fail the attempt, so the retry fills the empty seats.
    if (answered < PANEL_MIN_ANSWERED && errors.length && !outOfBudget) throw errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]));

    const short = size - answered;
    return finish(outOfBudget ? `${short} seats were not asked: the budget for this test is nearly spent` : short > 0 ? `${short} of ${size} seats did not answer` : null);
  };
}

export const panel = makePanel();
