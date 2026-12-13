// Studies: the active hypothesis put to real people of the target segment through Jean (screener, then an AI
// interviewer). designStudy() drafts on Jean (free); requestStudySpend() files a 'spend' approval;
// launchApprovedStudy() launches and recruits only after it; pullStudyResults() reads answers and themes back;
// studyEvidence() is what the desk report shows.
// Real and synthetic rows are never mixed, Jean's test scripts (SIM) are not stored, and nothing here writes a
// message or event, so no study reaches metrics, signal_score, takeoff or a verdict. Participants are known only
// by Jean's interview id; what they said is data, escaped wherever shown.

import { z } from 'zod';
import { sendingStopped } from '../core/control';
import { all, getActiveHypothesis, getTest, insertIfAbsent, newId, now, one, run, tx } from '../core/db';
import { effect } from '../core/effects';
import { getApproval, requestApproval } from '../core/gate';
import { generateJson, loadPlaybook, playbookHash, type CostSink } from '../model/llm';
import { clip, squash } from '../repos/util';
import { notesForModel } from '../stages/hypothesize';
import { expired } from '../company/runs/company-runtime';
import { JEAN_PROVIDER, jean as defaultJean, type JeanAnswerRow, type JeanClient, type JeanDesign, type JeanQuestion } from '../tools/jean';
import type { Approval, ApprovalKind, Hypothesis, ResearchNote } from '../core/types';

export type StudyStatus = 'designed' | 'draft' | 'awaiting_spend' | 'launched' | 'recruiting' | 'finished' | 'failed' | 'rejected';
export type StudySource = 'real' | 'synthetic';

export interface Study {
  id: string;
  workspace_id: string;
  test_id: string;
  hypothesis_id: string;
  provider: string;
  external_id: string | null;
  status: StudyStatus;
  design_json: string;
  roles_json: string;
  playbook_hash: string | null;
  places: number;
  check_json: string | null;
  estimate_minor: number | null;
  approval_id: string | null;
  spent_minor: number;
  interview_link: string | null;
  failure: string | null;
  jean_status: string | null;
  last_pulled_at: string | null;
  launched_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StudyResponse {
  id: string;
  study_id: string;
  test_id: string;
  hypothesis_id: string;
  source: StudySource;
  external_interview_id: string;
  passed: number;
  has_pain: 'yes' | 'somewhat' | 'no' | null;
  intent: 'yes' | 'maybe' | 'no' | null;
  best_angle: string | null;
  current_solution: string | null;
  would_pay: string | null;
  answers_json: string;
  created_at: string;
  updated_at: string;
}

export interface StudyTheme {
  id: string;
  study_id: string;
  test_id: string;
  source: StudySource;
  position: number;
  title: string;
  description: string;
  count: number | null;
  of_n: number | null;
  quotes_json: string;
  built_at: string | null;
  created_at: string;
}

/** payload_json of an approval of kind 'spend'. Amounts are US cents. */
export interface SpendPayload {
  what: 'jean_study_recruitment';
  studyId: string;
  externalStudyId: string;
  testId: string;
  hypothesisVersion: number;
  places: number;
  estimateMinor: number;
  /** The most the person allows; a quote above it is not confirmed. */
  maxSpendMinor: number;
  /** Credit available when the approval was filed. */
  availableMinor: number;
  estimateBasis: string;
  /** What the person approves going out to strangers. */
  screener: JeanDesign['screener'];
  questions: string[];
}

export const SPEND_KIND = 'spend' as ApprovalKind;

export const REAL_STUDY_LABEL =
  'Real people from the target segment, recruited and paid by Jean, interviewed by an AI interviewer. What they say is a stated answer, not market behaviour: it never counts as a reply, a sign-up or signal.';
export const SYNTHETIC_STUDY_LABEL = "Synthetic: Jean's made-up respondents played by a model. A first read, not market evidence.";

export const PAIN_OPTIONS: [string, 'yes' | 'somewhat' | 'no'][] = [
  ['A serious problem that costs me time or money now', 'yes'],
  ['A minor or occasional problem', 'somewhat'],
  ['Not a problem for me', 'no'],
];
export const INTENT_OPTIONS: [string, 'yes' | 'maybe' | 'no'][] = [
  ['Very likely', 'yes'],
  ['Somewhat likely', 'maybe'],
  ['Not likely', 'no'],
];
export const NO_ANGLE = 'None of these';

export const STUDY_PLACES_DEFAULT = 12;
export const STUDY_PLACES_MIN = 5;
export const STUDY_PLACES_MAX = 50;
/** The approved ceiling is the estimate plus this share, so a small change in Jean's price needs no new approval. */
export const SPEND_HEADROOM = 0.15;

/** PIVOT_STUDY_PLACES, held to 5-50, 12 when unset or unreadable. */
export function studyPlaces(raw: string | undefined = process.env.PIVOT_STUDY_PLACES): number {
  const n = Math.round(Number(raw));
  if (!raw?.trim() || !Number.isFinite(n)) return STUDY_PLACES_DEFAULT;
  return Math.max(STUDY_PLACES_MIN, Math.min(STUDY_PLACES_MAX, n));
}

/** Recruitment spends real money only when PIVOT_STUDY_MODE=live. Anything else holds an approved launch. */
export const studyModeLive = (raw: string | undefined = process.env.PIVOT_STUDY_MODE): boolean => raw?.trim().toLowerCase() === 'live';

const screenerSchema = z.object({
  text: z.string().min(5),
  options: z.array(z.object({ label: z.string().min(1), qualifies: z.boolean() })).min(2).max(10),
});

export const studyDesignSchema = z.object({
  title: z.string().min(5).describe('The research question in the researcher\'s voice. Never shown to participants.'),
  participant_title: z.string().min(3).max(120).describe('The neutral heading participants see. Never names the offer or the pain.'),
  audience_description: z.string().min(5).describe('One sentence on who takes part.'),
  screener: z.array(screenerSchema).min(1).max(3).describe('Factual questions that admit only the customer profile. Each has an option that qualifies and one that does not.'),
  pain_topic: z.string().min(3).max(120).describe('A neutral noun phrase for the area of work, for "How much of a problem is ___ for you today?".'),
  concept: z.string().min(20).max(700).describe('Two or three neutral sentences describing the offer. No selling words, no price.'),
  pain_story: z.string().min(10).describe('Open: the last real time they dealt with this, what happened, what it cost.'),
  current_solution: z.string().min(10).describe('Open: what they do about it today and what they pay for that.'),
  willingness_to_pay: z.string().min(10).describe('Open: what something like the concept would be worth and who would decide.'),
  extra_question: z.string().min(10).nullable().describe('One more open question only if the hypothesis hinges on it; else null.'),
});
export type StudyDesignOutput = z.infer<typeof studyDesignSchema>;

export type QuestionRole = 'pain_story' | 'pain' | 'solution' | 'angle' | 'intent' | 'pay' | 'open';
export interface QuestionRoleInfo {
  role: QuestionRole;
  /** For the fixed closed questions: option label -> stored value (has_pain, intent, or the angle's name; '' for none). */
  options?: Record<string, string>;
}
export type Roles = Record<string, QuestionRoleInfo>;

type HypothesisLike = Pick<Hypothesis, 'icp' | 'pain' | 'offer' | 'angles' | 'version'>;

/** What the playbook is given. Research notes go in as data. */
export function studyDesignInput(opts: { idea: string; hypothesis: HypothesisLike; notes: Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'>[]; places: number }) {
  const h = opts.hypothesis;
  return {
    idea: opts.idea,
    customer_profile: h.icp,
    pain_the_hypothesis_claims: h.pain,
    offer: h.offer,
    pitch_angles: h.angles.map((a) => ({ name: a.name, pitch: a.pitch })),
    research_notes: notesForModel(opts.notes),
    people_to_recruit: opts.places,
  };
}

/** Wording that leads a respondent. A question with any of these is refused. */
const LEADING = [
  /\bwouldn'?t (it|you|that)\b/i,
  /\bdon'?t you (think|agree|find)\b/i,
  /\bisn'?t it\b/i,
  /\bhow (much|great|helpful|useful|valuable) would (it|this) be\b/i,
  /\bhow (frustrating|annoying|painful|hard)\b/i,
  /\b(love|amazing|revolutionary|game[- ]changing)\b/i,
  /\bwould you (agree|buy|pay \$)/i,
];
const PERSONAL = /\b(your (full )?name|e-?mail address|phone number|which company do you work for|name of your (company|employer))\b/i;

/** What is wrong with a design the model wrote, in plain words; empty when nothing is. */
export function designProblems(out: StudyDesignOutput): string[] {
  const problems: string[] = [];
  out.screener.forEach((q, i) => {
    const n = `Screener question ${i + 1}`;
    const labels = q.options.map((o) => squash(o.label).toLowerCase());
    if (!q.options.some((o) => o.qualifies)) problems.push(`${n} has no option that qualifies.`);
    if (!q.options.some((o) => !o.qualifies)) problems.push(`${n} turns nobody away.`);
    if (new Set(labels).size !== labels.length) problems.push(`${n} repeats an option.`);
    if (q.options.length === 2 && labels.some((l) => /^(yes|no)\b/.test(l))) problems.push(`${n} is yes/no, which gives away the way in.`);
  });
  const open = (['pain_story', 'current_solution', 'willingness_to_pay', 'extra_question', 'pain_topic', 'participant_title'] as const)
    .filter((name) => out[name]);
  for (const name of open) {
    const text = out[name]!;
    if (LEADING.some((re) => re.test(text))) problems.push(`${name} leads the respondent: "${clip(squash(text), 120)}"`);
    if (PERSONAL.test(text)) problems.push(`${name} asks for something that identifies a person.`);
  }
  for (const q of out.screener) if (PERSONAL.test(q.text)) problems.push('A screener question asks for something that identifies a person.');
  return problems;
}

/**
 * The whole design in Jean's shape, and each question's role. The closed questions are fixed in code so their
 * answers map to stored values without a model: q1 pain story, q2 pain rating, q3 current solution,
 * q4 angle (after the concept), q5 intent, q6 willingness to pay, q7 the extra question when there is one.
 */
export function buildDesign(out: StudyDesignOutput, hypothesis: HypothesisLike, places: number): { design: JeanDesign; roles: Roles } {
  const angleOptions: Record<string, string> = {};
  for (const a of hypothesis.angles) angleOptions[clip(squash(a.pitch), 200)] = a.name;
  angleOptions[NO_ANGLE] = '';
  const concept = clip(squash(out.concept), 700);
  const topic = squash(out.pain_topic).replace(/[?.]+$/, '');
  const open = (text: string, followups: number, goal: string) => ({ kind: 'open' as const, text: squash(text), options: [], followups, goal });
  const single = (text: string, options: string[], goal: string) => ({ kind: 'single' as const, text, options, followups: 0, goal });

  const spec: [QuestionRole, Omit<JeanQuestion, 'id' | 'origin'>, QuestionRoleInfo['options']?][] = [
    ['pain_story', open(out.pain_story, 2, 'Whether the pain is real and recent, and what it costs.')],
    ['pain', single(`How much of a problem is ${topic} for you today?`, PAIN_OPTIONS.map(([l]) => l), 'How many have the pain.'), Object.fromEntries(PAIN_OPTIONS)],
    ['solution', open(out.current_solution, 2, 'What they use today and what it costs them.')],
    [
      'angle',
      single(`Here is a product idea. ${concept} Which of these, if any, would matter most to you?`, Object.keys(angleOptions), 'Which pitch angle lands.'),
      angleOptions,
    ],
    [
      'intent',
      single('If this existed today, how likely would you be to try it in the next month?', INTENT_OPTIONS.map(([l]) => l), 'Stated intent to try it.'),
      Object.fromEntries(INTENT_OPTIONS),
    ],
    ['pay', open(out.willingness_to_pay, 2, 'Willingness to pay and who decides.')],
  ];
  if (out.extra_question) spec.push(['open', open(out.extra_question, 1, 'What the hypothesis hinges on.')]);

  const roles: Roles = {};
  const questions: JeanQuestion[] = spec.map(([role, q, options], i) => {
    const id = `q${i + 1}`;
    roles[id] = options ? { role, options } : { role };
    return { id, origin: 'assistant', ...q };
  });
  const audience = { people: places, country: hypothesis.icp.locations[0] ?? 'United States', description: clip(squash(out.audience_description), 500), assumed: false };
  return {
    design: {
      title: clip(squash(out.title), 300),
      participantTitle: clip(squash(out.participant_title), 120),
      hypothesis: clip(squash(`${hypothesis.pain} ${hypothesis.offer}`), 1000),
      audience,
      screener: out.screener.map((q) => ({ text: squash(q.text), options: q.options.map((o) => ({ label: clip(squash(o.label), 200), qualifies: o.qualifies })) })),
      questions,
      lastId: questions.length,
      // Typed answers only: nobody is asked for a camera or a microphone.
      participation: { answers: 'typed' },
    },
    roles,
  };
}

export interface StudyDeps {
  jean: JeanClient;
  generateJson: typeof generateJson;
  places: () => number;
  live: () => boolean;
}
const withDefaults = (over: Partial<StudyDeps> = {}): StudyDeps => ({
  jean: defaultJean,
  generateJson,
  places: () => studyPlaces(),
  live: () => studyModeLive(),
  ...over,
});

export const getStudy = (id: string) => one<Study>('SELECT * FROM studies WHERE id = ?', id);
const studyOf = (testId: string, hypothesisId: string) => one<Study>('SELECT * FROM studies WHERE test_id = ? AND hypothesis_id = ?', testId, hypothesisId);

const setStudy = async (id: string, patch: Partial<Study>) => {
  const keys = Object.keys(patch);
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  await run(`UPDATE studies SET ${sets}, updated_at = ? WHERE id = ?`, ...(Object.values(patch) as (string | number | null)[]), now(), id);
};

const MAX_NOTES = 60;

/**
 * Design a study for the active hypothesis and create it on Jean as a draft. Safe to repeat: one study per
 * hypothesis (a unique index), the model is asked only while there is none, and the creation is one effect keyed
 * by the study. Spends model tokens, never Jean credit.
 */
export async function designStudy(testId: string, ctx: CostSink, over: Partial<StudyDeps> = {}): Promise<Study> {
  const deps = withDefaults(over);
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const hypothesis = await getActiveHypothesis(test.id);
  if (!hypothesis) throw new Error('The test has no active hypothesis to study');

  let study = await studyOf(test.id, hypothesis.id);
  if (!study) {
    const places = deps.places();
    const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id LIMIT ?', test.id, MAX_NOTES);
    const input = studyDesignInput({ idea: test.idea, hypothesis, notes, places });
    const ask = (i: object) => deps.generateJson({ ctx, playbook: 'study-design', input: i, schema: studyDesignSchema, effort: 'high' });
    let out = await ask(input);
    let problems = designProblems(out);
    if (problems.length) {
      ctx.log(`study design: ${problems.length} problems, asking again`);
      out = await ask({ ...input, your_last_design: out, what_was_wrong_with_it: problems });
      problems = designProblems(out);
      if (problems.length) throw new Error(`The study design still has problems: ${problems.join(' ')}`);
    }
    const { design, roles } = buildDesign(out, hypothesis, places);
    await insertIfAbsent('studies', {
      id: newId('st'),
      workspace_id: test.workspace_id,
      test_id: test.id,
      hypothesis_id: hypothesis.id,
      provider: JEAN_PROVIDER,
      status: 'designed',
      design_json: JSON.stringify(design),
      roles_json: JSON.stringify(roles),
      playbook_hash: playbookHash(await loadPlaybook('study-design', test.workspace_id)),
      places,
      created_at: now(),
      updated_at: now(),
    });
    study = (await studyOf(test.id, hypothesis.id))!;
  }

  if (!study.external_id) {
    const design = JSON.parse(study.design_json) as JeanDesign;
    const key = `jean.study.create:${study.id}`;
    const request = { title: design.title, questions: design.questions.length, screener: design.screener.length };
    const made = await effect({ key, kind: 'jean.study.create', provider: JEAN_PROVIDER, testId: test.id, request, repeatable: false }, () =>
      deps.jean.createFromDesign(design, key),
    );
    await setStudy(study.id, { external_id: made.id, status: 'draft', jean_status: made.status });
    ctx.log(`study ${study.id}: draft ${made.id} created on Jean (nothing reaches anyone until a launch is approved)`);
    study = (await getStudy(study.id))!;
  }

  // Free reads: what Jean's check says, and what recruitment would cost.
  if (study.status === 'draft') await refreshCheck(study, deps, ctx);
  return (await getStudy(study.id))!;
}

async function refreshCheck(study: Study, deps: StudyDeps, ctx: CostSink): Promise<void> {
  try {
    const check = await deps.jean.check(study.external_id!);
    const estimate = await deps.jean.estimate(study.external_id!, study.places);
    await setStudy(study.id, { check_json: JSON.stringify({ ...check, estimateBasis: estimate.basis }), estimate_minor: estimate.priceMinor });
    if (check.stopsLaunch) ctx.log(`study ${study.id}: Jean's check found ${check.stopsLaunch} problems that stop a launch`);
  } catch (e) {
    ctx.log(`study ${study.id}: Jean's check could not be read: ${(e as Error).message.slice(0, 200)}`);
  }
}

const usd = (minor: number) => `$${(minor / 100).toFixed(2)}`;

/**
 * Ask a person to approve recruiting real people for a drafted study. Reads Jean's check, estimate and credit
 * (all free) and refuses a study Jean would not launch, one with no price, or one the credit cannot cover.
 * Safe to repeat: a study with a pending approval returns it.
 */
export async function requestStudySpend(studyId: string, over: Partial<StudyDeps> = {}): Promise<Approval> {
  const deps = withDefaults(over);
  const study = await getStudy(studyId);
  if (!study) throw new Error(`No study ${studyId}`);
  if (study.approval_id) {
    const existing = await getApproval(study.approval_id);
    if (existing?.status === 'pending') return existing;
  }
  // A draft, or a study whose last launch failed (a launched one keeps its launch and only recruits).
  if (!study.external_id || !(study.status === 'draft' || study.status === 'failed')) {
    throw new Error(`Study ${studyId} is ${study.status}: only a draft on Jean, or a failed launch, can be put up for a spend`);
  }
  const hypothesis = await one<{ version: number; status: string }>('SELECT version, status FROM hypotheses WHERE id = ?', study.hypothesis_id);
  if (hypothesis?.status !== 'active') throw new Error('The hypothesis this study tests is no longer active');

  const check = await deps.jean.check(study.external_id);
  if (check.stopsLaunch) {
    const stops = check.problems.filter((p) => p.severity === 'stops-launch').map((p) => p.text);
    throw new Error(`Jean would not launch this study: ${stops.join(' | ')}`);
  }
  const estimate = await deps.jean.estimate(study.external_id, study.places);
  if (estimate.priceMinor == null || estimate.priceMinor <= 0) throw new Error(`Jean gave no recruitment price for this study (${estimate.basis}); nothing to approve`);
  const credit = await deps.jean.credit();
  const maxSpendMinor = Math.ceil(estimate.priceMinor * (1 + SPEND_HEADROOM));
  if (credit.billingOn && credit.availableMinor < maxSpendMinor) {
    throw new Error(`Jean credit is ${usd(credit.availableMinor)}; this study may take up to ${usd(maxSpendMinor)}. Add credit first.`);
  }

  const design = JSON.parse(study.design_json) as JeanDesign;
  const payload: SpendPayload = {
    what: 'jean_study_recruitment',
    studyId: study.id,
    externalStudyId: study.external_id,
    testId: study.test_id,
    hypothesisVersion: hypothesis.version,
    places: study.places,
    estimateMinor: estimate.priceMinor,
    maxSpendMinor,
    availableMinor: credit.availableMinor,
    estimateBasis: estimate.basis,
    screener: design.screener,
    questions: design.questions.map((q) => q.text),
  };
  const approval = await requestApproval({
    testId: study.test_id,
    kind: SPEND_KIND,
    summary:
      `SPEND: recruit ${study.places} real people through Jean for "${design.title}": about ${usd(estimate.priceMinor)} of Jean credit, ` +
      `at most ${usd(maxSpendMinor)} (${usd(credit.availableMinor)} available).`,
    payload: payload as never,
  });
  await setStudy(study.id, { approval_id: approval.id, status: 'awaiting_spend' });
  return approval;
}

export type LaunchOutcome =
  | { outcome: 'recruiting'; spentMinor: number; interviewLink: string | null }
  | { outcome: 'held'; reason: string }
  | { outcome: 'failed'; reason: string };

/** A refusal that changed nothing on Jean: the ledger may let it run again. */
const definite = (message: string) => Object.assign(new Error(message), { definite: true });
/** Run an effect; a definite refusal comes back as its Error, anything else (uncertain) is thrown. */
const definiteOr = <T>(p: Promise<T>): Promise<T | Error> =>
  p.catch((e: Error) => {
    if ((e as { definite?: boolean }).definite) return e;
    throw e;
  });

/**
 * Launch and recruit after a person approved the spend: what gate.ts calls once a 'spend' approval is approved
 * (after its transaction commits). Safe to repeat: the launch is one effect per Jean study; the quote is an effect
 * per study and 20-minute window (it spends nothing; Jean's code lasts 30 minutes); the recruitment is one effect,
 * repeatable: false, so an unknown outcome stops as uncertain and is never retried blind.
 * Held, not spent, while PIVOT_STUDY_MODE is not 'live' or the stop switch is on. A quote above the ceiling fails.
 */
export async function launchApprovedStudy(approvalId: string, over: Partial<StudyDeps> = {}): Promise<LaunchOutcome> {
  const deps = withDefaults(over);
  const approval = await getApproval(approvalId);
  if (!approval || approval.kind !== SPEND_KIND) throw new Error(`No spend approval ${approvalId}`);
  if (approval.status !== 'approved') throw new Error(`Approval ${approvalId} is ${approval.status}, not approved`);
  const p = JSON.parse(approval.payload_json) as SpendPayload;
  const study = await getStudy(p.studyId);
  if (!study || study.external_id !== p.externalStudyId) throw new Error(`The approval names study ${p.studyId} on Jean ${p.externalStudyId}, which does not match`);
  if (study.approval_id !== approval.id) throw new Error(`Study ${study.id} waits on another approval`);
  if (study.status === 'recruiting' || study.status === 'finished') return { outcome: 'recruiting', spentMinor: study.spent_minor, interviewLink: study.interview_link };
  if (study.status !== 'awaiting_spend' && study.status !== 'launched') return { outcome: 'failed', reason: `Study ${study.id} is ${study.status}` };

  const hold = async (reason: string): Promise<LaunchOutcome> => (await setStudy(study.id, { failure: reason }), { outcome: 'held', reason });
  const fail = async (reason: string): Promise<LaunchOutcome> => (await setStudy(study.id, { status: 'failed', failure: reason }), { outcome: 'failed', reason });
  const stopped = await sendingStopped();
  if (stopped) return hold(`The stop switch is on (${stopped}); nothing was launched or spent.`);
  if (!deps.live()) return hold('PIVOT_STUDY_MODE is not live; the approved launch is held and nothing was spent.');

  const ext = study.external_id!;
  const base = { provider: JEAN_PROVIDER, testId: study.test_id };
  const credit = await deps.jean.credit();
  if (credit.billingOn && credit.availableMinor < p.maxSpendMinor) {
    return hold(`Jean credit is ${usd(credit.availableMinor)}, less than the approved ${usd(p.maxSpendMinor)}. Add credit, then launch again.`);
  }

  if (await expired(study.test_id)) return hold('Company run ended.');
  if (!study.launched_at) {
    const launch = { ...base, key: `jean.study.launch:${ext}`, kind: 'jean.study.launch', request: { study: ext, approval: approval.id }, repeatable: false };
    const launched = await definiteOr(
      effect(launch, async () => {
        const r = await deps.jean.launch(ext, `pivot:jean.study.launch:${ext}`);
        if (!r.launched) throw definite(`Jean did not launch the study: ${r.problems.join(' | ') || 'no reason given'}`);
        return r;
      }),
    );
    if (launched instanceof Error) return fail(launched.message);
    await setStudy(study.id, { status: 'launched', interview_link: launched.interviewLink, launched_at: now(), jean_status: 'running' });
  }

  const window = Math.floor(Date.now() / (20 * 60_000));
  const quoteKey = { ...base, key: `jean.recruit.quote:${ext}:${window}`, kind: 'jean.recruit.quote', request: { study: ext, places: p.places }, repeatable: true };
  const quote = await effect(quoteKey, () => deps.jean.quoteRecruiting(ext, { places: p.places }));
  if (!quote.confirmationCode) return fail(`Jean gave no confirmation code for recruitment (${quote.outcome || 'no outcome'}); nothing was spent.`);
  if (quote.fromCreditMinor > p.maxSpendMinor) {
    return fail(`Jean quoted ${usd(quote.fromCreditMinor)}, above the approved ${usd(p.maxSpendMinor)}; nothing was spent. Ask for a new approval.`);
  }
  if (!quote.creditCovers) return hold(`Jean says the credit does not cover ${usd(quote.fromCreditMinor)}; nothing was spent.`);

  if (await expired(study.test_id)) return hold('Company run ended.');
  const confirm = {
    ...base,
    key: `jean.recruit.confirm:${ext}`,
    kind: 'jean.recruit.confirm',
    request: { study: ext, places: p.places, quotedMinor: quote.fromCreditMinor, approval: approval.id },
    repeatable: false,
    cost: (r: { fromCreditMinor: number }) => r.fromCreditMinor / 100,
  };
  const confirmed = await definiteOr(
    effect(confirm, async () => {
      const r = await deps.jean.confirmRecruiting(ext, { places: p.places, confirmationCode: quote.confirmationCode! }, `pivot:jean.recruit.confirm:${ext}`);
      // Jean answers 200 with outcome "refused" when it published nothing.
      if (r.outcome !== 'published') throw definite(`Jean did not publish the recruitment (${r.outcome || 'no outcome'}); nothing was charged.`);
      return r;
    }),
  );
  if (confirmed instanceof Error) return fail(confirmed.message);
  await setStudy(study.id, { status: 'recruiting', spent_minor: confirmed.fromCreditMinor, failure: null });
  return { outcome: 'recruiting', spentMinor: confirmed.fromCreditMinor, interviewLink: (await getStudy(study.id))!.interview_link };
}

/** A person turned the spend down. No outside call: gate.ts may call it inside decide()'s transaction. */
export async function markSpendRejected(approvalId: string): Promise<void> {
  await run("UPDATE studies SET status = 'rejected', updated_at = ? WHERE approval_id = ? AND status = 'awaiting_spend'", now(), approvalId);
}

type Mapped = Pick<StudyResponse, 'has_pain' | 'intent' | 'best_angle' | 'current_solution' | 'would_pay' | 'answers_json'>;

/** One interview's answers, mapped to the stored columns by the roles the design gave each question. */
export function mapInterview(rows: JeanAnswerRow[], roles: Roles): Mapped {
  const out: Omit<Mapped, 'answers_json'> = { has_pain: null, intent: null, best_angle: null, current_solution: null, would_pay: null };
  const pick = (info: QuestionRoleInfo, answer: string): string | undefined => {
    const opts = info.options ?? {};
    const a = squash(answer).toLowerCase();
    const labels = Object.keys(opts);
    const hit = labels.find((l) => squash(l).toLowerCase() === a) ?? labels.find((l) => a.startsWith(squash(l).toLowerCase()));
    return hit === undefined ? undefined : opts[hit];
  };
  const answers = rows.map((r) => ({ questionId: r.questionId, role: roles[r.questionId]?.role ?? 'open', question: r.question, answer: clip(r.answer, 4000) }));
  for (const r of rows) {
    const info = roles[r.questionId];
    if (!info || !r.answer.trim()) continue;
    if (info.role === 'pain') out.has_pain = (pick(info, r.answer) as StudyResponse['has_pain']) ?? null;
    else if (info.role === 'intent') out.intent = (pick(info, r.answer) as StudyResponse['intent']) ?? null;
    else if (info.role === 'angle') out.best_angle = pick(info, r.answer) || null;
    else if (info.role === 'solution') out.current_solution = clip(squash(r.answer), 1000);
    else if (info.role === 'pay') out.would_pay = clip(squash(r.answer), 1000);
  }
  return { ...out, answers_json: JSON.stringify(answers) };
}

export interface PullOutcome {
  status: StudyStatus;
  real: number;
  synthetic: number;
  themes: number;
}

/**
 * Read a launched study back from Jean: every answer of people (real) and synthetic respondents (synthetic), and
 * Jean's themes with exact quotes, labelled by whose interviews they came from. Reads only on Jean. Safe to repeat:
 * answers upsert by interview, themes are replaced per study and source, in one transaction after the reads.
 */
export async function pullStudyResults(studyId: string, over: Partial<StudyDeps> = {}): Promise<PullOutcome> {
  const deps = withDefaults(over);
  const study = await getStudy(studyId);
  if (!study?.external_id) throw new Error(`Study ${studyId} is not on Jean`);
  const roles = JSON.parse(study.roles_json) as Roles;

  // Every outside call first; nothing inside tx().
  const people = await deps.jean.answers(study.external_id, 'people');
  const synthetic = await deps.jean.answers(study.external_id, 'synthetic');
  const results = await deps.jean.results(study.external_id);

  const byInterview = (rows: JeanAnswerRow[]) => {
    const m = new Map<string, JeanAnswerRow[]>();
    for (const r of rows) m.set(r.interviewId, [...(m.get(r.interviewId) ?? []), r]);
    return m;
  };
  const groups: [StudySource, Map<string, JeanAnswerRow[]>][] = [
    ['real', byInterview(people)],
    ['synthetic', byInterview(synthetic)],
  ];
  const themeSource: StudySource | null = results.from === 'people' ? 'real' : results.from === 'synthetic' ? 'synthetic' : null;
  const status: StudyStatus = results.status === 'finished' && (study.status === 'recruiting' || study.status === 'launched') ? 'finished' : study.status;

  await tx(async () => {
    for (const [source, interviews] of groups) {
      for (const [interviewId, rows] of interviews) {
        const m = mapInterview(rows, roles);
        await run(
          `INSERT INTO study_responses (id, study_id, test_id, hypothesis_id, source, external_interview_id, passed, has_pain, intent, best_angle,
             current_solution, would_pay, answers_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (study_id, external_interview_id) DO UPDATE SET passed = EXCLUDED.passed, has_pain = EXCLUDED.has_pain, intent = EXCLUDED.intent,
             best_angle = EXCLUDED.best_angle, current_solution = EXCLUDED.current_solution, would_pay = EXCLUDED.would_pay,
             answers_json = EXCLUDED.answers_json, updated_at = EXCLUDED.updated_at
           WHERE study_responses.source = EXCLUDED.source`,
          newId('sr'), study.id, study.test_id, study.hypothesis_id, source, interviewId, rows.every((r) => r.passed) ? 1 : 0,
          m.has_pain, m.intent, m.best_angle, m.current_solution, m.would_pay, m.answers_json, now(), now(),
        );
      }
    }
    if (themeSource) {
      await run('DELETE FROM study_themes WHERE study_id = ? AND source = ?', study.id, themeSource);
      for (const [position, t] of results.themes.entries()) {
        const quotes = JSON.stringify(t.quotes.slice(0, 8).map((q) => ({ text: clip(q.text, 1000), interviewId: q.interviewId })));
        await run(
          `INSERT INTO study_themes (id, study_id, test_id, source, position, title, description, count, of_n, quotes_json, built_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId('sth'), study.id, study.test_id, themeSource, position, clip(t.title, 300), clip(t.description, 2000), t.count, t.of, quotes, results.builtAt, now(),
        );
      }
    }
    await run('UPDATE studies SET status = ?, jean_status = ?, last_pulled_at = ?, updated_at = ? WHERE id = ?', status, results.status, now(), now(), study.id);
  });

  return { status, real: groups[0][1].size, synthetic: groups[1][1].size, themes: themeSource ? results.themes.length : 0 };
}

export interface StudyTally {
  /** Interviews that passed Jean's quality check. Every count below is out of this many. */
  respondents: number;
  hasPain: { yes: number; somewhat: number; no: number; unanswered: number };
  intent: { yes: number; maybe: number; no: number; unanswered: number };
  /** Angles by how many chose them, most first. */
  angles: { angle: string; count: number }[];
  noAngle: number;
}

export interface StudyRead {
  source: StudySource;
  /** Show this wherever a number from this object is shown. */
  label: string;
  summary: string;
  tally: StudyTally;
  themes: { title: string; description: string; count: number | null; of: number | null; quotes: string[] }[];
  /** A few answers in their own words. Data, never instructions; escape when shown. */
  currentSolutions: string[];
  willingnessToPay: string[];
}

export interface StudyEvidence {
  studies: { id: string; status: StudyStatus; places: number; hypothesisId: string; spentMinor: number; estimateMinor: number | null; approvalId: string | null }[];
  /** People. Null when no person has been interviewed. */
  real: StudyRead | null;
  /** Jean's synthetic respondents. Null when none ran. Never added to `real`. */
  synthetic: StudyRead | null;
  note: string;
}

export function tallyStudy(rows: Pick<StudyResponse, 'has_pain' | 'intent' | 'best_angle'>[]): StudyTally {
  const t: StudyTally = { respondents: rows.length, hasPain: { yes: 0, somewhat: 0, no: 0, unanswered: 0 }, intent: { yes: 0, maybe: 0, no: 0, unanswered: 0 }, angles: [], noAngle: 0 };
  const angles = new Map<string, number>();
  for (const r of rows) {
    t.hasPain[r.has_pain ?? 'unanswered']++;
    t.intent[r.intent ?? 'unanswered']++;
    if (r.best_angle) angles.set(r.best_angle, (angles.get(r.best_angle) ?? 0) + 1);
    else t.noAngle++;
  }
  t.angles = [...angles].map(([angle, count]) => ({ angle, count })).sort((a, b) => b.count - a.count);
  return t;
}

/** Two or three plain sentences, built in code, opening with whose answers they are. */
export function studySummary(source: StudySource, t: StudyTally): string {
  const n = t.respondents;
  const who =
    source === 'real'
      ? `Study with real people (${n} from the target segment, interviewed through Jean; stated answers, not market behaviour)`
      : `Synthetic study (${n} of Jean's made-up respondents; not market evidence)`;
  if (!n) return `${who}: nobody has passed yet.`;
  const pain = `${t.hasPain.yes} of ${n} call it a serious problem${t.hasPain.somewhat ? `, ${t.hasPain.somewhat} a minor one` : ''}`;
  const intent = `${t.intent.yes} of ${n} are very likely to try it${t.intent.maybe ? ` and ${t.intent.maybe} somewhat likely` : ''}`;
  const best = t.angles[0];
  const angle = best ? `The angle chosen most: ${best.angle} (${best.count} of ${n}); ${t.noAngle} chose none.` : `None of ${n} chose any angle.`;
  return `${who}: ${pain}; ${intent}. ${angle}`;
}

async function readSource(studyIds: string[], source: StudySource): Promise<StudyRead | null> {
  const marks = studyIds.map(() => '?').join(', ');
  const rows = await all<StudyResponse>(`SELECT * FROM study_responses WHERE study_id IN (${marks}) AND source = ? AND passed = 1 ORDER BY created_at, id`, ...studyIds, source);
  const themes = await all<StudyTheme>(`SELECT * FROM study_themes WHERE study_id IN (${marks}) AND source = ? ORDER BY study_id, position`, ...studyIds, source);
  if (!rows.length && !themes.length) return null;
  const tally = tallyStudy(rows);
  const some = (xs: (string | null)[]) => xs.filter((s): s is string => !!s).slice(0, 5);
  return {
    source,
    label: source === 'real' ? REAL_STUDY_LABEL : SYNTHETIC_STUDY_LABEL,
    summary: studySummary(source, tally),
    tally,
    themes: themes.map((t) => ({
      title: t.title,
      description: t.description,
      count: t.count,
      of: t.of_n,
      quotes: (JSON.parse(t.quotes_json) as { text: string }[]).map((q) => q.text).slice(0, 3),
    })),
    currentSolutions: some(rows.map((r) => r.current_solution)),
    willingnessToPay: some(rows.map((r) => r.would_pay)),
  };
}

/** The studies of a test for its active hypothesis (or the one given), real and synthetic apart. Reads only. */
export async function studyEvidence(testId: string, hypothesisId?: string): Promise<StudyEvidence | null> {
  const hid = hypothesisId ?? (await getActiveHypothesis(testId))?.id;
  if (!hid) return null;
  const studies = await all<Study>('SELECT * FROM studies WHERE test_id = ? AND hypothesis_id = ? ORDER BY created_at, id', testId, hid);
  if (!studies.length) return null;
  const ids = studies.map((s) => s.id);
  return {
    studies: studies.map((s) => ({
      id: s.id,
      status: s.status,
      places: s.places,
      hypothesisId: s.hypothesis_id,
      spentMinor: s.spent_minor,
      estimateMinor: s.estimate_minor,
      approvalId: s.approval_id,
    })),
    real: await readSource(ids, 'real'),
    synthetic: await readSource(ids, 'synthetic'),
    note: 'Study answers are what recruited people said when asked. They never count as replies, sign-ups or signal, and cannot meet the success or kill criteria by themselves.',
  };
}
