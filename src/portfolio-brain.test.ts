import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, insert, newId, now, one, run } from './db';
import { claim, enqueue } from './jobs';
import { BRAIN_KIND, brainSchema, runBrainJob, thinkAcrossTests, type BrainOutput } from './portfolio-brain';
import { storeBrief } from './research/brief';
import { BASIS_LABEL, insightsForTest } from './research/insights';
import type { Test } from './types';

after(closeDb);

/** Each test file runs on its own database, but tests here share one: give each its own workspace. */
async function workspace(): Promise<string> {
  const id = newId('ws');
  await insert('workspaces', { id, name: id, created_at: now() });
  return id;
}

async function makeTest(ws: string, idea: string, opts: { sent?: number; positive?: number; panel?: boolean } = {}): Promise<Test> {
  const id = newId('t');
  const t = now();
  await insert('tests', { id, workspace_id: ws, slug: newId('s'), idea, status: 'active', stage: 'awaiting_capacity', budget_usd: 5, spent_usd: 1, cycle: 0, desk_score: 55, created_at: t, updated_at: t });
  const h = newId('h');
  const icp = { summary: 'Ops managers at 50-200 person logistics firms', titles: ['Ops Manager'], seniorities: [], industries: [], companySizes: ['51,200'], locations: ['United States'], keywords: [] };
  await insert('hypotheses', { id: h, test_id: id, parent_id: null, version: 1, status: 'active', icp_json: JSON.stringify(icp), pain: 'Weekly reports by hand', offer: 'Automated reports', angles_json: JSON.stringify([{ name: 'Time', pitch: 'Save Mondays' }, { name: 'Errors', pitch: 'No mistakes' }]), success_criteria: '3 of 40', kill_criteria: '0 of 40', rationale: 'r', created_at: t });
  const v = newId('v');
  await insert('variants', { id: v, test_id: id, hypothesis_id: h, label: 'Time', angle: 'Save Mondays', subject: 's', body: 'b', created_at: t });
  for (let i = 0; i < (opts.sent ?? 0); i++) {
    const p = newId('p');
    await insert('prospects', { id: p, test_id: id, source: 'x', source_id: p, created_at: t });
    await insert('messages', { id: newId('m'), test_id: id, variant_id: v, prospect_id: p, direction: 'out', body: 'hi', status: 'sent', sent_at: t, created_at: t });
    if (i < (opts.positive ?? 0)) await insert('messages', { id: newId('m'), test_id: id, prospect_id: p, direction: 'in', body: 'yes please', status: 'received', classification: 'positive', external_id: newId('x'), created_at: t });
  }
  if (opts.panel) {
    for (let seat = 0; seat < 6; seat++) {
      await insert('panel_responses', { id: newId('pr'), test_id: id, hypothesis_id: h, seat, persona_json: '{}', has_pain: 'yes', would_reply: seat < 4 ? 'yes' : 'no', best_angle: 'Time', objection: null, quote: `q${seat}`, created_at: t });
    }
  }
  await storeBrief({
    testId: id, hypothesisId: null, passKey: 'first', costUsd: 0,
    brief: { summary: 'Reporting is crowded.', facts: [], gaps: ['No price for Acme.'], contradictions: [], segments: [{ name: 'Logistics ops managers', who: 'Ops', pain: 'Reports', evidence_for: [], evidence_against: [], how_to_reach: 'Title', alternatives_today: 'Sheets', strength: 'moderate', sourced_evidence: 2 }], lines: [], adjustments: [] },
  });
  return (await one<Test>('SELECT * FROM tests WHERE id = ?', id))!;
}

const output = (over: Partial<BrainOutput> = {}): BrainOutput => ({
  memo: { real_evidence: 'Model text about real evidence.', desk_research: 'Logistics ops managers recur.', synthetic_panels: 'Panels liked the time angle.', where_to_go_next: 'Test the ops segment.' },
  insights: [
    { kind: 'segment', basis: 'desk', title: 'Logistics ops managers recur', detail: 'Both T1 and T2 found them.', tests: ['T1', 'T2'] },
    { kind: 'angle', basis: 'real', title: 'The time angle got replies', detail: 'T1 got positive replies.', tests: ['T1'] },
    { kind: 'angle', basis: 'real', title: 'Claimed real on a test with no sends', detail: 'T2.', tests: ['T2'] },
    { kind: 'angle', basis: 'synthetic', title: 'Panels liked time', detail: 'T2 panel.', tests: ['T2'] },
    { kind: 'duplicate', basis: 'desk', title: 'Only one test', detail: 'T1.', tests: ['T1'] },
    { kind: 'competitor', basis: 'desk', title: 'Unknown test', detail: 'T9.', tests: ['T9'] },
  ],
  next_tests: [{ title: 'Reports for freight brokers', idea: 'Automated weekly reports for ops managers at freight brokers.', why: 'T1 and T2 point there.', basis: 'desk', tests: ['T1', 'T2'] }],
  ...over,
});

function fakeModel(out: BrainOutput | (() => BrainOutput)) {
  const calls: any[] = [];
  const fn = (async (opts: any) => {
    calls.push(opts);
    await opts.ctx.addCost(0.12, 'model');
    return typeof out === 'function' ? out() : out;
  }) as any;
  return { calls, fn };
}

test('the brain reads every test with real, desk and synthetic evidence apart, and writes a memo and insights under the rules', async () => {
  const ws = await workspace();
  const sender = await makeTest(ws, 'Automated weekly reporting for logistics operations', { sent: 20, positive: 2 });
  const quiet = await makeTest(ws, 'Automated weekly reporting for freight operations', { panel: true });
  // T1 is the most recently updated.
  await run('UPDATE tests SET updated_at = ? WHERE id = ?', '2030-01-01T00:00:00.000Z', sender.id);
  const model = fakeModel(output());
  const r = await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn });

  assert.equal(r.status, 'written');
  assert.equal(r.testsRead, 2);
  assert.equal(r.costUsd, 0.12);
  const input = model.calls[0].input;
  assert.equal(model.calls[0].playbook, 'brain');
  assert.equal(model.calls[0].schema, brainSchema);
  const [t1, t2] = input.tests;
  assert.equal(t1.ref, 'T1');
  assert.match(t1.real_evidence.numbers, /^20 sent, 2 replies \(2 positive/);
  assert.deepEqual(t1.real_evidence.by_angle, [{ angle: 'Time', sent: 20, replies: 2, positive: 2, signups: 0 }]);
  assert.equal(t1.synthetic_panel, null);
  assert.equal(t2.real_evidence, null, 'no real email sent: no real evidence');
  assert.equal(t2.synthetic_panel.label, BASIS_LABEL.synthetic);
  assert.deepEqual(t2.synthetic_panel.would_reply, { yes: 4, maybe: 0, no: 2 });
  assert.equal(t2.desk.research_brief.segments[0].name, 'Logistics ops managers');
  assert.deepEqual(input.counts, { tests: 2, with_real_sends: 1, with_a_synthetic_panel: 1, with_a_research_brief: 2, concluded: 0 });

  const rows = await all<any>('SELECT * FROM portfolio_insights WHERE memo_id = ? ORDER BY created_at, id', r.memoId);
  const titles = rows.map((x) => x.title);
  assert.ok(titles.includes('The time angle got replies'));
  assert.ok(!titles.includes('Claimed real on a test with no sends'), 'a "real" insight on a test that sent nothing is dropped');
  assert.ok(!titles.includes('Only one test'), 'a duplicate needs two tests');
  assert.ok(!titles.includes('Unknown test'));
  const real = rows.find((x) => x.basis === 'real');
  assert.match(real.numbers, new RegExp(`^${sender.slug}: 20 sent, 2 replies`), 'the numbers of a real insight are written by code');
  assert.equal(rows.find((x) => x.kind === 'segment').numbers, null);
  assert.equal(rows.find((x) => x.kind === 'next_test').candidate_id, null, 'no candidate is filed unless asked');
  const linked = await all<any>('SELECT test_id FROM portfolio_insight_tests WHERE insight_id = ? ORDER BY test_id', rows.find((x) => x.kind === 'segment').id);
  assert.deepEqual(linked.map((l) => l.test_id).sort(), [sender.id, quiet.id].sort());

  const memo = (await one<any>('SELECT * FROM portfolio_memos WHERE id = ?', r.memoId))!;
  assert.equal(memo.tests_with_real_evidence, 1);
  assert.equal(memo.cost_usd, 0.12);
  const sections = ['Real market evidence', 'Desk research (not market evidence)', 'Synthetic panels (made-up respondents played by a model; not market evidence)', 'Where to go next'];
  let at = -1;
  for (const s of sections) {
    const i = memo.memo.indexOf(s);
    assert.ok(i > at, `section "${s}" in order`);
    at = i;
  }
  const synthetic = memo.memo.slice(memo.memo.indexOf(sections[2]), memo.memo.indexOf(sections[3]));
  assert.match(synthetic, /Panels liked time/);
  const realPart = memo.memo.slice(0, memo.memo.indexOf(sections[1]));
  assert.ok(!/Panels liked/.test(realPart), 'nothing synthetic in the real section');
  assert.match(memo.memo, /Suggested next tests:\n- Reports for freight brokers/);
});

test('with no real email sent anywhere, the real-evidence section says there is none, whatever the model wrote', async () => {
  const ws = await workspace();
  await makeTest(ws, 'Idea one', { panel: true });
  const model = fakeModel(output({ insights: [], next_tests: [] }));
  const r = await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn });
  const memo = (await one<any>('SELECT memo FROM portfolio_memos WHERE id = ?', r.memoId))!.memo;
  assert.match(memo, /Real market evidence\nNo test has sent a real email yet, so there is no market evidence/);
  assert.ok(!memo.includes('Model text about real evidence.'));
});

test('an unchanged portfolio is not read again; a changed one waits for the interval unless forced', async () => {
  const ws = await workspace();
  const t = await makeTest(ws, 'Idea for repeat');
  const model = fakeModel(output({ insights: [], next_tests: [] }));
  assert.equal((await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn })).status, 'written');
  const same = await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn, force: true });
  assert.equal(same.status, 'unchanged');
  assert.equal(model.calls.length, 1, 'nothing changed: no model call, even when forced');

  await run('UPDATE tests SET desk_score = 80 WHERE id = ?', t.id);
  const soon = await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn });
  assert.equal(soon.status, 'too_soon');
  assert.equal(model.calls.length, 1);
  assert.equal((await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn, force: true })).status, 'written');
  assert.equal(model.calls.length, 2);
  assert.equal((await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn, now: () => Date.now() + 4 * 3_600_000 })).status, 'unchanged');
});

test('the daily spend cap stops a run before the model is called', async () => {
  const ws = await workspace();
  const t = await makeTest(ws, 'Idea for the cap');
  const model = fakeModel(output({ insights: [], next_tests: [] }));
  await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn });
  await run('UPDATE tests SET desk_score = 10 WHERE id = ?', t.id);
  const r = await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn, force: true, maxDailyUsd: 0.1 });
  assert.equal(r.status, 'over_budget');
  assert.equal(model.calls.length, 1);
});

test('no tests: nothing to do', async () => {
  const r = await thinkAcrossTests({ workspaceId: await workspace(), generateJson: (async () => assert.fail('no call')) as any });
  assert.equal(r.status, 'no_tests');
});

test('when asked, suggested next tests are filed as idea candidates from the brain, once', async () => {
  const ws = await workspace();
  const a = await makeTest(ws, 'Reporting A');
  await makeTest(ws, 'Reporting B');
  const model = fakeModel(output());
  const r = await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn, fileCandidates: true });
  assert.equal(r.candidates, 1);
  const c = (await one<any>('SELECT * FROM idea_candidates WHERE workspace_id = ?', ws))!;
  assert.equal(c.source, 'brain');
  assert.equal(c.dedupe_key, 'reports-for-freight-brokers');
  assert.match(c.idea, /freight brokers/);
  const evidence = JSON.parse(c.evidence_json);
  assert.ok(evidence.every((e: any) => e.kind === 'brain'));
  assert.match(evidence[0].text, /portfolio brain \(a model reading across tests, not a person\)/);
  assert.match(evidence[1].text, /Desk research only/);
  const row = (await one<any>("SELECT * FROM portfolio_insights WHERE memo_id = ? AND kind = 'next_test'", r.memoId))!;
  assert.equal(row.candidate_id, c.id);

  await run('UPDATE tests SET desk_score = 1 WHERE id = ?', a.id);
  await thinkAcrossTests({ workspaceId: ws, generateJson: model.fn, fileCandidates: true, force: true });
  assert.equal((await all('SELECT id FROM idea_candidates WHERE workspace_id = ?', ws)).length, 1, 'the same suggestion is one candidate');
});

test('a test is given the insights that matter to it, its own first, each labelled with its tests and its kind of evidence', async () => {
  const ws = await workspace();
  const sender = await makeTest(ws, 'Automated weekly reporting for logistics operations', { sent: 20, positive: 2 });
  const other = await makeTest(ws, 'Automated weekly reporting for freight operations');
  await run('UPDATE tests SET updated_at = ? WHERE id = ?', '2030-01-01T00:00:00.000Z', sender.id);
  await thinkAcrossTests({ workspaceId: ws, generateJson: fakeModel(output()).fn });

  const mine = await insightsForTest(other);
  assert.ok(mine.length > 0 && mine.length <= 6);
  assert.ok(mine.every((i) => i.kind !== 'next_test'));
  const real = mine.find((i) => i.evidence === BASIS_LABEL.real)!;
  assert.match(real.numbers!, /20 sent/);
  assert.deepEqual(real.from_tests.map((f) => f.this_test), [false]);
  const synthetic = mine.find((i) => i.evidence === BASIS_LABEL.synthetic)!;
  assert.equal(synthetic.numbers, null);
  assert.match(synthetic.evidence, /not market evidence/);
  assert.ok(mine.findIndex((i) => i.from_tests.some((f) => f.this_test)) === 0, 'its own insights come first');

  const stranger = await makeTest(await workspace(), 'Something else entirely');
  assert.deepEqual(await insightsForTest(stranger), [], 'another workspace sees nothing');
});

test('the brain job runs every workspace, completes, and queues itself again', async () => {
  await enqueue({ kind: BRAIN_KIND });
  const job = (await claim('w1'))!;
  assert.equal(job.kind, BRAIN_KIND);
  // Every test here already has a memo for its current state or is fine to skip; with no model it must not be called.
  const before = await all('SELECT id FROM portfolio_memos');
  process.env.PIVOT_BRAIN_DAILY_USD = '0';
  try {
    await runBrainJob(job, 'w1');
  } finally {
    delete process.env.PIVOT_BRAIN_DAILY_USD;
  }
  assert.equal((await all('SELECT id FROM portfolio_memos')).length, before.length);
  assert.equal((await one<any>('SELECT status FROM jobs WHERE id = ?', job.id))!.status, 'done');
  const next = (await one<any>("SELECT * FROM jobs WHERE kind = ? AND status = 'queued'", BRAIN_KIND))!;
  assert.ok(Date.parse(next.run_at) > Date.now() + 2 * 3_600_000);
});
