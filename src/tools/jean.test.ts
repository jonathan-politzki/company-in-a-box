import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeDb } from '../core/db';
import { resetBreaker } from '../core/http';
import { JEAN_PROVIDER, JeanCreditError, apiBase, jeanConfigProblem, makeJean, resultsSource, type JeanDesign } from './jean';
import { fakeFetch, useProviders } from './testkit';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

useProviders(JEAN_PROVIDER);

const client = () => makeJean({ apiKey: 'jean_sk_test', baseUrl: 'https://jean.example/' });
const design: JeanDesign = {
  title: 'Do groomers lose money to no-shows?',
  hypothesis: 'h',
  audience: { people: 12, country: 'United States', description: 'Groomers', assumed: false },
  screener: [{ text: 'Which best describes your work?', options: [{ label: 'I run a grooming van', qualifies: true }, { label: 'Other', qualifies: false }] }],
  questions: [{ id: 'q1', kind: 'open', text: 'Tell me about last week.', origin: 'assistant', options: [], followups: 2 }],
  lastId: 1,
};

test('the base address gains /api/v1 once; a missing setting is named, never its value', () => {
  assert.equal(apiBase('https://a.example'), 'https://a.example/api/v1');
  assert.equal(apiBase('https://a.example/api/v1/'), 'https://a.example/api/v1');
  assert.equal(jeanConfigProblem({}), 'JEAN_API_KEY and JEAN_API_URL are not set');
  assert.equal(jeanConfigProblem({ JEAN_API_KEY: 'x' }), 'JEAN_API_URL is not set');
  assert.equal(jeanConfigProblem({ JEAN_API_KEY: 'x', JEAN_API_URL: 'y' }), null);
});

test('create from a design posts the design with the bearer key and an idempotency key, and shapes the study', async () => {
  const study = { id: 's_1', title: 'T', status: 'draft', interviewLink: null, url: 'https://jean.example/s/1' };
  const { seen } = fakeFetch([{ status: 201, body: { studyId: 's_1', title: 'T', status: 'draft', study } }]);
  const s = await client().createFromDesign(design, 'jean.study.create:st_1');
  const { url, init, headers, body } = seen[0];
  assert.deepEqual([url.href, init.method, headers.authorization, headers['idempotency-key']], ['https://jean.example/api/v1/studies/from-design', 'POST', 'Bearer jean_sk_test', 'jean.study.create:st_1']);
  assert.deepEqual(body.design, design);
  assert.deepEqual(s, study);
});

test('a 409 for credit is a JeanCreditError; another refusal names the problem and never the key', async () => {
  fakeFetch([{ status: 409, body: { title: 'Not enough credit', status: 409, code: 'insufficient_credit', priceMinor: 9000, availableMinor: 100 } }]);
  await assert.rejects(client().quoteRecruiting('s_1', { places: 10 }), (e: unknown) => e instanceof JeanCreditError && e.priceMinor === 9000 && e.definite);
  fakeFetch([{ status: 400, body: { title: 'Bad design', status: 400, errors: [{ path: 'screener.0', message: 'needs two options' }] } }]);
  await assert.rejects(client().createFromDesign(design, 'k'), (e: Error) => /400/.test(e.message) && /screener\.0: needs two options/.test(e.message) && !e.message.includes('jean_sk_test'));
});

test('a write is not repeated after a 5xx; a read is', async () => {
  const w = fakeFetch([{ status: 503, body: {} }]);
  await assert.rejects(client().launch('s_1', 'k'));
  assert.equal(w.seen.length, 1);
  await resetBreaker(JEAN_PROVIDER);
  const credit = { billingOn: true, availableMinor: 45400, heldMinor: 0, spentThisMonthMinor: 0, spendLimitMinor: null };
  const r = fakeFetch([{ status: 503, body: {} }, { body: credit }]);
  assert.deepEqual(await client().credit(), credit);
  assert.equal(r.seen.length, 2);
});

test("check, estimate and the recruitment quote read Jean's shapes", async () => {
  const options = [
    { label: 'if you send the link yourself', places: 12, totalMinor: 0, fromCreditMinor: 0, notPriced: [] },
    { label: 'if Jean recruits', places: 12, rewardMinor: 200, totalMinor: 3500, fromCreditMinor: 3500, notPriced: [] },
  ];
  fakeFetch([
    { body: { problems: [{ code: 'x', severity: 'should-fix', place: 'Question 2', problem: 'Leading', todo: 'Reword it' }], counts: { 'stops-launch': 0, 'should-fix': 1, 'to-know': 0 }, length: { minutes: 9 } } },
    { body: { estimate: { places: 12 }, options } },
    { body: { outcome: 'quoted', confirmationCode: 'ABC123', totalMinor: 3500, fromCreditMinor: 3500, credit: { availableMinor: 45400, coversThis: true } } },
  ]);
  const j = client();
  assert.deepEqual(await j.check('s_1'), { problems: [{ severity: 'should-fix', text: 'Question 2: Leading: Reword it' }], stopsLaunch: 0, shouldFix: 1, minutes: 9 });
  const est = await j.estimate('s_1', 12);
  assert.equal(est.priceMinor, 3500);
  assert.match(est.basis, /12 people at \$2\.00/);
  const q = await j.quoteRecruiting('s_1', { places: 12 });
  assert.deepEqual(q, { outcome: 'quoted', confirmationCode: 'ABC123', totalMinor: 3500, fromCreditMinor: 3500, creditCovers: true, availableMinor: 45400 });
});

test('answers page through every row of the kind asked for, and stop when Jean falls back to another kind', async () => {
  const row = (i: string, q: string) => ({ interviewId: i, participant: 'P-1', kind: 'people', passed: true, segments: {}, questionId: q, question: 'Q', questionKind: 'open', answer: 'A' });
  const { seen } = fakeFetch([
    { body: { dataKind: 'people', rows: [row('i1', 'q1'), row('i1', 'q2')], nextOffset: 2 } },
    { body: { dataKind: 'people', rows: [row('i2', 'q1')], nextOffset: null } },
    { body: { dataKind: 'people', rows: [row('i3', 'q1')], nextOffset: null } },
  ]);
  const j = client();
  const rows = await j.answers('s_1', 'people');
  assert.equal(rows.length, 3);
  assert.ok(!('participant' in rows[0]), 'the participant label is not kept');
  assert.equal(seen[0].url.searchParams.get('view'), 'data');
  assert.equal(seen[1].url.searchParams.get('offset'), '2');
  assert.deepEqual(await j.answers('s_1', 'synthetic'), [], 'rows of people are never taken as synthetic');
});

test('results say whose interviews the themes came from; test scripts are neither real nor synthetic', async () => {
  assert.deepEqual(['people', 'synthetic respondents', 'test-script interviews'].map(resultsSource), ['people', 'synthetic', null]);
  const themes = [{ title: 'No-shows hurt', description: 'd', count: 4, of: 5, quotes: [{ label: 'P1', text: 'I lost two jobs last week', interviewId: 'i1' }] }];
  fakeFetch([
    {
      body: {
        status: 'running',
        results: { n: 5, themes, builtAt: '2026-11-29T00:00:00Z' },
        resultsFrom: { kind: 'people', syntheticRespondents: 0, testScripts: 0 },
        counts: { finished: 5, passed: 5, synthetic: 0 },
      },
    },
  ]);
  const r = await client().results('s_1');
  assert.equal(r.from, 'people');
  assert.deepEqual(r.themes[0].quotes, [{ text: 'I lost two jobs last week', interviewId: 'i1' }]);
});
