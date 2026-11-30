import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeDb, getActiveHypothesis, getTest, insert, newId, now, run } from '../db';
import type { NoteKind, StageContext, Test } from '../types';
import { insertHypothesis, type HypothesisDraft } from './hypothesize';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config';
import { readPanel } from '../panel';
import { PAIN_CAP_UNSOURCED, TESTABLE_CAP_ABROAD, deskScore, makeScreen, panelForScreen, reasonPrefix, screenInput, screenSchema, type ScreenOutput } from './screen';

after(closeDb);

const draft = (over: Partial<HypothesisDraft> = {}): HypothesisDraft => ({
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

type NoteSeed = [kind: NoteKind, claim: string, url: string | null];
const NOTES: NoteSeed[] = [
  ['pain', 'A groomer wrote that no-shows cost her two appointments a week.', 'https://forum.example.com/t/1'],
  ['competitor', 'GroomSoft charges $59 a month per van.', 'https://groomsoft.example.com/pricing'],
  ['buyer', 'Guess: the owner-operator buys the software.', null],
  ['pain', 'Guess: routing between stops wastes fuel.', null],
];

async function seed(opts: { notes?: NoteSeed[]; hypothesis?: HypothesisDraft | null } = {}): Promise<StageContext & { lines: string[] }> {
  const t = Date.now();
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), idea: 'Scheduling software for mobile dog groomers', status: 'active', stage: 'screen', budget_usd: 5, spent_usd: 0, cycle: 0, created_at: now(), updated_at: now() });
  if (opts.hypothesis !== null) await insertHypothesis({ testId: id, parentId: null, draft: opts.hypothesis ?? draft() });
  for (const [i, [kind, claim, url]] of (opts.notes ?? NOTES).entries())
    await insert('research_notes', { id: newId('n'), test_id: id, kind, claim, source_url: url, confidence: url ? 'sourced' : 'guess', created_at: new Date(t + i).toISOString() });
  const lines: string[] = [];
  return { test: (await getTest(id)) as Test, hypothesis: await getActiveHypothesis(id), runId: 'r_1', lines, log: (l) => void lines.push(l), addCost: async () => {}, remainingBudgetUsd: async () => 5 };
}

const output = (over: Partial<ScreenOutput> = {}): ScreenOutput => ({
  buyer: { rating: 14, reason: 'Owners are easy to list, but that they buy is a guess.', notes: ['n3'] },
  pain: { rating: 15, reason: 'One groomer described no-shows in her own words.', notes: ['n1'] },
  space: { rating: 12, reason: 'One named competitor at $59 a month.', notes: ['n2'] },
  testable: { rating: 18, reason: 'A two-sentence offer an owner can answer alone.', notes: [] },
  score: 59,
  summary: 'A groomer states the pain in her own words. Only one buyer was heard from.',
  ...over,
});

const model = (answers: unknown[]) => {
  const asked: any[] = [];
  return {
    asked,
    generateJson: (async (opts: any) => {
      asked.push(opts);
      if (!answers.length) assert.fail('the model was called more often than expected');
      return answers.shift();
    }) as any,
  };
};

test('scores the idea, stores the score and its reasons on the test, and waits for capacity', async () => {
  const ctx = await seed();
  const m = model([output()]);
  const result = await makeScreen({ generateJson: m.generateJson })(ctx);

  assert.equal(result.next, 'awaiting_capacity');
  assert.match(result.summary, /Desk score 59 of 100 \(buyer 14, pain 15, space 12, testable 18\)/);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, 59);
  assert.ok(t.desk_score_reason!.startsWith('Hypothesis v1. A groomer states the pain'));
  assert.match(t.desk_score_reason!, /Pain 15\/25: One groomer described no-shows in her own words\. \[n1\]/);
  assert.match(t.desk_score_reason!, /Notes: .*n1 https:\/\/forum\.example\.com\/t\/1/, 'the reason names the pages it leans on');
  assert.match(t.desk_score_reason!, /n3 \(guess\)/);
  assert.equal(t.stage, 'screen', 'the stage does not move the test; the engine does');

  assert.equal(m.asked.length, 1, 'one model call');
  assert.equal(m.asked[0].playbook, 'screen');
  assert.equal(m.asked[0].schema, screenSchema);
  const input = m.asked[0].input;
  assert.equal(input.idea, ctx.test.idea);
  assert.equal(input.hypothesis.pain, 'Double bookings and no-shows.');
  assert.deepEqual(input.research_notes.map((n: any) => [n.id, n.confidence]), [['n1', 'sourced'], ['n2', 'sourced'], ['n3', 'guess'], ['n4', 'guess']]);
  assert.deepEqual(input.note_counts, { total: 4, sourced: 2, guesses: 2, sourced_pain: 1, sourced_buyer: 0, competitors: 1 });
});

test('the score is the sum of the ratings, whatever total the model states', async () => {
  const ctx = await seed();
  await makeScreen({ generateJson: model([output({ score: 92 })]).generateJson })(ctx);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, 59);
  assert.match(t.desk_score_reason!, /the model stated 92; the sum of its ratings is 59/);
  assert.ok(ctx.lines.some((l) => /stated 92/.test(l)));
});

test('pain that no sourced note supports is capped, and invented note ids are dropped', async () => {
  const ctx = await seed();
  const out = output({
    pain: { rating: 22, reason: 'Routing obviously hurts.', notes: ['n4', 'n99'] },
    buyer: { rating: 20, reason: 'Clear.', notes: ['N3', 'https://made-up.example.com'] },
  });
  await makeScreen({ generateJson: model([out]).generateJson })(ctx);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, 20 + PAIN_CAP_UNSOURCED + 12 + 18);
  assert.match(t.desk_score_reason!, new RegExp(`Pain ${PAIN_CAP_UNSOURCED}/25`));
  assert.match(t.desk_score_reason!, /pain lowered from 22 to 8: no sourced note supports it/);
  assert.match(t.desk_score_reason!, /2 cited note ids do not exist and were dropped/);
  assert.doesNotMatch(t.desk_score_reason!, /n99|made-up/);
  assert.match(t.desk_score_reason!, /Buyer 20\/25: Clear\. \[n3\]/, 'an id is matched whatever its case');

  // A sourced note of another kind does not carry the pain either way: only cited, sourced notes count.
  const uncited = deskScore(output({ pain: { rating: 22, reason: 'x', notes: [] } }), { hypothesis: ctx.hypothesis!, notes: [{ kind: 'pain', claim: 'c', confidence: 'sourced', source_url: 'https://a.com' }] });
  assert.equal(uncited.ratings.pain, PAIN_CAP_UNSOURCED);
});

test('a customer outside the United States is capped on testability, because outreach there is held', async () => {
  const ctx = await seed({ hypothesis: draft({ icp: { ...draft().icp, locations: ['Germany'] } }) });
  await makeScreen({ generateJson: model([output()]).generateJson })(ctx);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, 14 + 15 + 12 + TESTABLE_CAP_ABROAD);
  assert.match(t.desk_score_reason!, /outreach outside the United States is held/);
});

test('ratings are held to 0-25 and the score to 0-100', () => {
  const hypothesis = { version: 3, icp: draft().icp };
  const notes = [{ kind: 'pain' as const, claim: 'c', confidence: 'sourced' as const, source_url: 'https://a.com' }];
  const wild = deskScore(
    output({ buyer: { rating: 400, reason: 'r', notes: [] }, pain: { rating: 99, reason: 'r', notes: ['n1'] }, space: { rating: -5, reason: 'r', notes: [] }, testable: { rating: Number.NaN, reason: 'r', notes: [] } }),
    { hypothesis, notes },
  );
  assert.deepEqual(wild.ratings, { buyer: 25, pain: 25, space: 0, testable: 0 });
  assert.equal(wild.score, 50);
  assert.ok(wild.reason.startsWith(reasonPrefix(3)));
  const long = deskScore(output({ summary: 'x'.repeat(9000) }), { hypothesis, notes });
  assert.ok(long.reason.length <= 3100, 'the stored reason is bounded');
});

test('a repeated run asks nothing and keeps the score already written for this hypothesis', async () => {
  const ctx = await seed();
  await makeScreen({ generateJson: model([output()]).generateJson })(ctx);
  const before = (await getTest(ctx.test.id))!;

  // ctx.test is stale (no score on it): the stage asks the database.
  const again = await makeScreen({ generateJson: model([]).generateJson })(ctx);
  assert.equal(again.next, 'awaiting_capacity');
  assert.match(again.summary, /59 of 100 was already recorded for hypothesis v1/);
  const after = (await getTest(ctx.test.id))!;
  assert.equal(after.desk_score, before.desk_score);
  assert.equal(after.desk_score_reason, before.desk_score_reason);
});

test('two attempts at once write one score', async () => {
  const ctx = await seed();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const answers = [output(), output({ buyer: { rating: 2, reason: 'Different.', notes: [] } })];
  let waiting = 0;
  const stage = makeScreen({
    generateJson: (async () => {
      const mine = answers[waiting];
      if (++waiting === 2) release();
      await gate;
      return mine;
    }) as any,
  });
  const [a, b] = await Promise.all([stage(ctx), stage(ctx)]);
  assert.equal(a.next, 'awaiting_capacity');
  assert.equal(b.next, 'awaiting_capacity');
  const t = (await getTest(ctx.test.id))!;
  const stated = [a, b].map((r) => Number(/Desk score (\d+)/.exec(r.summary)![1]));
  assert.deepEqual(stated, [t.desk_score, t.desk_score], 'both attempts report the score that was stored');
});

test('a new hypothesis version is scored again', async () => {
  const ctx = await seed();
  await makeScreen({ generateJson: model([output()]).generateJson })(ctx);
  await run("UPDATE hypotheses SET status = 'pivoted' WHERE test_id = ?", ctx.test.id);
  await insertHypothesis({ testId: ctx.test.id, parentId: ctx.hypothesis!.id, draft: draft({ pain: 'Empty chairs midweek.' }) });
  const m = model([output({ buyer: { rating: 5, reason: 'Unclear who buys.', notes: [] } })]);
  await makeScreen({ generateJson: m.generateJson })(ctx);
  assert.equal(m.asked.length, 1);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, 50);
  assert.ok(t.desk_score_reason!.startsWith('Hypothesis v2.'));
});

test('with no hypothesis there is nothing to score', async () => {
  const ctx = await seed({ hypothesis: null });
  const result = await makeScreen({ generateJson: model([]).generateJson })(ctx);
  assert.equal(result.next, 'hypothesize');
  assert.equal((await getTest(ctx.test.id))!.desk_score, null);
});

test('screenInput tells the model the rules Pivot will apply', () => {
  const input = screenInput({ idea: 'x', hypothesis: { ...draft(), version: 1 }, notes: [] });
  assert.deepEqual(input.rules, { factor_max: 25, pain_cap_without_a_sourced_note: PAIN_CAP_UNSOURCED, testable_cap_outside_the_united_states: TESTABLE_CAP_ABROAD });
  assert.equal(input.note_counts.total, 0);
  assert.equal(screenSchema.safeParse(output()).success, true);
  assert.equal(screenSchema.safeParse({ ...output(), pain: { rating: 10, reason: '', notes: [] } }).success, false);
});

// ---------------------------------------------------------------------------
// The synthetic panel as an input

async function seatPanel(ctx: StageContext, answers: [has_pain: string, would_reply: string, objection: string | null][]): Promise<void> {
  for (const [seat, [has_pain, would_reply, objection]] of answers.entries())
    await insert('panel_responses', { id: newId('pr'), test_id: ctx.test.id, hypothesis_id: ctx.hypothesis!.id, seat, persona_json: JSON.stringify({ name: `P${seat}`, title: 'Owner', company: 'a groomer', context: 'c' }), has_pain, would_reply, best_angle: has_pain === 'yes' ? 'No-shows' : null, objection, quote: 'q', created_at: now() });
}

test('the panel is passed to the screen as one input, labelled synthetic, with its counts', async () => {
  const ctx = await seed();
  await seatPanel(ctx, [
    ['yes', 'yes', null],
    ['yes', 'maybe', 'Price: too dear.'],
    ['somewhat', 'no', 'Already solved: a diary.'],
    ['no', 'no', 'Already solved: my app.'],
    ['no', 'no', 'No need: never happens.'],
    ['no', 'no', 'No trust in a stranger: I delete these.'],
  ]);
  const m = model([output()]);
  const result = await makeScreen({ generateJson: m.generateJson })(ctx);
  assert.equal(result.next, 'awaiting_capacity');

  const p = m.asked[0].input.synthetic_panel;
  assert.match(p.what_this_is, /^Synthetic: made-up respondents played by a model/);
  assert.match(p.what_this_is, /Weigh it below every sourced note/);
  assert.equal(p.seats, 6);
  assert.deepEqual(p.has_pain, { yes: 2, somewhat: 1, no: 3 });
  assert.deepEqual(p.would_reply_to_a_cold_email, { yes: 1, maybe: 1, no: 4 });
  assert.equal(p.panel_score_0_to_100, 29);
  assert.deepEqual(p.top_objections[0], { kind: 'Already solved', seats: 2, example: 'a diary.' });
  assert.deepEqual(p.angle_that_landed_best, { angle: 'No-shows', seats: 2 });
  assert.match(p.summary, /^Synthetic panel \(6 made-up/);
  // The notes are still there, apart from the panel: it is not one of them.
  assert.equal(m.asked[0].input.research_notes.length, 4);
  assert.ok(!JSON.stringify(m.asked[0].input.research_notes).includes('Synthetic'));
});

test('without a panel the screen is asked exactly as before', async () => {
  const ctx = await seed();
  const m = model([output()]);
  await makeScreen({ generateJson: m.generateJson })(ctx);
  assert.equal(m.asked[0].input.synthetic_panel, null);
  assert.equal(panelForScreen(null), null);
  assert.equal(screenInput({ idea: 'x', hypothesis: { ...draft(), version: 1 }, notes: [] }).synthetic_panel, null);
});

test('a glowing panel cannot lift guessed pain past the cap, and cannot be cited as a note', async () => {
  const ctx = await seed();
  await seatPanel(ctx, Array.from({ length: 12 }, (): [string, string, null] => ['yes', 'yes', null]));
  assert.equal((await readPanel(ctx.test.id, ctx.hypothesis!.id))!.score, 100);
  // The model, swayed by the panel, rates the pain 24 on a guess and cites the panel as if it were a source.
  const swayed = output({ pain: { rating: 24, reason: 'The synthetic panel all has it.', notes: ['n4', 'synthetic_panel', 'panel'] } });
  await makeScreen({ generateJson: model([swayed]).generateJson })(ctx);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, 14 + PAIN_CAP_UNSOURCED + 12 + 18);
  assert.match(t.desk_score_reason!, /pain lowered from 24 to 8: no sourced note supports it/);
  assert.match(t.desk_score_reason!, /2 cited note ids do not exist and were dropped/);
  assert.equal(t.signal_score, null);
  assert.equal(t.verdict, null);
});

test('only the active hypothesis\'s panel is shown to the screen', async () => {
  const ctx = await seed();
  await seatPanel(ctx, [['yes', 'yes', null]]);
  await run("UPDATE hypotheses SET status = 'pivoted' WHERE test_id = ?", ctx.test.id);
  await insertHypothesis({ testId: ctx.test.id, parentId: ctx.hypothesis!.id, draft: draft({ pain: 'Empty chairs midweek.' }) });
  const m = model([output()]);
  await makeScreen({ generateJson: m.generateJson })(ctx);
  assert.equal(m.asked[0].input.synthetic_panel, null, 'the old version\'s panel says nothing about the new one');
});

test('the screen playbook ranks sourced notes above the synthetic panel', () => {
  const text = readFileSync(join(ROOT, 'playbooks', 'screen.md'), 'utf8');
  assert.match(text, /## The synthetic panel/);
  assert.match(text, /A sourced note always outweighs the panel/);
  assert.match(text, /The panel never raises `pain`/);
  assert.match(text, /Never list it in `notes`/);
});
