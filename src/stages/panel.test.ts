import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, count, getActiveHypothesis, getTest, insert, newId, now, run } from '../db';
import { testMetrics } from '../metrics';
import { interviewSchema, panelRows, panelScore, personasSchema, type InterviewOutput } from '../panel';
import { isTakeoff, recordSignal, signalScore } from '../portfolio';
import type { PanelPersona, StageContext, Test } from '../types';
import { insertHypothesis, type HypothesisDraft } from './hypothesize';
import { makePanel } from './panel';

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

interface Seeded extends StageContext {
  lines: string[];
  costs: number[];
  budget: { left: number };
}

async function seed(opts: { hypothesis?: boolean } = {}): Promise<Seeded> {
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), idea: 'Scheduling software for mobile dog groomers', status: 'active', stage: 'panel', budget_usd: 5, spent_usd: 0, cycle: 0, created_at: now(), updated_at: now() });
  if (opts.hypothesis !== false) await insertHypothesis({ testId: id, parentId: null, draft: draft() });
  await insert('research_notes', { id: newId('n'), test_id: id, kind: 'pain', claim: 'A groomer wrote that no-shows cost her two appointments a week.', source_url: 'https://forum.example.com/t/1', confidence: 'sourced', created_at: now() });
  const lines: string[] = [];
  const costs: number[] = [];
  const budget = { left: 5 };
  return {
    test: (await getTest(id)) as Test,
    hypothesis: await getActiveHypothesis(id),
    runId: 'r_1',
    lines,
    costs,
    budget,
    log: (l) => void lines.push(l),
    addCost: async (usd) => {
      costs.push(usd);
      budget.left -= usd;
    },
    remainingBudgetUsd: async () => budget.left,
  };
}

const NAMES = ['Ana', 'Ben', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo', 'Kim', 'Lou', 'Mo', 'Ned', 'Ola', 'Pia'];
const persona = (name: string): PanelPersona => ({ name, title: 'Owner', company: 'a two-van mobile groomer', context: `${name} runs two vans and takes bookings by text between appointments.` });

const reply = (over: Partial<InterviewOutput> = {}): InterviewOutput => ({
  has_pain: 'no',
  current_solution: 'A paper diary.',
  would_reply: 'no',
  best_angle: null,
  objection_kind: 'already_solved',
  objection: 'The diary works fine.',
  quote: 'I would delete that.',
  ...over,
});

/**
 * A fake model. The persona call returns the next unused names; the interview
 * call answers by persona name (default: a flat no). Charges like the real one.
 */
function model(answers: Record<string, Partial<InterviewOutput> | Error> = {}, opts: { personasReturned?: number } = {}) {
  const calls: any[] = [];
  let inFlight = 0;
  const state = { calls, peak: 0, personaCalls: 0, interviews: [] as string[] };
  const generateJson = (async (o: any) => {
    calls.push(o);
    if (o.playbook === 'panel-personas') {
      state.personaCalls++;
      assert.equal(o.schema, personasSchema);
      await o.ctx.addCost(0.05, 'personas');
      const seated = new Set(o.input.already_on_the_panel.map((p: any) => p.name));
      const fresh = NAMES.filter((n) => !seated.has(n)).slice(0, opts.personasReturned ?? o.input.count);
      return { personas: fresh.map(persona) };
    }
    assert.equal(o.playbook, 'panel-interview');
    assert.equal(o.schema, interviewSchema);
    assert.equal(o.model, 'fast', 'interviews run on the fast model');
    state.peak = Math.max(state.peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    const name = o.input.you.name as string;
    state.interviews.push(name);
    await o.ctx.addCost(0.001, 'interview');
    const a = answers[name];
    if (a instanceof Error) throw a;
    return reply(a);
  }) as any;
  return Object.assign(state, { generateJson });
}

test('asks twelve varied personas one at a time each, stores a row per seat, and writes the score and summary', async () => {
  const ctx = await seed();
  const m = model({
    Ana: { has_pain: 'yes', would_reply: 'yes', best_angle: 'No-shows', objection_kind: 'price', objection: 'Depends what it costs.', quote: 'Two no-shows a week is real money.' },
    Ben: { has_pain: 'yes', would_reply: 'maybe', best_angle: 'No-shows', objection_kind: 'trust', objection: 'I do not know who you are.' },
    Cy: { has_pain: 'somewhat', would_reply: 'maybe', best_angle: 'Route' },
    Dee: { has_pain: 'somewhat' },
  });
  const result = await makePanel({ generateJson: m.generateJson, size: () => 12 })(ctx);

  assert.equal(result.next, 'screen');
  assert.equal(m.personaCalls, 1, 'one call writes all the personas');
  assert.equal(m.interviews.length, 12, 'one interview call per persona');
  assert.ok(m.peak > 1 && m.peak <= 4, `interviews run a few at a time (peak ${m.peak})`);

  const rows = await panelRows(ctx.test.id, ctx.hypothesis!.id);
  assert.deepEqual(rows.map((r) => r.seat), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(new Set(rows.map((r) => JSON.parse(r.persona_json).name)).size, 12);
  const ana = rows.find((r) => JSON.parse(r.persona_json).name === 'Ana')!;
  assert.equal(ana.has_pain, 'yes');
  assert.equal(ana.would_reply, 'yes');
  assert.equal(ana.best_angle, 'No-shows');
  assert.equal(ana.objection, 'Price: Depends what it costs.');
  assert.equal(ana.quote, 'Two no-shows a week is real money.');
  assert.deepEqual(Object.keys(JSON.parse(ana.persona_json)).sort(), ['company', 'context', 'name', 'title']);

  // 2 yes + 2 somewhat pain; 1 yes + 2 maybe reply, of 12.
  // Points: pain 40 + 40 + 20 + 20, reply 60 + 15 + 15 = 210 over 12 seats.
  const expected = Math.round(210 / 12);
  assert.equal(expected, 18);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.panel_score, expected);
  assert.equal(t.panel_score, panelScore(rows));
  assert.match(t.panel_summary!, /^Synthetic panel \(12 made-up members/);
  assert.match(t.panel_summary!, /2 of 12 have the pain and 2 somewhat; 1 of 12 would reply to a cold email and 2 might\./);
  assert.match(t.panel_summary!, /The commonest objection \(10 of 12\): already solved/);
  assert.match(t.panel_summary!, /The angle that landed best: No-shows \(2 of 12\)\./);
  assert.match(result.summary, /Panel score 18 of 100 \(synthetic\)/);
  assert.equal(t.stage, 'panel', 'the stage does not move the test; the engine does');

  // The persona call is grounded in the research and is not shown the pitch; the interview is shown the pitch.
  const personaCall = m.calls.find((c) => c.playbook === 'panel-personas');
  assert.equal(personaCall.input.count, 12);
  assert.equal(personaCall.input.research_notes.length, 1);
  assert.doesNotMatch(JSON.stringify(personaCall.input), /booking page that fills the route|Cut no-shows with deposits/);
  const interview = m.calls.find((c) => c.playbook === 'panel-interview');
  assert.equal(interview.input.the_email.what_it_offers, 'A booking page that fills the route.');
  assert.equal(interview.input.the_email.pitch_angles.length, 2);

  assert.equal(ctx.costs.length, 13, 'every call is charged to the test');
});

test('synthetic answers never enter the metrics, the signal score, takeoff or a verdict', async () => {
  const ctx = await seed();
  // The most flattering panel possible: everyone has the pain and everyone would reply.
  const glowing = Object.fromEntries(NAMES.map((n) => [n, { has_pain: 'yes', would_reply: 'yes', best_angle: 'No-shows', objection_kind: 'none', objection: null } as Partial<InterviewOutput>]));
  await makePanel({ generateJson: model(glowing).generateJson, size: () => 12 })(ctx);
  assert.equal((await getTest(ctx.test.id))!.panel_score, 100);

  const m = await testMetrics(ctx.test.id);
  for (const k of ['sent', 'dryRun', 'replies', 'positive', 'neutral', 'negative', 'signups', 'linkClicks', 'pageViews', 'unsubscribes', 'bounces', 'autoReplies'] as const) assert.equal(m[k], 0, `${k} stays 0`);
  assert.equal(signalScore(m), null);
  assert.equal(isTakeoff(m), false);
  assert.equal(await recordSignal(ctx.test.id, m), false);

  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.signal_score, null);
  assert.equal(t.takeoff_at, null);
  assert.equal(t.verdict, null);
  assert.equal(t.verdict_reason, null);
  assert.equal(t.desk_score, null, 'the panel does not write the desk score either');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ?', ctx.test.id), 0, 'no message is written');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM events WHERE test_id = ?', ctx.test.id), 0, 'no event is written');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ?', ctx.test.id), 0, 'a persona is never a prospect');
});

test('a repeated run asks nobody again', async () => {
  const ctx = await seed();
  await makePanel({ generateJson: model({ Ana: { has_pain: 'yes', would_reply: 'yes' } }).generateJson, size: () => 8 })(ctx);
  const before = (await getTest(ctx.test.id))!;
  const rowsBefore = await panelRows(ctx.test.id, ctx.hypothesis!.id);

  const again = model();
  const result = await makePanel({ generateJson: again.generateJson, size: () => 8 })(ctx);
  assert.equal(result.next, 'screen');
  assert.equal(again.calls.length, 0, 'no model call');
  const after = (await getTest(ctx.test.id))!;
  assert.equal(after.panel_score, before.panel_score);
  assert.equal(after.panel_summary, before.panel_summary);
  assert.deepEqual(await panelRows(ctx.test.id, ctx.hypothesis!.id), rowsBefore);
});

test('a rerun fills only the seats that are missing, with people who are not already seated', async () => {
  const ctx = await seed();
  await makePanel({ generateJson: model().generateJson, size: () => 8 })(ctx);
  await run('DELETE FROM panel_responses WHERE test_id = ? AND seat IN (2, 5)', ctx.test.id);
  const kept = await panelRows(ctx.test.id, ctx.hypothesis!.id);

  // Names still seated are taken; the fake hands out the two that are free again.
  const m = model({ Cy: { has_pain: 'yes', would_reply: 'yes' } });
  await makePanel({ generateJson: m.generateJson, size: () => 8 })(ctx);
  assert.equal(m.personaCalls, 1);
  assert.equal(m.calls[0].input.count, 2, 'personas are asked for the two empty seats only');
  assert.equal(m.calls[0].input.already_on_the_panel.length, 6);
  assert.deepEqual(m.interviews.sort(), ['Cy', 'Fay']);

  const rows = await panelRows(ctx.test.id, ctx.hypothesis!.id);
  assert.deepEqual(rows.map((r) => r.seat), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const k of kept) assert.deepEqual(rows.find((r) => r.seat === k.seat), k, 'answers already stored are untouched');
  assert.equal(new Set(rows.map((r) => JSON.parse(r.persona_json).name)).size, 8);
  assert.equal((await getTest(ctx.test.id))!.panel_score, panelScore(rows));
});

test('two attempts at once leave one row per seat', async () => {
  const ctx = await seed();
  const stage = makePanel({ generateJson: model().generateJson, size: () => 6 });
  const [a, b] = await Promise.all([stage(ctx), stage(ctx)]);
  assert.equal(a.next, 'screen');
  assert.equal(b.next, 'screen');
  const rows = await panelRows(ctx.test.id, ctx.hypothesis!.id);
  assert.deepEqual(rows.map((r) => r.seat), [0, 1, 2, 3, 4, 5]);
  assert.equal((await getTest(ctx.test.id))!.panel_score, panelScore(rows));
});

test('a few failed interviews do not sink the panel; the summary says how many did not answer', async () => {
  const ctx = await seed();
  const m = model({ Ben: new Error('overloaded'), Cy: new Error('overloaded') });
  const result = await makePanel({ generateJson: m.generateJson, size: () => 10 })(ctx);
  assert.equal(result.next, 'screen');
  const rows = await panelRows(ctx.test.id, ctx.hypothesis!.id);
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.map((r) => r.seat), [0, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(result.summary, /2 of 10 seats did not answer/);
  assert.match((await getTest(ctx.test.id))!.panel_summary!, /^Synthetic panel \(8 made-up/);
  assert.ok(ctx.lines.some((l) => /seat 1 was not answered: overloaded/.test(l)));
});

test('when most interviews fail the attempt fails, keeps what it has, and the retry fills the rest', async () => {
  const ctx = await seed();
  const failing = Object.fromEntries(NAMES.slice(3).map((n) => [n, new Error('the model is unavailable')]));
  await assert.rejects(makePanel({ generateJson: model(failing).generateJson, size: () => 8 })(ctx), /the model is unavailable/);
  assert.equal((await panelRows(ctx.test.id, ctx.hypothesis!.id)).length, 3, 'answers that arrived are kept');
  assert.equal((await getTest(ctx.test.id))!.panel_score, null, 'no score from three seats');

  const retry = model();
  const result = await makePanel({ generateJson: retry.generateJson, size: () => 8 })(ctx);
  assert.equal(retry.calls[0].input.count, 5);
  assert.equal(result.next, 'screen');
  assert.equal((await panelRows(ctx.test.id, ctx.hypothesis!.id)).length, 8);
  assert.equal((await getTest(ctx.test.id))!.panel_score, 0);
});

test('respects the budget: with too little left nobody is asked, and the screen goes on without a panel', async () => {
  const ctx = await seed();
  ctx.budget.left = 0.02;
  const m = model();
  const result = await makePanel({ generateJson: m.generateJson, size: () => 12 })(ctx);
  assert.equal(result.next, 'screen');
  assert.equal(m.calls.length, 0);
  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.panel_score, null);
  assert.match(t.panel_summary!, /0 of 12 seats answered \(the budget for this test is nearly spent\)/);
  assert.match(t.panel_summary!, /^Synthetic panel/);
});

test('respects the budget: interviews stop when the money runs out mid-panel', async () => {
  const ctx = await seed();
  ctx.budget.left = 0.157; // the persona call costs 0.05; each interview 0.001, and none starts below 0.0995
  const m = model();
  const result = await makePanel({ generateJson: m.generateJson, size: () => 12, concurrency: 1, minInterviewBudgetUsd: 0.0995 })(ctx);
  assert.equal(result.next, 'screen');
  assert.equal(m.interviews.length, 8, 'the budget allowed eight interviews');
  assert.match(result.summary, /4 seats were not asked: the budget for this test is nearly spent/);
  assert.equal((await getTest(ctx.test.id))!.panel_score, 0);
});

test('with no hypothesis there is nobody to ask about', async () => {
  const ctx = await seed({ hypothesis: false });
  const m = model();
  const result = await makePanel({ generateJson: m.generateJson })(ctx);
  assert.equal(result.next, 'hypothesize');
  assert.equal(m.calls.length, 0);
  assert.equal((await getTest(ctx.test.id))!.panel_summary, null);
});

test('a new hypothesis gets its own panel; the old answers stay with the old hypothesis', async () => {
  const ctx = await seed();
  await makePanel({ generateJson: model().generateJson, size: () => 6 })(ctx);
  await run("UPDATE hypotheses SET status = 'pivoted' WHERE test_id = ?", ctx.test.id);
  const next = await insertHypothesis({ testId: ctx.test.id, parentId: ctx.hypothesis!.id, draft: draft({ pain: 'Empty chairs midweek.' }) });

  const m = model(Object.fromEntries(NAMES.map((n) => [n, { has_pain: 'yes' } as Partial<InterviewOutput>])));
  await makePanel({ generateJson: m.generateJson, size: () => 6 })(ctx);
  assert.equal(m.calls[0].input.count, 6);
  assert.equal(m.calls[0].input.pain_the_hypothesis_claims, 'Empty chairs midweek.');
  assert.equal((await panelRows(ctx.test.id, next.id)).length, 6);
  assert.equal((await panelRows(ctx.test.id, ctx.hypothesis!.id)).length, 6);
  assert.equal((await getTest(ctx.test.id))!.panel_score, 40, 'the score on the test is the active hypothesis\'s panel');
  assert.equal((await all('SELECT id FROM panel_responses WHERE test_id = ?', ctx.test.id)).length, 12);
});

test('fewer usable personas than seats: the panel is scored on those who answered', async () => {
  const ctx = await seed();
  const m = model({}, { personasReturned: 7 });
  const result = await makePanel({ generateJson: m.generateJson, size: () => 12 })(ctx);
  assert.equal(m.interviews.length, 7);
  assert.match(result.summary, /5 of 12 seats did not answer/);
  assert.ok(ctx.lines.some((l) => /asked for 12 personas, got 7/.test(l)));
});
