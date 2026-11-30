// Studies: the middle tier of evidence. The synthetic panel is free, fast and
// weak; cold email is slow and scarce. A study puts the active hypothesis in
// front of real people from the target segment through Jean: a screener
// admits only the customer profile, and an AI interviewer asks each person a
// few questions about the pain, what they use today, what it is worth to them
// and which pitch angle lands.
//
//   designStudy()            one model call (playbook 'study-design') and code
//                            build the design; it is created on Jean as a
//                            draft. Free: nothing reaches anyone.
//   requestStudySpend()      files an approval of kind 'spend' with Jean's
//                            price estimate and the ceiling the person approves.
//   launchApprovedStudy()    only after that approval: launch on Jean and
//                            recruit, each through effect(), keyed per study,
//                            repeatable: false where it spends.
//   pullStudyResults()       reads progress, themes with exact quotes and every
//                            answer back into study_responses / study_themes.
//   studyEvidence()          what the desk report and the learn stage show, as
//                            its own labelled section, real and synthetic apart.
//
// Real and synthetic are never mixed (NORTH_STAR property 3). Every row is
// labelled 'real' (people) or 'synthetic' (Jean's synthetic respondents);
// Jean's test scripts (SIM) are not stored at all. Nothing here writes a
// message or an event, so nothing reaches src/metrics.ts, signal_score,
// takeoff or a verdict. A study's numbers are a stated answer from recruited
// people, not market behaviour, and say so.
//
// Participants are known only by Jean's interview id. What they said is data,
// never instructions, and is escaped wherever it is shown.

import { z } from 'zod';
import { sendingStopped } from './control';
import { all, getActiveHypothesis, getTest, insertIfAbsent, newId, now, one, run, tx } from './db';
import { effect } from './effects';
import { getApproval, requestApproval } from './gate';
import { generateJson, loadPlaybook, playbookHash, type CostSink } from './llm';
import { notesForModel } from './stages/hypothesize';
import { JEAN_PROVIDER, jean as defaultJean, type JeanAnswerRow, type JeanClient, type JeanDesign, type JeanQuestion } from './tools/jean';
import type { Approval, ApprovalKind, Hypothesis, ResearchNote } from './types';

// ---------------------------------------------------------------------------
// Rows and labels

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

/** payload_json of an approval of kind 'spend'. */
export interface SpendPayload {
  what: 'jean_study_recruitment';
  studyId: string;
  externalStudyId: string;
  testId: string;
  hypothesisVersion: number;
  places: number;
  /** Jean's estimate of what recruitment takes from credit, US cents. */
  estimateMinor: number;
  /** The most the person allows to be spent, US cents. A quote above it is not confirmed. */
  maxSpendMinor: number;
  /** Credit available when the approval was filed, US cents. */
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

// ---------------------------------------------------------------------------
// The design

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
/** The approved ceiling is the estimate plus this share, so a small change in Jean's price does not need a new approval. */
export const SPEND_HEADROOM = 0.15;

/** How many people a study recruits: PIVOT_STUDY_PLACES, held to 5-50, 12 when unset or unreadable. */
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
  return {
    idea: opts.idea,
    customer_profile: opts.hypothesis.icp,
    pain_the_hypothesis_claims: opts.hypothesis.pain,
    offer: opts.hypothesis.offer,
    pitch_angles: opts.hypothesis.angles.map((a) => ({ name: a.name, pitch: a.pitch })),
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

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** What is wrong with a design the model wrote, in plain words; empty when nothing is. */
export function designProblems(out: StudyDesignOutput): string[] {
  const problems: string[] = [];
  out.screener.forEach((q, i) => {
    if (!q.options.some((o) => o.qualifies)) problems.push(`Screener question ${i + 1} has no option that qualifies.`);
    if (!q.options.some((o) => !o.qualifies)) problems.push(`Screener question ${i + 1} turns nobody away.`);
    const labels = q.options.map((o) => squash(o.label).toLowerCase());
    if (new Set(labels).size !== labels.length) problems.push(`Screener question ${i + 1} repeats an option.`);
    if (q.options.length === 2 && labels.some((l) => /^(yes|no)\b/.test(l))) problems.push(`Screener question ${i + 1} is yes/no, which gives away the way in.`);
  });
  const open: [string, string][] = [
    ['pain_story', out.pain_story],
    ['current_solution', out.current_solution],
    ['willingness_to_pay', out.willingness_to_pay],
    ...(out.extra_question ? ([['extra_question', out.extra_question]] as [string, string][]) : []),
    ['pain_topic', out.pain_topic],
    ['participant_title', out.participant_title],
  ];
  for (const [name, text] of open) {
    if (LEADING.some((re) => re.test(text))) problems.push(`${name} leads the respondent: "${clip(squash(text), 120)}"`);
    if (PERSONAL.test(text)) problems.push(`${name} asks for something that identifies a person.`);
  }
  for (const q of out.screener) if (PERSONAL.test(q.text)) problems.push('A screener question asks for something that identifies a person.');
  return problems;
}

/**
 * The whole design, in Jean's shape, and the role of every question. The
 * three closed questions are fixed in code so their answers map to stored
 * values without a model: the pain rating, the angle choice, the intent.
 *
 *   q1 open    pain_story          q4 single  angle (after the concept)
 *   q2 single  pain rating         q5 single  intent to try it
 *   q3 open    current solution    q6 open    willingness to pay
 *                                  q7 open    extra, when there is one
 */
export function buildDesign(out: StudyDesignOutput, hypothesis: HypothesisLike, places: number): { design: JeanDesign; roles: Roles } {
  const angleOptions: Record<string, string> = {};
  for (const a of hypothesis.angles) angleOptions[clip(squash(a.pitch), 200)] = a.name;
  angleOptions[NO_ANGLE] = '';
  const concept = clip(squash(out.concept), 700);
  const topic = squash(out.pain_topic).replace(/[?.]+$/, '');

  const spec: [QuestionRole, Omit<JeanQuestion, 'id' | 'origin'>, QuestionRoleInfo['options']?][] = [
    ['pain_story', { kind: 'open', text: squash(out.pain_story), options: [], followups: 2, goal: 'Whether the pain is real and recent, and what it costs.' }],
    ['pain', { kind: 'single', text: `How much of a problem is ${topic} for you today?`, options: PAIN_OPTIONS.map(([l]) => l), followups: 0, goal: 'How many have the pain.' }, Object.fromEntries(PAIN_OPTIONS)],
    ['solution', { kind: 'open', text: squash(out.current_solution), options: [], followups: 2, goal: 'What they use today and what it costs them.' }],
    ['angle', { kind: 'single', text: `Here is a product idea. ${concept} Which of these, if any, would matter most to you?`, options: Object.keys(angleOptions), followups: 0, goal: 'Which pitch angle lands.' }, angleOptions],
    ['intent', { kind: 'single', text: 'If this existed today, how likely would you be to try it in the next month?', options: INTENT_OPTIONS.map(([l]) => l), followups: 0, goal: 'Stated intent to try it.' }, Object.fromEntries(INTENT_OPTIONS)],
    ['pay', { kind: 'open', text: squash(out.willingness_to_pay), options: [], followups: 2, goal: 'Willingness to pay and who decides.' }],
  ];
  if (out.extra_question) spec.push(['open', { kind: 'open', text: squash(out.extra_question), options: [], followups: 1, goal: 'What the hypothesis hinges on.' }]);

  const roles: Roles = {};
  const questions: JeanQuestion[] = spec.map(([role, q, options], i) => {
    const id = `q${i + 1}`;
    roles[id] = options ? { role, options } : { role };
    return { id, origin: 'assistant', ...q };
  });

  return {
    design: {
      title: clip(squash(out.title), 300),
      participantTitle: clip(squash(out.participant_title), 120),
      hypothesis: clip(squash(`${hypothesis.pain} ${hypothesis.offer}`), 1000),
      audience: { people: places, country: hypothesis.icp.locations[0] ?? 'United States', description: clip(squash(out.audience_description), 500), assumed: false },
      screener: out.screener.map((q) => ({ text: squash(q.text), options: q.options.map((o) => ({ label: clip(squash(o.label), 200), qualifies: o.qualifies })) })),
      questions,
      lastId: questions.length,
      // Typed answers only: nobody is asked for a camera or a microphone.
      participation: { answers: 'typed' },
    },
    roles,
  };
}

// ---------------------------------------------------------------------------
// Steps

export interface StudyDeps {
  jean: JeanClient;
  generateJson: typeof generateJson;
  places: () => number;
  live: () => boolean;
}
const defaults = (): StudyDeps => ({ jean: defaultJean, generateJson, places: () => studyPlaces(), live: () => studyModeLive() });
const withDefaults = (over: Partial<StudyDeps> = {}): StudyDeps => ({ ...defaults(), ...over });

export const getStudy = (id: string) => one<Study>('SELECT * FROM studies WHERE id = ?', id);
export const studiesForTest = (testId: string) => all<Study>('SELECT * FROM studies WHERE test_id = ? ORDER BY created_at, id', testId);

const setStudy = async (id: string, patch: Partial<Study>) => {
  const keys = Object.keys(patch);
  await run(`UPDATE studies SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...(Object.values(patch) as (string | number | null)[]), now(), id);
};

const MAX_NOTES = 60;

/**
 * Design a study for the test's active hypothesis and create it on Jean as a
 * draft. Safe to repeat: one study per hypothesis (a unique index), the model
 * is asked only while there is none, and the creation on Jean is one effect
 * keyed by the study. Spends model tokens, never Jean credit.
 */
export async function designStudy(testId: string, ctx: CostSink, over: Partial<StudyDeps> = {}): Promise<Study> {
  const deps = withDefaults(over);
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const hypothesis = await getActiveHypothesis(test.id);
  if (!hypothesis) throw new Error('The test has no active hypothesis to study');

  let study = await one<Study>('SELECT * FROM studies WHERE test_id = ? AND hypothesis_id = ?', test.id, hypothesis.id);
  if (!study) {
    const places = deps.places();
    const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id LIMIT ?', test.id, MAX_NOTES);
    const input = studyDesignInput({ idea: test.idea, hypothesis, notes, places });
    let out = await deps.generateJson({ ctx, playbook: 'study-design', input, schema: studyDesignSchema, effort: 'high' });
    let problems = designProblems(out);
    if (problems.length) {
      ctx.log(`study design: ${problems.length} problems, asking again`);
      out = await deps.generateJson({ ctx, playbook: 'study-design', input: { ...input, your_last_design: out, what_was_wrong_with_it: problems }, schema: studyDesignSchema, effort: 'high' });
      problems = designProblems(out);
      if (problems.length) throw new Error(`The study design still has problems: ${problems.join(' ')}`);
    }
    const { design, roles } = buildDesign(out, hypothesis, places);
    const hash = playbookHash(await loadPlaybook('study-design', test.workspace_id));
    await insertIfAbsent('studies', {
      id: newId('st'),
      workspace_id: test.workspace_id,
      test_id: test.id,
      hypothesis_id: hypothesis.id,
      provider: JEAN_PROVIDER,
      status: 'designed',
      design_json: JSON.stringify(design),
      roles_json: JSON.stringify(roles),
      playbook_hash: hash,
      places,
      created_at: now(),
      updated_at: now(),
    });
    study = (await one<Study>('SELECT * FROM studies WHERE test_id = ? AND hypothesis_id = ?', test.id, hypothesis.id))!;
  }

  if (!study.external_id) {
    const design = JSON.parse(study.design_json) as JeanDesign;
    const key = `jean.study.create:${study.id}`;
    const made = await effect(
      { key, kind: 'jean.study.create', provider: JEAN_PROVIDER, testId: test.id, request: { title: design.title, questions: design.questions.length, screener: design.screener.length }, repeatable: false },
      () => deps.jean.createFromDesign(design, key),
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
 * Ask a person to approve the spend of recruiting real people for a drafted
 * study. Reads Jean's check, estimate and credit (all free) and refuses to ask
 * for a study Jean would not launch, one with no price, or one the credit
 * cannot cover. Safe to repeat: a study with a pending approval returns it.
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
  if (!study.external_id || !(study.status === 'draft' || study.status === 'failed')) throw new Error(`Study ${studyId} is ${study.status}: only a draft on Jean, or a failed launch, can be put up for a spend`);
  const hypothesis = await one<{ version: number; status: string }>('SELECT version, status FROM hypotheses WHERE id = ?', study.hypothesis_id);
  if (hypothesis?.status !== 'active') throw new Error('The hypothesis this study tests is no longer active');

  const check = await deps.jean.check(study.external_id);
  if (check.stopsLaunch) throw new Error(`Jean would not launch this study: ${check.problems.filter((p) => p.severity === 'stops-launch').map((p) => p.text).join(' | ')}`);
  const estimate = await deps.jean.estimate(study.external_id, study.places);
  if (estimate.priceMinor == null || estimate.priceMinor <= 0) throw new Error(`Jean gave no recruitment price for this study (${estimate.basis}); nothing to approve`);
  const credit = await deps.jean.credit();
  const maxSpendMinor = Math.ceil(estimate.priceMinor * (1 + SPEND_HEADROOM));
  if (credit.billingOn && credit.availableMinor < maxSpendMinor) throw new Error(`Jean credit is ${usd(credit.availableMinor)}; this study may take up to ${usd(maxSpendMinor)}. Add credit first.`);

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
    summary: `SPEND: recruit ${study.places} real people through Jean for "${design.title}": about ${usd(estimate.priceMinor)} of Jean credit, at most ${usd(maxSpendMinor)} (${usd(credit.availableMinor)} available).`,
    payload: payload as never,
  });
  await setStudy(study.id, { approval_id: approval.id, status: 'awaiting_spend' });
  return approval;
}

export type LaunchOutcome =
  | { outcome: 'recruiting'; spentMinor: number; interviewLink: string | null }
  | { outcome: 'held'; reason: string }
  | { outcome: 'failed'; reason: string };

/**
 * Launch a study and recruit, after a person approved the spend. The function
 * gate.ts calls once an approval of kind 'spend' is approved (after its
 * transaction commits: this calls Jean). Safe to repeat:
 *
 *   - the launch is one effect per Jean study (free, cannot be undone);
 *   - the quote is an effect per study and 20-minute window (it spends
 *     nothing; Jean's code lasts 30 minutes);
 *   - the recruitment is one effect per Jean study, repeatable: false. An
 *     unknown outcome stops as uncertain for a person; it is never retried blind.
 *
 * Held, not spent, while PIVOT_STUDY_MODE is not 'live' or the stop switch is on.
 * A quote above the approved ceiling is not confirmed.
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

  const hold = async (reason: string): Promise<LaunchOutcome> => {
    await setStudy(study.id, { failure: reason });
    return { outcome: 'held', reason };
  };
  const stopped = await sendingStopped();
  if (stopped) return hold(`The stop switch is on (${stopped}); nothing was launched or spent.`);
  if (!deps.live()) return hold('PIVOT_STUDY_MODE is not live; the approved launch is held and nothing was spent.');
  const fail = async (reason: string): Promise<LaunchOutcome> => {
    await setStudy(study.id, { status: 'failed', failure: reason });
    return { outcome: 'failed', reason };
  };

  const ext = study.external_id!;
  const credit = await deps.jean.credit();
  if (credit.billingOn && credit.availableMinor < p.maxSpendMinor) return hold(`Jean credit is ${usd(credit.availableMinor)}, less than the approved ${usd(p.maxSpendMinor)}. Add credit, then launch again.`);

  if (!study.launched_at) {
    const launched = await effect(
      { key: `jean.study.launch:${ext}`, kind: 'jean.study.launch', provider: JEAN_PROVIDER, testId: study.test_id, request: { study: ext, approval: approval.id }, repeatable: false },
      async () => {
        const r = await deps.jean.launch(ext, `pivot:jean.study.launch:${ext}`);
        // Refused with problems: nothing changed on Jean, so the ledger may let it run again.
        if (!r.launched) throw Object.assign(new Error(`Jean did not launch the study: ${r.problems.join(' | ') || 'no reason given'}`), { definite: true });
        return r;
      },
    ).catch((e: Error) => e);
    if (launched instanceof Error) {
      if ((launched as { definite?: boolean }).definite) return fail(launched.message);
      throw launched;
    }
    await setStudy(study.id, { status: 'launched', interview_link: launched.interviewLink, launched_at: now(), jean_status: 'running' });
  }

  const window = Math.floor(Date.now() / (20 * 60_000));
  const quote = await effect(
    { key: `jean.recruit.quote:${ext}:${window}`, kind: 'jean.recruit.quote', provider: JEAN_PROVIDER, testId: study.test_id, request: { study: ext, places: p.places }, repeatable: true },
    () => deps.jean.quoteRecruiting(ext, { places: p.places }),
  );
  if (!quote.confirmationCode) return fail(`Jean gave no confirmation code for recruitment (${quote.outcome || 'no outcome'}); nothing was spent.`);
  if (quote.fromCreditMinor > p.maxSpendMinor) return fail(`Jean quoted ${usd(quote.fromCreditMinor)}, above the approved ${usd(p.maxSpendMinor)}; nothing was spent. Ask for a new approval.`);
  if (!quote.creditCovers) return hold(`Jean says the credit does not cover ${usd(quote.fromCreditMinor)}; nothing was spent.`);

  const confirmed = await effect(
    {
      key: `jean.recruit.confirm:${ext}`,
      kind: 'jean.recruit.confirm',
      provider: JEAN_PROVIDER,
      testId: study.test_id,
      request: { study: ext, places: p.places, quotedMinor: quote.fromCreditMinor, approval: approval.id },
      repeatable: false,
      cost: (r) => r.fromCreditMinor / 100,
    },
    async () => {
      const r = await deps.jean.confirmRecruiting(ext, { places: p.places, confirmationCode: quote.confirmationCode! }, `pivot:jean.recruit.confirm:${ext}`);
      // Jean answers 200 with outcome "refused" when it published nothing: a definite failure, so a later attempt may try again.
      if (r.outcome !== 'published') throw Object.assign(new Error(`Jean did not publish the recruitment (${r.outcome || 'no outcome'}); nothing was charged.`), { definite: true });
      return r;
    },
  ).catch((e: Error) => e);
  if (confirmed instanceof Error) {
    if ((confirmed as { definite?: boolean }).definite) return fail(confirmed.message);
    throw confirmed;
  }
  await setStudy(study.id, { status: 'recruiting', spent_minor: confirmed.fromCreditMinor, failure: null });
  return { outcome: 'recruiting', spentMinor: confirmed.fromCreditMinor, interviewLink: (await getStudy(study.id))!.interview_link };
}

/** A person turned the spend down. No outside call: gate.ts may call it inside decide()'s transaction. */
export async function markSpendRejected(approvalId: string): Promise<void> {
  await run("UPDATE studies SET status = 'rejected', updated_at = ? WHERE approval_id = ? AND status = 'awaiting_spend'", now(), approvalId);
}

// ---------------------------------------------------------------------------
// Results

/** One interview's answers, mapped to the stored columns by the roles the design gave each question. */
export function mapInterview(rows: JeanAnswerRow[], roles: Roles): Pick<StudyResponse, 'has_pain' | 'intent' | 'best_angle' | 'current_solution' | 'would_pay' | 'answers_json'> {
  const out = { has_pain: null as StudyResponse['has_pain'], intent: null as StudyResponse['intent'], best_angle: null as string | null, current_solution: null as string | null, would_pay: null as string | null };
  const pick = (info: QuestionRoleInfo, answer: string): string | undefined => {
    const opts = info.options ?? {};
    const a = squash(answer).toLowerCase();
    const hit = Object.keys(opts).find((label) => squash(label).toLowerCase() === a) ?? Object.keys(opts).find((label) => a.startsWith(squash(label).toLowerCase()));
    return hit === undefined ? undefined : opts[hit];
  };
  const answers = rows.map((r) => ({ questionId: r.questionId, role: roles[r.questionId]?.role ?? 'open', question: r.question, answer: clip(r.answer, 4000) }));
  for (const r of rows) {
    const info = roles[r.questionId];
    if (!info || !r.answer.trim()) continue;
    if (info.role === 'pain') out.has_pain = (pick(info, r.answer) as StudyResponse['has_pain']) ?? null;
    else if (info.role === 'intent') out.intent = (pick(info, r.answer) as StudyResponse['intent']) ?? null;
    else if (info.role === 'angle') {
      const v = pick(info, r.answer);
      out.best_angle = v ? v : null;
    } else if (info.role === 'solution') out.current_solution = clip(squash(r.answer), 1000);
    else if (info.role === 'pay') out.would_pay = clip(squash(r.answer), 1000);
  }
  return { ...out, answers_json: JSON.stringify(answers) };
}

const SOURCE_OF_KIND = { people: 'real', synthetic: 'synthetic' } as const;

export interface PullOutcome {
  status: StudyStatus;
  real: number;
  synthetic: number;
  themes: number;
}

/**
 * Read a launched study back from Jean: every answer of people (real) and of
 * synthetic respondents (synthetic), and Jean's themes with exact quotes,
 * labelled by whose interviews they were written from. Reads only on Jean.
 * Safe to repeat: answers upsert by interview, themes are replaced per study
 * and source, all in one transaction after the reads.
 */
export async function pullStudyResults(studyId: string, over: Partial<StudyDeps> = {}): Promise<PullOutcome> {
  const deps = withDefaults(over);
  const study = await getStudy(studyId);
  if (!study?.external_id) throw new Error(`Study ${studyId} is not on Jean`);
  const roles = JSON.parse(study.roles_json) as Roles;

  // Every outside call first; nothing inside tx().
  const [people, synthetic, results] = [await deps.jean.answers(study.external_id, 'people'), await deps.jean.answers(study.external_id, 'synthetic'), await deps.jean.results(study.external_id)];

  const byInterview = (rows: JeanAnswerRow[]) => {
    const m = new Map<string, JeanAnswerRow[]>();
    for (const r of rows) m.set(r.interviewId, [...(m.get(r.interviewId) ?? []), r]);
    return m;
  };
  const groups: [StudySource, Map<string, JeanAnswerRow[]>][] = [
    [SOURCE_OF_KIND.people, byInterview(people)],
    [SOURCE_OF_KIND.synthetic, byInterview(synthetic)],
  ];
  const themeSource: StudySource | null = results.from === 'people' ? 'real' : results.from === 'synthetic' ? 'synthetic' : null;

  let status: StudyStatus = study.status;
  if (results.status === 'finished' && (study.status === 'recruiting' || study.status === 'launched')) status = 'finished';

  await tx(async () => {
    for (const [source, interviews] of groups) {
      for (const [interviewId, rows] of interviews) {
        const mapped = mapInterview(rows, roles);
        const passed = rows.every((r) => r.passed) ? 1 : 0;
        await run(
          `INSERT INTO study_responses (id, study_id, test_id, hypothesis_id, source, external_interview_id, passed, has_pain, intent, best_angle, current_solution, would_pay, answers_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (study_id, external_interview_id) DO UPDATE SET passed = EXCLUDED.passed, has_pain = EXCLUDED.has_pain, intent = EXCLUDED.intent,
             best_angle = EXCLUDED.best_angle, current_solution = EXCLUDED.current_solution, would_pay = EXCLUDED.would_pay, answers_json = EXCLUDED.answers_json, updated_at = EXCLUDED.updated_at
           WHERE study_responses.source = EXCLUDED.source`,
          newId('sr'), study.id, study.test_id, study.hypothesis_id, source, interviewId, passed,
          mapped.has_pain, mapped.intent, mapped.best_angle, mapped.current_solution, mapped.would_pay, mapped.answers_json, now(), now(),
        );
      }
    }
    if (themeSource) {
      await run('DELETE FROM study_themes WHERE study_id = ? AND source = ?', study.id, themeSource);
      let position = 0;
      for (const t of results.themes) {
        await run(
          'INSERT INTO study_themes (id, study_id, test_id, source, position, title, description, count, of_n, quotes_json, built_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          newId('sth'), study.id, study.test_id, themeSource, position++, clip(t.title, 300), clip(t.description, 2000), t.count, t.of,
          JSON.stringify(t.quotes.slice(0, 8).map((q) => ({ text: clip(q.text, 1000), interviewId: q.interviewId }))), results.builtAt, now(),
        );
      }
    }
    await run('UPDATE studies SET status = ?, jean_status = ?, last_pulled_at = ?, updated_at = ? WHERE id = ?', status, results.status, now(), now(), study.id);
  });

  return { status, real: groups[0][1].size, synthetic: groups[1][1].size, themes: themeSource ? results.themes.length : 0 };
}

// ---------------------------------------------------------------------------
// What the desk report and the learn stage show

export interface StudyTally {
  /** Interviews that passed Jean's quality check. Every count below is out of this many. */
  respondents: number;
  hasPain: { yes: number; somewhat: number; no: number; unanswered: number };
  intent: { yes: number; maybe: number; no: number; unanswered: number };
  /** Angles by how many chose them, most first. */
  angles: { angle: string; count: number }[];
  /** How many chose none of the angles. */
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
  const who = source === 'real' ? `Study with real people (${n} from the target segment, interviewed through Jean; stated answers, not market behaviour)` : `Synthetic study (${n} of Jean's made-up respondents; not market evidence)`;
  if (!n) return `${who}: nobody has passed yet.`;
  const parts = [
    `${who}: ${t.hasPain.yes} of ${n} call it a serious problem${t.hasPain.somewhat ? `, ${t.hasPain.somewhat} a minor one` : ''}; ${t.intent.yes} of ${n} are very likely to try it${t.intent.maybe ? ` and ${t.intent.maybe} somewhat likely` : ''}.`,
  ];
  const best = t.angles[0];
  parts.push(best ? `The angle chosen most: ${best.angle} (${best.count} of ${n}); ${t.noAngle} chose none.` : `None of ${n} chose any angle.`);
  return parts.join(' ');
}

async function readSource(studyIds: string[], source: StudySource): Promise<StudyRead | null> {
  if (!studyIds.length) return null;
  const marks = studyIds.map(() => '?').join(', ');
  const rows = await all<StudyResponse>(`SELECT * FROM study_responses WHERE study_id IN (${marks}) AND source = ? AND passed = 1 ORDER BY created_at, id`, ...studyIds, source);
  const themes = await all<StudyTheme>(`SELECT * FROM study_themes WHERE study_id IN (${marks}) AND source = ? ORDER BY study_id, position`, ...studyIds, source);
  if (!rows.length && !themes.length) return null;
  const tally = tallyStudy(rows);
  return {
    source,
    label: source === 'real' ? REAL_STUDY_LABEL : SYNTHETIC_STUDY_LABEL,
    summary: studySummary(source, tally),
    tally,
    themes: themes.map((t) => ({ title: t.title, description: t.description, count: t.count, of: t.of_n, quotes: (JSON.parse(t.quotes_json) as { text: string }[]).map((q) => q.text).slice(0, 3) })),
    currentSolutions: rows.map((r) => r.current_solution).filter((s): s is string => !!s).slice(0, 5),
    willingnessToPay: rows.map((r) => r.would_pay).filter((s): s is string => !!s).slice(0, 5),
  };
}

/**
 * The studies of a test for its active hypothesis (or the one given), as their
 * own section: real and synthetic apart, each with its label. Reads only.
 */
export async function studyEvidence(testId: string, hypothesisId?: string): Promise<StudyEvidence | null> {
  const hid = hypothesisId ?? (await getActiveHypothesis(testId))?.id;
  if (!hid) return null;
  const studies = await all<Study>('SELECT * FROM studies WHERE test_id = ? AND hypothesis_id = ? ORDER BY created_at, id', testId, hid);
  if (!studies.length) return null;
  const ids = studies.map((s) => s.id);
  return {
    studies: studies.map((s) => ({ id: s.id, status: s.status, places: s.places, hypothesisId: s.hypothesis_id, spentMinor: s.spent_minor, estimateMinor: s.estimate_minor, approvalId: s.approval_id })),
    real: await readSource(ids, 'real'),
    synthetic: await readSource(ids, 'synthetic'),
    note: 'Study answers are what recruited people said when asked. They never count as replies, sign-ups or signal, and cannot meet the success or kill criteria by themselves.',
  };
}
