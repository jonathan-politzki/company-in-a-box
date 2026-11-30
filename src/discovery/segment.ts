// Discovery, first step: turn "who to ask" into something that can be
// searched for and asked. A discovery test has no idea yet. tests.idea holds a
// segment ("heads of operations at US freight brokers"), and this stage
// writes the hypothesis the rest of the machine runs on:
//
//   icp     who to ask, specific enough to search a contact database;
//   pain    not known. Saying so is the point: it is what is being asked;
//   offer   nothing. There is nothing to sell yet and the email says so;
//   angles  two or three different QUESTIONS, one email variant each;
//   success and kill criteria as counts of replies.
//
// `pain` and `offer` are written here in code, not by the model, so a
// discovery test can never claim a pain it has not heard or a product it does
// not have. It takes the place of research, hypothesize and screen: with no
// idea there is nothing to score from the desk, so the desk score is a neutral
// default and the test waits for a place in the market like any other.
//
// Restraint: this stage narrows, it never widens. The people asked are in the
// United States (the guards hold anything else), at work, in a role that can
// be named. A segment that is not that ("everyone", consumers, another
// country) pauses the test before anyone is looked for.
//
// Safe to repeat: an active hypothesis means an earlier attempt committed,
// and nothing is written. The database allows one active hypothesis per test.

import { z } from 'zod';
import { getActiveHypothesis, now, run, tx } from '../db';
import { isUnitedStates } from '../guards';
import { generateJson } from '../llm';
import { DEFAULT_LOCATIONS, icpSchema, insertHypothesis, type HypothesisDraft } from '../stages/hypothesize';
import type { Icp, StageFn, StageResult } from '../types';
import { HARVEST_MIN_REPLIES, HARVEST_MIN_SENT } from './harvest';

/** With no idea there is nothing to rate: neither ahead of the queue nor behind it. */
export const DISCOVERY_DESK_SCORE = 50;
export const DISCOVERY_DESK_REASON =
  'Discovery default: there is no idea yet, so there is nothing to score from the desk. The test asks people what their problems are and waits its turn for a place in the market like any other.';

export const discoveryPain = (who: string): string =>
  `Not known yet. This test has no idea behind it: it asks ${who.replace(/[.\s]+$/, '')} what their biggest problems are, and their answers are the result.`;
export const DISCOVERY_OFFER =
  'Nothing to sell yet. There is no product, no page and no pitch: a founder who is starting a company for people in this role asks one question and builds from the answers.';

const criterion = (what: string) =>
  z
    .string()
    .min(10)
    .refine((s) => /\d/.test(s), `The ${what} criterion must state a count of replies out of a number of emails sent, e.g. "at least 5 replies that name a problem from 40 sent".`);

export const segmentSchema = z.object({
  fit: z.object({
    ok: z.boolean().describe('True when the segment is a nameable role at a kind of business, reachable at a work address in the United States.'),
    reason: z.string().describe('One sentence. When ok is false, what is wrong with the segment and how to narrow it.'),
  }),
  icp: icpSchema,
  questions: z
    .array(
      z.object({
        name: z.string().min(1).describe('Two or three words naming what the question is after, e.g. "time sink".'),
        question: z.string().min(15).refine((q) => q.trim().endsWith('?') && (q.match(/\?/g) ?? []).length === 1, 'Write one question, ending in a question mark.'),
      }),
    )
    .min(2, 'Give 2 or 3 questions')
    .max(3, 'Give 2 or 3 questions')
    .refine(
      (qs) => new Set(qs.map((q) => q.name.trim().toLowerCase())).size === qs.length && new Set(qs.map((q) => q.question.trim().toLowerCase())).size === qs.length,
      'Each question must ask something different',
    ),
  success_criteria: criterion('success'),
  kill_criteria: criterion('kill'),
  rationale: z.string().min(1).describe('Why these titles and these questions; which parts are guesses.'),
});
export type SegmentDraft = z.infer<typeof segmentSchema>;

/** What the discovery-segment playbook is given. */
export function segmentInput(segment: string) {
  return {
    segment,
    rules: {
      country: 'United States only. Outreach to any other country is held.',
      addresses: 'Work addresses only.',
      the_test_concludes_after: `at least ${HARVEST_MIN_SENT} emails sent and ${HARVEST_MIN_REPLIES} replies from people`,
    },
  };
}

export interface SegmentDeps {
  generateJson: typeof generateJson;
}

const defaults: SegmentDeps = { generateJson };

export function makeSegment(overrides: Partial<SegmentDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx): Promise<StageResult> => {
    const { test } = ctx;
    const scored = () =>
      run('UPDATE tests SET desk_score = ?, desk_score_reason = ?, updated_at = ? WHERE id = ? AND desk_score IS NULL', DISCOVERY_DESK_SCORE, DISCOVERY_DESK_REASON, now(), test.id);
    const already = async (version: number): Promise<StageResult> => {
      await scored();
      return { next: 'awaiting_capacity', summary: `Hypothesis v${version} already says who to ask and what; nothing was written.` };
    };

    // The context may be older than the database (a retry after a crash): ask the database.
    const active = await getActiveHypothesis(test.id);
    if (active) return already(active.version);

    const out = await deps.generateJson({ ctx, playbook: 'discovery-segment', input: segmentInput(test.idea), schema: segmentSchema, effort: 'high' });

    const stop = (why: string): StageResult => ({
      next: 'research',
      summary: `Nobody will be asked yet: ${why}`,
      pause: `This discovery test cannot ask "${test.idea.slice(0, 200)}": ${why} Conclude it and start a discovery test for a narrower segment, for example "heads of operations at US freight brokers".`,
    });
    if (!out.fit.ok) return stop(out.fit.reason.replace(/\s+/g, ' ').trim() || 'the segment is not a role at a kind of business that can be reached at work in the United States.');
    const named = out.icp.locations.map((l) => l.trim()).filter(Boolean);
    if (named.length && !named.some((l) => isUnitedStates(l))) {
      return stop(`it is about people in ${named.slice(0, 3).join(', ')}, and Pivot writes only to people in the United States for now.`);
    }

    // United States only, whatever came back: discovery adds no way around the limits on who is written to.
    const icp: Icp = { ...out.icp, locations: [...DEFAULT_LOCATIONS] };
    const draft: HypothesisDraft = {
      icp,
      pain: discoveryPain(icp.summary),
      offer: DISCOVERY_OFFER,
      angles: out.questions.map((q) => ({ name: q.name.trim(), pitch: q.question.replace(/\s+/g, ' ').trim() })),
      success_criteria: out.success_criteria,
      kill_criteria: out.kill_criteria,
      rationale: out.rationale,
    };

    let version: number;
    try {
      version = await tx(async () => {
        const row = await insertHypothesis({ testId: test.id, parentId: null, draft });
        await scored();
        return row.version;
      });
    } catch (err) {
      // Another attempt of this step committed its hypothesis while the model was working. Keep that one.
      const winner = await getActiveHypothesis(test.id);
      if (!winner) throw err;
      ctx.log(`hypothesis v${winner.version} was written by another attempt; this draft was discarded`);
      return already(winner.version);
    }

    ctx.log(`discovery v${version}: asking ${icp.summary}: ${draft.angles.map((a) => a.pitch).join(' | ')}`);
    return {
      next: 'awaiting_capacity',
      summary:
        `Asking ${icp.summary} (United States). ${draft.angles.length} questions: ${draft.angles.map((a) => a.name).join(', ')}. ` +
        `Nothing is offered and no pain is assumed. Success: ${draft.success_criteria} Kill: ${draft.kill_criteria} Desk score ${DISCOVERY_DESK_SCORE} by default. Waiting for a place in the market.`,
    };
  };
}

export const segment = makeSegment();
