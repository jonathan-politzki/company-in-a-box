// The decision memo. A score tells a person nothing they can act on. What stops an idea is the
// ramp: learning a market, its people, their problem, what already exists, whether the thing can
// be built, how it would win, whether the numbers work and how big it can get. An internal
// venture team answers those questions and then says go, reshape or kill. The memo is that
// answer for one hypothesis, written from the research before anyone is contacted.
//
// What keeps it honest:
//   - Every answer cites research notes by id. An id that does not exist is removed in code.
//   - An answer with no sourced note behind it cannot be called "answered": it is lowered to
//     "partly" and shown as resting on guesses. An answer with no note at all is "open".
//   - The synthetic panel may be mentioned as a first read. It is not a note and cannot be cited.
//   - It is a recommendation from the desk. Only what real people do sets a test's verdict.
//
// Safe to repeat: one memo per test, hypothesis and kind, written once after the model work.

import { z } from 'zod';
import { all, getActiveHypothesis, insertIfAbsent, newId, now, one, run } from '../core/db';
import { log } from '../core/log';
import { deskVerdict, parseDeskReason } from './deskreport';
import { fromTheOwner } from './intake';
import { generateJson } from '../model/llm';
import { readPanel } from './panel';
import { licenseRequirements } from '../repos/license';
import { repoFacts, reposOfTest } from '../repos/store';
import { hypothesisForModel, notesForModel } from '../stages/hypothesize';
import { panelForScreen } from '../stages/screen';
import type { Hypothesis, ResearchNote, StageContext, Test } from '../core/types';

/** The questions of the ramp, in the order a person asks them. The model answers exactly these. */
export const QUESTIONS = [
  { key: 'problem', question: 'Is the problem real?' },
  { key: 'customer', question: 'Who has it, and can they be reached?' },
  { key: 'alternatives', question: 'What do they use today, and what does it cost?' },
  { key: 'product', question: 'Can it be built, and from what?' },
  { key: 'edge', question: 'Why would this win?' },
  { key: 'economics', question: 'Do the numbers work?' },
  { key: 'scale', question: 'How big can it get?' },
] as const;
export type QuestionKey = (typeof QUESTIONS)[number]['key'];
const KEYS = QUESTIONS.map((q) => q.key) as [QuestionKey, ...QuestionKey[]];

export type AnswerState = 'answered' | 'partly' | 'open';
export type Recommendation = 'go' | 'reshape' | 'kill';

const answer = z.object({
  key: z.enum(KEYS),
  answer: z.string().min(1).describe('Two to four plain sentences. Numbers only as a note states them.'),
  state: z.enum(['answered', 'partly', 'open']).describe('answered: sourced notes settle it. partly: some evidence, real gaps. open: nothing here answers it.'),
  notes: z.array(z.string()).describe('Ids of the research notes the answer rests on, e.g. ["n3", "n7"]. Empty when it rests on none.'),
  still_open: z.string().describe('What is not known yet and what would settle it, in one sentence. Empty when nothing is open.'),
});

export const memoSchema = z.object({
  recommendation: z.enum(['go', 'reshape', 'kill']).describe('go: test this hypothesis in the market as it stands. reshape: the idea has a better form than this hypothesis; test that instead. kill: stop here.'),
  headline: z.string().min(1).describe('One sentence a busy person could act on: the call and the single strongest reason.'),
  why: z.string().min(1).describe('Three to five sentences: the reasoning behind the call, strongest evidence first, with the main thing against it.'),
  answers: z.array(answer).min(QUESTIONS.length).describe('One entry for each of the seven questions, in the order given.'),
  strongest_version: z.object({
    customer: z.string().min(1).describe('Who the best version of this idea is for, in one sentence.'),
    offer: z.string().min(1).describe('What they would be offered, in one or two sentences.'),
    why_this_one: z.string().min(1).describe('Why this form beats the others the notes suggest, including the hypothesis as written when it differs.'),
    differs_from_hypothesis: z.boolean(),
    notes: z.array(z.string()),
  }),
  next_step: z.object({
    do: z.string().min(1).describe('The cheapest thing that would move the largest open question, in one or two sentences.'),
    proves_it: z.string().min(1).describe('The result that would justify going further, as a count where possible.'),
    kills_it: z.string().min(1).describe('The result that should end it, as a count where possible.'),
  }),
  risks: z.array(z.object({ risk: z.string().min(1), notes: z.array(z.string()) })).max(4).describe('The things most likely to make this fail, worst first.'),
});
export type MemoDraft = z.infer<typeof memoSchema>;

export interface MemoAnswer {
  key: QuestionKey;
  question: string;
  answer: string;
  state: AnswerState;
  /** Whether a cited note was read on a page. False: the answer rests on guesses. */
  sourced: boolean;
  notes: string[];
  still_open: string | null;
}

export interface MemoSource {
  id: string;
  claim: string;
  url: string | null;
  title: string | null;
  guess: boolean;
}

export interface Memo {
  kind: 'desk';
  hypothesis_version: number;
  recommendation: Recommendation;
  headline: string;
  why: string;
  answers: MemoAnswer[];
  /** How many of the seven questions are answered, partly answered and open. */
  ledger: Record<AnswerState, number>;
  strongest_version: MemoDraft['strongest_version'];
  next_step: MemoDraft['next_step'];
  risks: MemoDraft['risks'];
  /** Every note the memo cites, so it can be read without the rest of the test. */
  sources: MemoSource[];
  /** What the code changed in what the model wrote. Empty when nothing. */
  adjustments: string[];
  /** Said wherever the memo is shown. */
  standing: string;
  created_at: string;
}

export const MEMO_STANDING =
  'Written from desk research before anyone was contacted. It is a recommendation, not a result: only what real people do can prove or kill the idea.';

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
type NoteLike = Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url' | 'source_title'>;

/** What the memo playbook is given. */
export async function memoInput(test: Test, hypothesis: Hypothesis, notes: NoteLike[]) {
  const [panel, repos] = await Promise.all([readPanel(test.id, hypothesis.id), reposOfTest(test.id)]);
  const desk = parseDeskReason(test.desk_score_reason);
  const owner = fromTheOwner(test);
  return {
    idea: test.idea,
    how_it_started: test.kind === 'repo' ? 'An open-source project, to be taken to market as its own company.' : test.kind === 'discovery' ? 'Problems people named when asked.' : "A person's idea.",
    ...(owner ? { from_the_owner: owner } : {}),
    hypothesis: hypothesisForModel(hypothesis),
    research_notes: notesForModel(notes),
    sourced_notes: notes.filter((n) => n.confidence === 'sourced').length,
    desk_score: { score_0_to_100: test.desk_score, verdict: deskVerdict(test.desk_score, test.panel_score).verdict, summary: desk.summary, factors: desk.factors },
    synthetic_panel: panelForScreen(panel),
    open_source_projects: repos.map((r) => ({
      relation: r.relation === 'subject' ? 'the project being sold' : 'could be built on',
      ...repoFacts(r),
      what_the_licence_requires: licenseRequirements(r.license_spdx),
      why_it_is_here: r.reason,
    })),
    questions: QUESTIONS,
  };
}

/** Apply the rules to what the model wrote. */
export function cleanMemo(out: MemoDraft, opts: { hypothesis: Pick<Hypothesis, 'version'>; notes: NoteLike[] }): Memo {
  const byId = new Map(notesForModel(opts.notes).map((n, i) => [n.id, { ...n, title: opts.notes[i]!.source_title ?? null }]));
  const adjustments: string[] = [];
  let invented = 0;
  const cite = (ids: string[]): string[] => {
    const clean = [...new Set(ids.map((id) => id.trim().toLowerCase()))];
    const real = clean.filter((id) => byId.has(id));
    invented += clean.length - real.length;
    return real;
  };
  const isSourced = (ids: string[]) => ids.some((id) => byId.get(id)!.confidence === 'sourced');

  const given = new Map(out.answers.map((a) => [a.key, a]));
  const answers: MemoAnswer[] = QUESTIONS.map(({ key, question }) => {
    const a = given.get(key);
    if (!a) {
      adjustments.push(`"${question}" was not answered and is shown as open`);
      return { key, question, answer: 'Not answered.', state: 'open', sourced: false, notes: [], still_open: 'Nothing in the research answers this.' };
    }
    const notes = cite(a.notes);
    const sourced = isSourced(notes);
    let state: AnswerState = a.state;
    if (state === 'answered' && !sourced) {
      state = notes.length ? 'partly' : 'open';
      adjustments.push(`"${question}" lowered from answered to ${state}: no note read on a page supports it`);
    } else if (state === 'partly' && !notes.length) {
      state = 'open';
      adjustments.push(`"${question}" lowered from partly to open: it cites no note`);
    }
    return { key, question, answer: squash(a.answer), state, sourced, notes, still_open: squash(a.still_open) || null };
  });

  const strongest = { ...out.strongest_version, customer: squash(out.strongest_version.customer), offer: squash(out.strongest_version.offer), why_this_one: squash(out.strongest_version.why_this_one), notes: cite(out.strongest_version.notes) };
  const risks = out.risks.map((r) => ({ risk: squash(r.risk), notes: cite(r.notes) }));
  if (invented) adjustments.push(`${invented} cited note id${invented > 1 ? 's do' : ' does'} not exist and ${invented > 1 ? 'were' : 'was'} dropped`);

  // "Go" says the questions that matter are answered. When the problem itself is open, that is not so.
  let recommendation: Recommendation = out.recommendation;
  const problem = answers.find((a) => a.key === 'problem')!;
  if (recommendation === 'go' && problem.state === 'open') {
    recommendation = 'reshape';
    adjustments.push('recommendation lowered from go to reshape: nothing sourced shows the problem is real');
  }

  const cited = [...new Set([...answers.flatMap((a) => a.notes), ...strongest.notes, ...risks.flatMap((r) => r.notes)])].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const ledger: Record<AnswerState, number> = { answered: 0, partly: 0, open: 0 };
  for (const a of answers) ledger[a.state]++;
  return {
    kind: 'desk',
    hypothesis_version: opts.hypothesis.version,
    recommendation,
    headline: squash(out.headline),
    why: squash(out.why),
    answers,
    ledger,
    strongest_version: strongest,
    next_step: { do: squash(out.next_step.do), proves_it: squash(out.next_step.proves_it), kills_it: squash(out.next_step.kills_it) },
    risks,
    sources: cited.map((id) => {
      const n = byId.get(id)!;
      return { id, claim: n.claim, url: n.confidence === 'sourced' ? n.source_url : null, title: n.title, guess: n.confidence !== 'sourced' };
    }),
    adjustments,
    standing: MEMO_STANDING,
    created_at: now(),
  };
}

/** The memo of a test's hypothesis, or null when none was written. With no hypothesis given: the newest. */
export async function getMemo(testId: string, hypothesisId?: string | null): Promise<Memo | null> {
  const row = hypothesisId
    ? await one<{ memo_json: string }>("SELECT memo_json FROM memos WHERE test_id = ? AND hypothesis_id = ? AND kind = 'desk'", testId, hypothesisId)
    : await one<{ memo_json: string }>("SELECT memo_json FROM memos WHERE test_id = ? AND kind = 'desk' ORDER BY created_at DESC, id DESC LIMIT 1", testId);
  if (!row) return null;
  try {
    return JSON.parse(row.memo_json) as Memo;
  } catch {
    return null;
  }
}

export interface MemoDeps {
  generateJson: typeof generateJson;
}

/** What the screen stage runs once it has stored the score: write the memo, and say what it concluded. */
export const deskMemoStep = async (ctx: StageContext, hypothesis: Hypothesis): Promise<string> => memoSentence((await writeMemo(ctx, hypothesis, { generateJson })).memo);

const MAX_NOTES = 80;

/** Write the desk memo for the active hypothesis, unless it exists. Returns it either way. */
export async function writeMemo(ctx: Pick<StageContext, 'test' | 'log' | 'addCost' | 'remainingBudgetUsd'> & Partial<StageContext>, hypothesis: Hypothesis, deps: MemoDeps): Promise<{ memo: Memo; written: boolean }> {
  const existing = await getMemo(ctx.test.id, hypothesis.id);
  if (existing) return { memo: existing, written: false };
  const test = (await one<Test>('SELECT * FROM tests WHERE id = ?', ctx.test.id)) ?? ctx.test;
  // The same notes, in the same order, as the screen cited: n3 means the same note in both.
  const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id LIMIT ?', test.id, MAX_NOTES);
  const out = await deps.generateJson({ ctx: ctx as StageContext, playbook: 'memo', input: await memoInput(test, hypothesis, notes), schema: memoSchema, effort: 'high', maxTokens: 8000 });
  const memo = cleanMemo(out, { hypothesis, notes });
  for (const a of memo.adjustments) ctx.log(`memo: ${a}`);
  const wrote = await insertIfAbsent('memos', { id: newId('mm'), test_id: test.id, hypothesis_id: hypothesis.id, kind: 'desk', memo_json: JSON.stringify(memo), cost_usd: 0, created_at: memo.created_at });
  if (!wrote) return { memo: (await getMemo(test.id, hypothesis.id)) ?? memo, written: false };
  ctx.log(`memo: ${memo.recommendation}; ${memo.ledger.answered} answered, ${memo.ledger.partly} partly, ${memo.ledger.open} open`);
  return { memo, written: true };
}

const CALL: Record<Recommendation, string> = { go: 'Go', reshape: 'Reshape', kill: 'Kill' };
export const recommendationName = (r: Recommendation): string => CALL[r];

/** One sentence for a stage summary. */
export const memoSentence = (m: Memo): string =>
  `Memo: ${CALL[m.recommendation]}. ${m.headline} (${m.ledger.answered} of ${QUESTIONS.length} questions answered, ${m.ledger.partly} partly, ${m.ledger.open} open.)`;

/**
 * Write the memo for a test outside a stage: for one scored before memos existed, or when a person
 * asks for it. Charged to the test like any model call. Returns null when there is nothing to
 * write it from: no hypothesis, or no desk score yet.
 */
export async function memoNow(testId: string, deps: MemoDeps): Promise<{ memo: Memo; written: boolean } | null> {
  const test = await one<Test>('SELECT * FROM tests WHERE id = ?', testId);
  const hypothesis = test ? await getActiveHypothesis(test.id) : null;
  if (!test || !hypothesis || test.desk_score == null) return null;
  const ctx = {
    test,
    hypothesis,
    log: (line: string) => log.info('memo', { test: test.id, line }),
    async addCost(usd: number) {
      if (usd > 0) await run('UPDATE tests SET spent_usd = spent_usd + ? WHERE id = ?', usd, test.id);
    },
    async remainingBudgetUsd() {
      const t = await one<Test>('SELECT * FROM tests WHERE id = ?', test.id);
      return t ? Math.max(0, t.budget_usd - t.spent_usd) : 0;
    },
  };
  return writeMemo(ctx, hypothesis, deps);
}
