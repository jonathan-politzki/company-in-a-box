// Shared fixtures for the tests of the research, hypothesis, panel, screen, page and learn
// stages and the desk report. Not a test file itself.

import assert from 'node:assert/strict';
import { getActiveHypothesis, getTest, insert, newId, now } from '../core/db';
import type { StageContext, Test } from '../core/types';
import { insertHypothesis, type HypothesisDraft } from './hypothesize';

export const IDEA = 'Scheduling software for mobile dog groomers';

export const draft = (over: Partial<HypothesisDraft> = {}): HypothesisDraft => ({
  icp: { summary: 'Owners of mobile grooming vans', titles: ['Owner'], seniorities: ['owner'], industries: ['Pet services'], companySizes: ['1,10'], locations: ['United States'], keywords: [] },
  pain: 'Double bookings and no-shows.',
  offer: 'A booking page that fills the route.',
  angles: [
    { name: 'No-shows', pitch: 'Cut no-shows with deposits.' },
    { name: 'Route', pitch: 'Fill gaps in the route.' },
  ],
  success_criteria: 'At least 3 positive replies from 40 sent.',
  kill_criteria: '0 positive replies after 40 sent.',
  rationale: 'Rests on n1.',
  ...over,
});

/** A new active test at `stage` with hypothesis v1 (`draft()` unless given; none when false). Extra columns in `row`. */
export async function newTest(stage: string, opts: { hypothesis?: HypothesisDraft | false; row?: Record<string, unknown> } = {}): Promise<string> {
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), idea: IDEA, status: 'active', stage, budget_usd: 5, spent_usd: 0, cycle: 0, created_at: now(), updated_at: now(), ...opts.row });
  if (opts.hypothesis !== false) await insertHypothesis({ testId: id, parentId: null, draft: opts.hypothesis ?? draft() });
  return id;
}

export type TestCtx = StageContext & { lines: string[] };

/** A stage context for a test as the database has it now, logging to `lines`. */
export async function stageCtx(testId: string, over: Partial<StageContext> = {}): Promise<TestCtx> {
  const lines: string[] = [];
  const base = { test: (await getTest(testId)) as Test, hypothesis: await getActiveHypothesis(testId), runId: 'r_1' };
  return { ...base, lines, log: (l) => void lines.push(l), addCost: async () => {}, remainingBudgetUsd: async () => 5, ...over };
}

/** Each call waits until `n` calls have arrived, so concurrent attempts are sure to overlap. */
export function barrier(n: number): () => Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let waiting = 0;
  return () => {
    if (++waiting === n) release();
    return gate;
  };
}

/** A fake generateJson answering from a list in order, recording what it was asked. */
export function scripted(answers: unknown[]) {
  const asked: any[] = [];
  const generateJson = (async (opts: any) => {
    asked.push(opts);
    if (!answers.length) assert.fail('the model was called more often than expected');
    return answers.shift();
  }) as any;
  return { asked, generateJson };
}

/** The named fields of an object, for one deepEqual instead of many equals. */
export const pick = <T extends object, K extends keyof T>(o: T, ...keys: K[]): Pick<T, K> => Object.fromEntries(keys.map((k) => [k, o[k]])) as Pick<T, K>;
