import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { allowSending, stopSending } from '../core/control';
import { all, closeDb, getTest, insert, newId, now, one } from '../core/db';
import { UncertainEffectError } from '../core/effects';
import { decide } from '../core/gate';
import { testMetrics } from './metrics';
import { insertHypothesis, type HypothesisDraft } from '../stages/hypothesize';
import {
  INTENT_OPTIONS,
  NO_ANGLE,
  PAIN_OPTIONS,
  REAL_STUDY_LABEL,
  SPEND_KIND,
  SYNTHETIC_STUDY_LABEL,
  buildDesign,
  designProblems,
  designStudy,
  getStudy,
  launchApprovedStudy,
  markSpendRejected,
  mapInterview,
  pullStudyResults,
  requestStudySpend,
  studyEvidence,
  type SpendPayload,
  type StudyDesignOutput,
  type StudyDeps,
} from './studies';
import type { JeanAnswerRow, JeanClient, JeanQuote, JeanResults } from '../tools/jean';

after(closeDb);
beforeEach(allowSending);

const draft: HypothesisDraft = {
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
};

const output = (over: Partial<StudyDesignOutput> = {}): StudyDesignOutput => ({
  title: 'Do owners of grooming vans lose money to missed appointments?',
  participant_title: 'A few questions about how you run your bookings',
  audience_description: 'Owners of one to ten mobile grooming vans in the United States.',
  screener: [
    {
      text: 'Which of these best describes your work?',
      options: [
        { label: 'I own a mobile pet grooming business', qualifies: true },
        { label: 'I work at a grooming salon', qualifies: false },
        { label: 'None of these', qualifies: false },
      ],
    },
  ],
  pain_topic: 'keeping your appointment book full',
  concept: 'A booking page for mobile groomers that takes deposits and plans the day route around bookings.',
  pain_story: 'Tell me about the last time an appointment fell through. What happened then?',
  current_solution: 'What do you use today to take bookings, and what does it cost you?',
  willingness_to_pay: 'What do you spend each month on booking tools today, and who decides on them?',
  extra_question: null,
  ...over,
});

const quiet = { log: () => {}, addCost: async () => {} };
const credit = (availableMinor: number) => async () => ({ billingOn: true, availableMinor, heldMinor: 0, spentThisMonthMinor: 0, spendLimitMinor: null });

async function seed(): Promise<{ testId: string; hypothesisId: string }> {
  const testId = newId('t');
  await insert('tests', { id: testId, slug: newId('s'), idea: 'Scheduling for mobile dog groomers', status: 'active', stage: 'desk_done', budget_usd: 5, spent_usd: 0, cycle: 0, created_at: now(), updated_at: now() });
  const h = await insertHypothesis({ testId, parentId: null, draft });
  await insert('research_notes', { id: newId('n'), test_id: testId, kind: 'pain', claim: 'A groomer wrote that no-shows cost her two jobs a week.', source_url: 'https://forum.example.com/t/1', confidence: 'sourced', created_at: now() });
  return { testId, hypothesisId: h.id };
}

type FakeJean = JeanClient & { calls: string[]; count(k: string): number };

function fakeJean(over: Partial<JeanClient> = {}): FakeJean {
  const calls: string[] = [];
  const quote: JeanQuote = { outcome: 'quoted', confirmationCode: 'CODE1', totalMinor: 3600, fromCreditMinor: 3600, creditCovers: true, availableMinor: 45400 };
  const none = { started: 0, finished: 0, passed: 0, held: 0, inProgress: 0, screenedOut: 0 };
  const base: JeanClient = {
    credit: credit(45400),
    createFromDesign: async (d) => ({ id: newId('jean'), title: d.title, status: 'draft', interviewLink: null, url: null }),
    getStudy: async (id) => ({ id, title: 'T', status: 'draft', interviewLink: null, url: null }),
    check: async () => ({ problems: [], stopsLaunch: 0, shouldFix: 0, minutes: 10 }),
    estimate: async (_id, places) => ({ places, priceMinor: 3600, basis: 'estimate' }),
    launch: async () => ({ launched: true, interviewLink: 'https://jean.example/i/abc', problems: [] }),
    quoteRecruiting: async () => quote,
    confirmRecruiting: async () => ({ ...quote, outcome: 'published' }),
    progress: async () => ({ people: none, synthetic: none }),
    results: async () => ({ status: 'running', from: null, themes: [], builtAt: null, counts: { finished: 0, passed: 0, synthetic: 0 } }),
    answers: async () => [],
    ...over,
  };
  const wrapped = Object.fromEntries(Object.entries(base).map(([k, fn]) => [k, async (...args: unknown[]) => (calls.push(k), (fn as (...a: unknown[]) => unknown)(...args))]));
  return Object.assign(wrapped as unknown as JeanClient, { calls, count: (k: string) => calls.filter((c) => c === k).length });
}

function deps(jean: JeanClient, outs: StudyDesignOutput[] = [output()], live = true): Partial<StudyDeps> & { asked: unknown[] } {
  const asked: unknown[] = [];
  const generateJson = (async (opts: { input: unknown }) => {
    asked.push(opts.input);
    const o = outs.shift();
    if (!o) throw new Error('the fake model ran out of answers');
    return o;
  }) as unknown as StudyDeps['generateJson'];
  return { asked, jean, places: () => 12, live: () => live, generateJson };
}

async function drafted(jean = fakeJean(), live = true) {
  const { testId } = await seed();
  const d = deps(jean, [output()], live);
  return { testId, study: await designStudy(testId, quiet, d), d, jean };
}

/** A drafted study whose spend was asked for and approved. */
async function approved(jean = fakeJean()) {
  const s = await drafted(jean);
  const a = await requestStudySpend(s.study.id, s.d);
  await decide(a.id, 'approved');
  return { ...s, a };
}

test("the design keeps the playbook's open questions and fixes the closed ones in code, with their roles", () => {
  const { design, roles } = buildDesign(output({ extra_question: 'What would make you switch from what you use now?' }), { ...draft, version: 1 }, 12);
  assert.deepEqual(
    design.questions.map((q) => [q.id, q.kind, roles[q.id].role]),
    [
      ['q1', 'open', 'pain_story'],
      ['q2', 'single', 'pain'],
      ['q3', 'open', 'solution'],
      ['q4', 'single', 'angle'],
      ['q5', 'single', 'intent'],
      ['q6', 'open', 'pay'],
      ['q7', 'open', 'open'],
    ],
  );
  assert.deepEqual(design.questions[1].options, PAIN_OPTIONS.map(([l]) => l));
  assert.match(design.questions[1].text, /How much of a problem is keeping your appointment book full for you today\?/);
  assert.deepEqual(design.questions[3].options, ['Cut no-shows with deposits.', 'Fill gaps in the route.', NO_ANGLE]);
  assert.equal(roles.q4.options!['Fill gaps in the route.'], 'Route');
  assert.deepEqual(design.questions[4].options, INTENT_OPTIONS.map(([l]) => l));
  assert.deepEqual([design.audience.people, design.audience.country, design.lastId], [12, 'United States', 7]);
  assert.ok(design.questions.every((q) => q.origin === 'assistant'));
  assert.deepEqual(designProblems(output()), []);
});

test('a leading question, a give-away screener or a screener that admits everyone is refused', () => {
  const p = designProblems(
    output({
      pain_story: "Wouldn't it help if no-shows went away?",
      screener: [
        { text: 'Do you own a grooming van?', options: [{ label: 'Yes', qualifies: true }, { label: 'No', qualifies: false }] },
        { text: 'What is your role?', options: [{ label: 'Owner', qualifies: true }, { label: 'Manager', qualifies: true }] },
      ],
      willingness_to_pay: 'What is your email address so we can follow up?',
    }),
  );
  for (const re of [/pain_story leads/, /yes\/no/, /turns nobody away/, /identifies a person/]) assert.ok(p.some((x) => re.test(x)), String(re));
});

test('designStudy asks the model once, creates one draft on Jean, and a repeat does neither again', async () => {
  const { testId, hypothesisId } = await seed();
  const jean = fakeJean();
  const d = deps(jean);
  const study = await designStudy(testId, quiet, d);
  assert.deepEqual([study.status, study.hypothesis_id, study.estimate_minor], ['draft', hypothesisId, 3600]);
  assert.ok(study.external_id);
  assert.ok(study.playbook_hash && /^[0-9a-f]{64}$/.test(study.playbook_hash));
  assert.equal((d.asked[0] as { research_notes: unknown[] }).research_notes.length, 1);

  const again = await designStudy(testId, quiet, d);
  assert.equal(again.id, study.id);
  assert.equal(d.asked.length, 1, 'one model call');
  assert.equal(jean.count('createFromDesign'), 1, 'one draft on Jean');
  const effects = await all<{ kind: string; status: string; cost_usd: number }>('SELECT kind, status, cost_usd FROM effects WHERE test_id = ?', testId);
  assert.deepEqual(effects, [{ kind: 'jean.study.create', status: 'done', cost_usd: 0 }]);
});

test('a design with problems is asked for once more with what was wrong, then refused', async () => {
  const { testId } = await seed();
  const bad = output({ pain_story: "Don't you agree no-shows are the worst?" });
  const d = deps(fakeJean(), [bad, bad]);
  await assert.rejects(designStudy(testId, quiet, d), /still has problems/);
  assert.equal(d.asked.length, 2);
  assert.ok((d.asked[1] as { what_was_wrong_with_it: string[] }).what_was_wrong_with_it.length);
  assert.equal(await one('SELECT id FROM studies WHERE test_id = ?', testId), undefined, 'nothing was stored');
});

test('a spend is asked for with the price, a ceiling and the screener; a repeat returns the same approval', async () => {
  const { study, d } = await drafted();
  const a = await requestStudySpend(study.id, d);
  assert.deepEqual([a.kind, a.status], [SPEND_KIND, 'pending']);
  assert.match(a.summary, /^SPEND: recruit 12 real people/);
  const p = JSON.parse(a.payload_json) as SpendPayload;
  assert.deepEqual([p.estimateMinor, p.maxSpendMinor, p.screener.length, p.questions.length], [3600, Math.ceil(3600 * 1.15), 1, 6]);
  assert.equal((await getStudy(study.id))!.status, 'awaiting_spend');
  assert.equal((await requestStudySpend(study.id, d)).id, a.id);
});

test('no spend is asked for when Jean would not launch, gives no price, or the credit is short', async () => {
  const cases: [Partial<JeanClient>, RegExp][] = [
    [{ check: async () => ({ problems: [{ severity: 'stops-launch', text: 'No open question' }], stopsLaunch: 1, shouldFix: 0, minutes: 5 }) }, /would not launch.*No open question/],
    [{ estimate: async (_i, places) => ({ places, priceMinor: null, basis: 'cannot recruit' }) }, /no recruitment price/],
    [{ credit: credit(100) }, /Add credit/],
  ];
  for (const [over, why] of cases) {
    const s = await drafted(fakeJean(over));
    await assert.rejects(requestStudySpend(s.study.id, s.d), why);
    assert.equal(await one("SELECT id FROM approvals WHERE kind = 'spend' AND test_id = ?", s.testId), undefined);
  }
});

test('nothing launches or spends before a person approves, while not live, or with the stop switch on', async () => {
  const { study, d, jean } = await drafted();
  const a = await requestStudySpend(study.id, d);
  await assert.rejects(launchApprovedStudy(a.id, d), /pending, not approved/);
  await decide(a.id, 'approved');

  assert.equal((await launchApprovedStudy(a.id, { ...d, live: () => false })).outcome, 'held');
  await stopSending('test');
  const stopped = await launchApprovedStudy(a.id, d);
  assert.equal(stopped.outcome, 'held');
  assert.match((stopped as { reason: string }).reason, /stop switch/);
  await allowSending();
  assert.ok(!jean.calls.includes('launch') && !jean.calls.includes('confirmRecruiting'));
  assert.equal((await getStudy(study.id))!.status, 'awaiting_spend');
});

test('an approved spend launches, quotes and recruits once; the spend is in the ledger; a repeat does nothing', async () => {
  const { testId, study, d, jean, a } = await approved();
  assert.deepEqual(await launchApprovedStudy(a.id, d), { outcome: 'recruiting', spentMinor: 3600, interviewLink: 'https://jean.example/i/abc' });
  const s = (await getStudy(study.id))!;
  assert.deepEqual([s.status, s.spent_minor], ['recruiting', 3600]);
  const effects = await all<{ kind: string; status: string; cost_usd: number; idempotency_key: string }>('SELECT kind, status, cost_usd, idempotency_key FROM effects WHERE test_id = ?', testId);
  const confirm = effects.find((e) => e.kind === 'jean.recruit.confirm')!;
  assert.deepEqual([confirm.idempotency_key, confirm.cost_usd], [`jean.recruit.confirm:${s.external_id}`, 36]);
  assert.ok(effects.some((e) => e.kind === 'jean.study.launch' && e.status === 'done'));

  await launchApprovedStudy(a.id, d);
  assert.deepEqual([jean.count('launch'), jean.count('confirmRecruiting')], [1, 1]);
  assert.equal((await getTest(testId))!.signal_score, null, 'spending on a study is not signal');
});

test('a quote above the approved ceiling is never confirmed', async () => {
  const pricey: JeanQuote = { outcome: 'quoted', confirmationCode: 'C', totalMinor: 9000, fromCreditMinor: 9000, creditCovers: true, availableMinor: 45400 };
  const { d, jean, a } = await approved(fakeJean({ quoteRecruiting: async () => pricey }));
  const r = await launchApprovedStudy(a.id, d);
  assert.equal(r.outcome, 'failed');
  assert.match((r as { reason: string }).reason, /above the approved/);
  assert.ok(!jean.calls.includes('confirmRecruiting'));
});

test('a recruitment whose outcome is unknown stops as uncertain and is never retried blind', async () => {
  let tries = 0;
  const { study, d, a } = await approved(fakeJean({ confirmRecruiting: async () => (tries++, Promise.reject(new Error('network error'))) }));
  await assert.rejects(launchApprovedStudy(a.id, d), UncertainEffectError);
  await assert.rejects(launchApprovedStudy(a.id, d), UncertainEffectError);
  assert.equal(tries, 1);
  const e = await one<{ status: string }>("SELECT status FROM effects WHERE kind = 'jean.recruit.confirm' AND idempotency_key = ?", `jean.recruit.confirm:${study.external_id}`);
  assert.equal(e!.status, 'uncertain');
});

test('a refused recruitment fails the study cleanly, and a new approval can recruit without launching again', async () => {
  let refuse = true;
  const jean = fakeJean({ confirmRecruiting: async () => ({ outcome: refuse ? 'refused' : 'published', confirmationCode: null, totalMinor: 3600, fromCreditMinor: 3600, creditCovers: true, availableMinor: 45400 }) });
  const { study, d, a } = await approved(jean);
  assert.equal((await launchApprovedStudy(a.id, d)).outcome, 'failed');
  assert.equal((await getStudy(study.id))!.status, 'failed');
  refuse = false;
  const b = await requestStudySpend(study.id, d);
  assert.notEqual(b.id, a.id);
  await decide(b.id, 'approved');
  assert.equal((await launchApprovedStudy(b.id, d)).outcome, 'recruiting');
  assert.equal(jean.count('launch'), 1, 'launched once');
});

test('a rejected spend marks the study rejected', async () => {
  const { study, d } = await drafted();
  const a = await requestStudySpend(study.id, d);
  await decide(a.id, 'rejected');
  await markSpendRejected(a.id);
  assert.equal((await getStudy(study.id))!.status, 'rejected');
});

const ans = (interviewId: string, questionId: string, answer: string, passed = true): JeanAnswerRow => ({ interviewId, kind: 'people', passed, questionId, question: `Question ${questionId}`, answer });

test('an interview maps to stored values by the roles the design gave its questions', () => {
  const { roles } = buildDesign(output(), { ...draft, version: 1 }, 12);
  const m = mapInterview(
    [ans('i1', 'q2', PAIN_OPTIONS[0][0]), ans('i1', 'q3', 'A paper diary and texts.'), ans('i1', 'q4', 'Fill gaps in the route.'), ans('i1', 'q5', 'somewhat likely'), ans('i1', 'q6', 'Maybe $30 a month; I decide.')],
    roles,
  );
  assert.deepEqual([m.has_pain, m.intent, m.best_angle, m.current_solution, m.would_pay], ['yes', 'maybe', 'Route', 'A paper diary and texts.', 'Maybe $30 a month; I decide.']);
  assert.equal(mapInterview([ans('i2', 'q4', NO_ANGLE)], roles).best_angle, null);
});

test('results come back real and synthetic apart, twice without doubling, and never reach the metrics', async () => {
  const people = [
    ans('p1', 'q2', PAIN_OPTIONS[0][0]),
    ans('p1', 'q4', 'Cut no-shows with deposits.'),
    ans('p1', 'q5', 'Very likely'),
    ans('p1', 'q3', 'Texts and a calendar.'),
    ans('p2', 'q2', PAIN_OPTIONS[2][0]),
    ans('p2', 'q5', 'Not likely'),
    ans('p3', 'q2', PAIN_OPTIONS[0][0], false),
  ];
  const synthetic = ['s1', 's2', 's3', 's4'].map((i) => ({ ...ans(i, 'q2', PAIN_OPTIONS[0][0]), kind: 'synthetic' }));
  const themes = [{ title: 'Deposits scare clients', description: 'd', count: 2, of: 2, quotes: [{ text: 'My regulars would walk.', interviewId: 'p2' }] }];
  const results: JeanResults = { status: 'finished', from: 'people', themes, builtAt: now(), counts: { finished: 3, passed: 2, synthetic: 4 } };
  const { testId, study, d, a } = await approved(fakeJean({ answers: async (_id, kind) => (kind === 'people' ? people : synthetic), results: async () => results }));
  await launchApprovedStudy(a.id, d);

  const before = await testMetrics(testId);
  const r1 = await pullStudyResults(study.id, d);
  assert.deepEqual(r1, { status: 'finished', real: 3, synthetic: 4, themes: 1 });
  assert.deepEqual(await pullStudyResults(study.id, d), r1);
  const rows = await all<{ source: string; n: number }>('SELECT source, COUNT(*)::int AS n FROM study_responses WHERE study_id = ? GROUP BY source ORDER BY source', study.id);
  assert.deepEqual(rows, [{ source: 'real', n: 3 }, { source: 'synthetic', n: 4 }]);
  assert.equal((await all('SELECT id FROM study_themes WHERE study_id = ?', study.id)).length, 1);

  const ev = (await studyEvidence(testId))!;
  assert.deepEqual([ev.real!.label, ev.synthetic!.label], [REAL_STUDY_LABEL, SYNTHETIC_STUDY_LABEL]);
  assert.equal(ev.real!.tally.respondents, 2, 'the interview held by the quality check is not counted');
  assert.deepEqual(ev.real!.tally.hasPain, { yes: 1, somewhat: 0, no: 1, unanswered: 0 });
  assert.deepEqual(ev.real!.tally.angles, [{ angle: 'No-shows', count: 1 }]);
  assert.equal(ev.synthetic!.tally.respondents, 4);
  assert.deepEqual(ev.synthetic!.themes, [], 'themes written from people are not shown as synthetic');
  assert.deepEqual(ev.real!.themes[0].quotes, ['My regulars would walk.']);
  assert.match(ev.real!.summary, /^Study with real people \(2 from the target segment/);
  assert.match(ev.synthetic!.summary, /^Synthetic study/);

  assert.deepEqual(await testMetrics(testId), before, 'no reply, sign-up or event came from a study');
  const t = (await getTest(testId))!;
  assert.deepEqual([t.signal_score, t.takeoff_at, t.verdict], [null, null, null]);
});
