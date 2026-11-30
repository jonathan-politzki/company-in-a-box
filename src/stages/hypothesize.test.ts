import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getActiveHypothesis, getTest, insert, newId, now, run } from '../db';
import type { HypothesisRow, StageContext, Test } from '../types';
import { hypothesisDraftSchema, hypothesizeInput, insertHypothesis, makeHypothesize, normalizeIcp, notesForModel, type HypothesisDraft } from './hypothesize';

after(closeDb);

async function makeCtx(): Promise<StageContext & { lines: string[] }> {
  const t = now();
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), idea: 'Scheduling software for mobile dog groomers', status: 'active', stage: 'hypothesize', budget_usd: 5, spent_usd: 0, cycle: 0, created_at: t, updated_at: t });
  const lines: string[] = [];
  return { test: (await getTest(id)) as Test, hypothesis: null, runId: 'r_1', lines, log: (l) => void lines.push(l), addCost: async () => {}, remainingBudgetUsd: async () => 5 };
}

const draft = (over: Partial<HypothesisDraft> = {}): HypothesisDraft => ({
  icp: { summary: 'Owners of mobile grooming vans', titles: ['Owner', ' Founder '], seniorities: ['Owner'], industries: ['Pet services'], companySizes: ['1-10', '11,50', 'big'], locations: [], keywords: ['mobile grooming'] },
  pain: 'Double bookings and no-shows.',
  offer: 'A booking page that fills the route.',
  angles: [
    { name: 'No-shows', pitch: 'Cut no-shows with deposits.' },
    { name: 'Route', pitch: 'Fill gaps in the route.' },
  ],
  success_criteria: 'At least 3 positive replies from 40 sent.',
  kill_criteria: '0 positive replies after 40 sent.',
  rationale: 'Rests on the forum notes; the buyer is a guess.',
  ...over,
});

test('writes hypothesis version 1 as the active one, with the default location, and hands on to the panel', async () => {
  const ctx = await makeCtx();
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'No-shows cost money.', source_url: 'https://a.com', confidence: 'sourced', created_at: now() });
  let given: any;
  const stage = makeHypothesize({ generateJson: (async (opts: any) => ((given = opts), draft())) as any });
  const result = await stage(ctx);

  assert.equal(result.next, 'panel', 'the synthetic panel reads a new hypothesis before the desk score');
  const h = (await getActiveHypothesis(ctx.test.id))!;
  assert.equal(h.version, 1);
  assert.equal(h.status, 'active');
  assert.equal(h.parent_id, null);
  assert.deepEqual(h.icp.locations, ['United States']);
  assert.deepEqual(h.icp.companySizes, ['1,10', '11,50']);
  assert.deepEqual(h.icp.titles, ['Owner', 'Founder']);
  assert.equal(h.angles.length, 2);
  assert.match(h.success_criteria, /\d/);
  assert.match(h.kill_criteria, /\d/);

  assert.equal(given.playbook, 'hypothesize');
  assert.equal(given.input.idea, ctx.test.idea);
  assert.deepEqual(given.input.research_notes, [{ id: 'n1', kind: 'pain', claim: 'No-shows cost money.', confidence: 'sourced', source_url: 'https://a.com' }]);
  assert.equal(given.input.sourced_notes, 1);
  assert.equal(given.schema, hypothesisDraftSchema);
});

test('does nothing when a hypothesis is already active: a repeated run writes no second version', async () => {
  const ctx = await makeCtx();
  const first = makeHypothesize({ generateJson: (async () => draft()) as any });
  await first(ctx);
  const again = makeHypothesize({ generateJson: (async () => assert.fail('the model must not be called')) as any });

  const result = await again(ctx); // ctx.hypothesis is stale (null): the stage asks the database
  assert.equal(result.next, 'panel');
  assert.match(result.summary, /already active/);
  assert.equal((await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ?', ctx.test.id)).length, 1);
  await assert.rejects(insertHypothesis({ testId: ctx.test.id, parentId: null, draft: draft() }), /already has an active hypothesis/);
});

test('two attempts at once leave exactly one hypothesis, and both hand on to the panel', async () => {
  const ctx = await makeCtx();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let waiting = 0;
  const stage = makeHypothesize({
    generateJson: (async () => {
      if (++waiting === 2) release();
      await gate;
      return draft();
    }) as any,
  });
  const [a, b] = await Promise.all([stage(ctx), stage(ctx)]);
  assert.equal(a.next, 'panel');
  assert.equal(b.next, 'panel');
  const rows = await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ?', ctx.test.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].version, 1);
});

test('the database refuses a second active hypothesis whatever the code does', async () => {
  const ctx = await makeCtx();
  const row = await insertHypothesis({ testId: ctx.test.id, parentId: null, draft: draft() });
  await assert.rejects(insert('hypotheses', { ...row, id: newId('h'), version: 2 }), /idx_hyp_one_active|unique|duplicate/i);
});

test('after earlier hypotheses were retired, the next one is the next version with the last as its parent', async () => {
  const ctx = await makeCtx();
  const v1 = await insertHypothesis({ testId: ctx.test.id, parentId: null, draft: draft() });
  await run("UPDATE hypotheses SET status = 'pivoted' WHERE id = ?", v1.id);
  let given: any;
  const result = await makeHypothesize({ generateJson: (async (opts: any) => ((given = opts), draft({ pain: 'Empty chairs midweek.' }))) as any })(ctx);
  assert.equal(result.next, 'panel');
  const h = (await getActiveHypothesis(ctx.test.id))!;
  assert.equal(h.version, 2);
  assert.equal(h.parent_id, v1.id);
  assert.deepEqual(given.input.hypotheses_already_tried, [{ version: 1, status: 'pivoted', icp: 'Owners of mobile grooming vans', pain: 'Double bookings and no-shows.', offer: 'A booking page that fills the route.' }]);
});

test('notes are given short ids to cite, in order', () => {
  const notes = [
    { kind: 'pain' as const, claim: 'A', confidence: 'sourced' as const, source_url: 'https://a.com' },
    { kind: 'buyer' as const, claim: 'B', confidence: 'guess' as const, source_url: null },
  ];
  assert.deepEqual(notesForModel(notes).map((n) => n.id), ['n1', 'n2']);
  assert.equal(hypothesizeInput({ idea: 'x', notes, learnings: [], earlier: [] }).sourced_notes, 1);
});

test('the schema demands numeric criteria and 2-3 angles that differ', () => {
  assert.equal(hypothesisDraftSchema.safeParse(draft()).success, true);
  assert.equal(hypothesisDraftSchema.safeParse(draft({ success_criteria: 'Lots of people reply warmly.' })).success, false);
  assert.equal(hypothesisDraftSchema.safeParse(draft({ kill_criteria: 'Nobody cares at all, sadly.' })).success, false);
  const one = draft().angles.slice(0, 1);
  assert.equal(hypothesisDraftSchema.safeParse(draft({ angles: one })).success, false);
  assert.equal(hypothesisDraftSchema.safeParse(draft({ angles: [one[0], one[0]] })).success, false);
  assert.equal(hypothesisDraftSchema.safeParse(draft({ angles: [one[0], { name: 'B', pitch: 'b' }, { name: 'C', pitch: 'c' }, { name: 'D', pitch: 'd' }] })).success, false);
  assert.equal(hypothesisDraftSchema.safeParse(draft({ icp: { ...draft().icp, titles: [] } })).success, false);
});

test('normalizeIcp keeps given locations', () => {
  assert.deepEqual(normalizeIcp({ ...draft().icp, locations: [' Canada ', 'Canada'] }).locations, ['Canada']);
});

// --- A repo test: the offer is built on an open-source project the seller does not own.

async function repoCtx(license: { spdx: string | null; klass: string } = { spdx: 'MIT', klass: 'permissive' }, withRepo = true) {
  const ctx = await makeCtx();
  const repoId = newId('rp');
  if (withRepo) {
    await insert('repos', {
      id: repoId, full_name: `acme/${newId('x')}`, url: 'https://github.com/acme/vectorbase', description: 'A vector database', topics_json: '["database"]', stars: 9000, forks: 400, open_issues: 80,
      stars_per_day: 42.25, license_spdx: license.spdx, license_class: license.klass, owner_type: 'Organization', has_commercial_offering: 0, status: 'candidate', first_seen_at: now(), fetched_at: now(),
    });
  }
  await run("UPDATE tests SET kind = 'repo', repo_id = ? WHERE id = ?", repoId, ctx.test.id);
  ctx.test = (await getTest(ctx.test.id)) as Test;
  return ctx;
}

test('a repo test uses the hypothesize-repo playbook, is given the project and its licence, and hands on to the panel', async () => {
  const ctx = await repoCtx();
  let given: any;
  const result = await makeHypothesize({ generateJson: (async (opts: any) => ((given = opts), draft())) as any })(ctx);
  assert.equal(given.playbook, 'hypothesize-repo');
  assert.equal(given.input.project.url, 'https://github.com/acme/vectorbase');
  assert.equal(given.input.project.licence, 'MIT');
  assert.equal(given.input.project.licence_class, 'permissive');
  assert.equal(given.input.project.stars_per_day, 42.3);
  assert.equal(given.input.project.already_sold_guess, false);
  assert.match(given.input.project.what_the_licence_requires, /copyright notice/);
  assert.equal(result.next, 'panel');
  assert.ok(await getActiveHypothesis(ctx.test.id));
});

test('an ordinary test is not given a project', async () => {
  const ctx = await makeCtx();
  let given: any;
  await makeHypothesize({ generateJson: (async (opts: any) => ((given = opts), draft())) as any })(ctx);
  assert.equal(given.playbook, 'hypothesize');
  assert.ok(!('project' in given.input));
});

test('a repo test with no project, or one with no licence, is paused without calling the model', async () => {
  const never = makeHypothesize({ generateJson: (async () => assert.fail('the model must not be called')) as any });
  const missing = await never(await repoCtx(undefined, false));
  assert.equal(missing.next, 'hypothesize');
  assert.match(missing.pause!, /no project attached/);
  const unlicensed = await never(await repoCtx({ spdx: null, klass: 'none' }));
  assert.match(unlicensed.pause!, /has no licence/);
});
