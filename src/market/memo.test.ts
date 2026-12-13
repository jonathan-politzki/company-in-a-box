import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeDb, getActiveHypothesis, getTest, insert, newId, now, one, run } from '../core/db';
import { cleanMemo, getMemo, memoNow, memoSentence, QUESTIONS, writeMemo, type MemoDraft } from './memo';
import { barrier, newTest, scripted, stageCtx } from '../stages/desk-testkit';
import { makeScreen } from '../stages/screen';

after(closeDb);

const NOTES = [
  { kind: 'pain', claim: 'A groomer wrote that double bookings cost her a day a week.', confidence: 'sourced', source_url: 'https://forum.example.com/t/1', source_title: 'Forum thread' },
  { kind: 'competitor', claim: 'GroomSoft charges $59 a month.', confidence: 'sourced', source_url: 'https://groomsoft.example.com/pricing', source_title: 'Pricing' },
  { kind: 'other', claim: 'Guess: most groomers work alone.', confidence: 'guess', source_url: null, source_title: null },
] as const;

const answer = (key: string, over: Record<string, unknown> = {}) => ({ key, answer: `About  ${key}.`, state: 'partly', notes: ['n1'], still_open: 'Something.', ...over });
const draft = (over: Partial<MemoDraft> = {}): MemoDraft =>
  ({
    recommendation: 'go',
    headline: 'Go: one groomer in her own words, and one priced rival.',
    why: 'Because [n1].',
    answers: QUESTIONS.map((q) => answer(q.key)),
    strongest_version: { customer: 'Owners of grooming vans', offer: 'A booking page.', why_this_one: 'The only group with a sourced complaint.', differs_from_hypothesis: false, notes: ['n1', 'n77'] },
    next_step: { do: 'Email 40 owners one question.', proves_it: 'At least 3 replies naming the problem.', kills_it: '0 replies from 40.' },
    risks: [{ risk: 'GroomSoft is cheap.', notes: ['n2'] }],
    ...over,
  }) as MemoDraft;

async function scoredTest() {
  const id = await newTest('screen', { row: { desk_score: 55, desk_score_reason: 'Hypothesis v1. Fine. Buyer 14/25: ok. Pain 14/25: ok. Space 13/25: ok. Testable 14/25: ok.' } });
  for (const n of NOTES) await insert('research_notes', { id: newId('n'), test_id: id, ...n, created_at: now() });
  return id;
}

test('an answer is only "answered" on a note read on a page; made-up note ids are dropped; an unanswered question is open', () => {
  const answers = [
    answer('problem', { state: 'answered', notes: ['n1', 'N2 ', 'n99'] }),
    answer('customer', { state: 'answered', notes: ['n3'] }), // a guess
    answer('alternatives', { state: 'answered', notes: [] }),
    answer('product', { state: 'partly', notes: ['n404'] }),
    answer('edge', { state: 'open', notes: [], still_open: '' }),
    answer('economics'),
    // scale is missing
  ];
  const m = cleanMemo(draft({ answers } as any), { hypothesis: { version: 2 }, notes: [...NOTES] as any });
  const by = Object.fromEntries(m.answers.map((a) => [a.key, a]));
  assert.deepEqual(m.answers.map((a) => a.key), QUESTIONS.map((q) => q.key), 'all seven, in order');
  assert.deepEqual([by.problem.state, by.problem.sourced, by.problem.notes], ['answered', true, ['n1', 'n2']]);
  assert.deepEqual([by.customer.state, by.customer.sourced], ['partly', false], 'a guess cannot settle a question');
  assert.equal(by.alternatives.state, 'open', 'answered with no note at all is open');
  assert.equal(by.product.state, 'open', 'a made-up id is no note');
  assert.equal(by.edge.still_open, null);
  assert.equal(by.scale.state, 'open');
  assert.equal(by.problem.answer, 'About problem.');
  assert.deepEqual(m.ledger, { answered: 1, partly: 2, open: 4 });
  assert.deepEqual(m.strongest_version.notes, ['n1']);
  assert.deepEqual(m.sources.map((s) => [s.id, s.guess, s.url]), [['n1', false, 'https://forum.example.com/t/1'], ['n2', false, 'https://groomsoft.example.com/pricing'], ['n3', true, null]]);
  assert.ok(m.adjustments.some((a) => /3 cited note ids do not exist/.test(a)));
  assert.equal(m.hypothesis_version, 2);
  assert.match(m.standing, /recommendation, not a result/);
});

test('"go" is not allowed while nothing sourced shows the problem is real', () => {
  const answers = QUESTIONS.map((q) => answer(q.key, q.key === 'problem' ? { state: 'answered', notes: ['n3'] } : {}));
  const guessed = cleanMemo(draft({ answers: answers.map((a) => (a.key === 'problem' ? { ...a, notes: [] } : a)) } as any), { hypothesis: { version: 1 }, notes: [...NOTES] as any });
  assert.equal(guessed.recommendation, 'reshape');
  assert.ok(guessed.adjustments.some((a) => /lowered from go to reshape/.test(a)));
  assert.equal(cleanMemo(draft(), { hypothesis: { version: 1 }, notes: [...NOTES] as any }).recommendation, 'go');
  assert.equal(cleanMemo(draft({ recommendation: 'kill' }), { hypothesis: { version: 1 }, notes: [...NOTES] as any }).recommendation, 'kill');
});

test('the memo is written once per hypothesis, from the same notes the screen cited, and the model is told the panel is not evidence', async () => {
  const id = await scoredTest();
  const ctx = await stageCtx(id);
  const model = scripted([draft()]);
  const first = await writeMemo(ctx, ctx.hypothesis!, { generateJson: model.generateJson });
  assert.equal(first.written, true);
  const input = model.asked[0].input;
  assert.equal(model.asked[0].playbook, 'memo');
  assert.deepEqual(input.research_notes.map((n: any) => n.id), ['n1', 'n2', 'n3']);
  assert.equal(input.desk_score.score_0_to_100, 55);
  assert.equal(input.desk_score.factors.length, 4);
  assert.deepEqual(input.questions.map((q: any) => q.key), QUESTIONS.map((q) => q.key));
  assert.equal(input.synthetic_panel, null, 'no panel was asked');

  const again = await writeMemo(ctx, ctx.hypothesis!, { generateJson: scripted([]).generateJson });
  assert.equal(again.written, false);
  assert.deepEqual(again.memo, first.memo);
  assert.deepEqual(await getMemo(id), first.memo);
  assert.match(memoSentence(first.memo), /^Memo: Go\. Go: one groomer.*\(0 of 7 questions answered, 7 partly, 0 open\.\)$/);
});

test('two attempts at once keep one memo', async () => {
  const id = await scoredTest();
  const wait = barrier(2);
  const gen = (headline: string) => (async () => (await wait(), draft({ headline }))) as any;
  const [a, b] = await Promise.all([
    writeMemo(await stageCtx(id), (await getActiveHypothesis(id))!, { generateJson: gen('First.') }),
    writeMemo(await stageCtx(id), (await getActiveHypothesis(id))!, { generateJson: gen('Second.') }),
  ]);
  assert.equal([a, b].filter((x) => x.written).length, 1);
  assert.equal(a.memo.headline, b.memo.headline);
  assert.equal((await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM memos WHERE test_id = ?', id))!.n, 1);
});

test('a memo can be written for a test scored before memos existed, charged to the test; not before it is scored', async () => {
  const id = await scoredTest();
  const generateJson = (async (opts: any) => (await opts.ctx.addCost(0.12, 'model'), draft())) as any;
  const made = await memoNow(id, { generateJson });
  assert.equal(made!.written, true);
  assert.equal(Number((await getTest(id))!.spent_usd), 0.12);

  const unscored = await newTest('hypothesize');
  assert.equal(await memoNow(unscored, { generateJson }), null);
  await run('UPDATE tests SET desk_score = 40 WHERE id = ?', unscored);
  await run('DELETE FROM hypotheses WHERE test_id = ?', unscored);
  assert.equal(await memoNow(unscored, { generateJson }), null);
});

test('the screen writes the memo after the score, and a retry that finds the score still writes it', async () => {
  const id = await newTest('screen');
  await insert('research_notes', { id: newId('n'), test_id: id, ...NOTES[0], created_at: now() });
  const rating = (n: number) => ({ rating: n, reason: 'Because.', notes: ['n1'] });
  const screened = { score: 50, summary: 'Middling.', buyer: rating(12), pain: rating(13), space: rating(12), testable: rating(13) };
  let memos = 0;
  const memo = async () => (memos++, 'Memo: Reshape. Narrow it.');
  // The first attempt stores the score and dies before the memo.
  const dies = makeScreen({ generateJson: scripted([screened]).generateJson, memo: async () => Promise.reject(new Error('the model timed out')) });
  await assert.rejects(dies(await stageCtx(id)), /timed out/);
  assert.equal(Number((await getTest(id))!.desk_score), 50);

  const retry = await makeScreen({ generateJson: scripted([]).generateJson, memo })(await stageCtx(id));
  assert.equal(memos, 1);
  assert.match(retry.summary, /already recorded.*Memo: Reshape\. Narrow it\./);
  assert.equal(retry.next, 'awaiting_capacity');

  // A screen built with a scripted model and no memo writes none.
  const other = await newTest('screen');
  await insert('research_notes', { id: newId('n'), test_id: other, ...NOTES[0], created_at: now() });
  const plain = await makeScreen({ generateJson: scripted([screened]).generateJson })(await stageCtx(other));
  assert.ok(!/Memo:/.test(plain.summary));
});

test('reshaping retires the hypothesis and the next one is written to the memo; only at the desk, only on a reshape memo', async () => {
  const { reshapeTest } = await import('../core/engine');
  const { hypothesizeInput } = await import('../stages/hypothesize');
  const id = await scoredTest();
  await run("UPDATE tests SET stage = 'desk_done', desk_only = 1 WHERE id = ?", id);
  await assert.rejects(reshapeTest(id), /no memo for the hypothesis in force/);

  const ctx = await stageCtx(id);
  await writeMemo(ctx, ctx.hypothesis!, { generateJson: scripted([draft({ recommendation: 'go' })]).generateJson });
  await assert.rejects(reshapeTest(id), /recommendation is "go", not reshape/);

  await run('DELETE FROM memos WHERE test_id = ?', id);
  const reshape = draft({ recommendation: 'reshape', headline: 'Salon managers feel it more.', strongest_version: { customer: 'Managers of grooming salons', offer: 'A no-show deposit page.', why_this_one: 'Three sourced complaints.', differs_from_hypothesis: true, notes: ['n1'] } });
  await writeMemo(ctx, ctx.hypothesis!, { generateJson: scripted([reshape]).generateJson });
  const after = await reshapeTest(id);
  assert.equal(after.stage, 'hypothesize');
  assert.equal(await getActiveHypothesis(id), null, 'the hypothesis in force was retired');
  assert.equal((await one<{ status: string }>('SELECT status FROM hypotheses WHERE test_id = ?', id))!.status, 'pivoted');
  assert.equal((await one<{ n: number }>("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND kind = 'stage' AND status = 'queued'", id))!.n, 1);
  await assert.rejects(reshapeTest(id), /once it is scored and before it reaches the market; this test is hypothesize/);

  // The hypothesis stage is shown what the memo said.
  const { makeHypothesize } = await import('../stages/hypothesize');
  const model = scripted([{ icp: { summary: 'Managers of grooming salons', titles: ['Salon Manager'], seniorities: ['manager'], industries: ['Pet services'], companySizes: ['1,10'], locations: ['United States'], keywords: [] }, pain: 'No-shows.', offer: 'A deposit page.', angles: [{ name: 'No-shows', pitch: 'Cut no-shows.' }, { name: 'Deposits', pitch: 'Take deposits.' }], success_criteria: 'At least 3 positive replies from 40 sent.', kill_criteria: '0 positive replies after 40 sent.', rationale: 'From the memo.' }]);
  await makeHypothesize({ generateJson: model.generateJson, insightsForTest: async () => [] })(await stageCtx(id));
  assert.deepEqual(
    [model.asked[0].input.reshape_to.customer, model.asked[0].input.reshape_to.the_memo_said],
    ['Managers of grooming salons', 'Salon managers feel it more.'],
  );
  assert.equal((await getActiveHypothesis(id))!.version, 2);
  assert.ok(!('reshape_to' in hypothesizeInput({ idea: 'x', notes: [], learnings: [], earlier: [] })));
});
