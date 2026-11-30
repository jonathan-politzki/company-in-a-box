import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getActiveHypothesis, getTest, insert, newId, now, run } from '../db';
import type { HypothesisRow, StageContext, Test } from '../types';
import { storeBrief, type ResearchBrief } from '../research/brief';
import { hypothesisDraftSchema, hypothesizeInput, hypothesizeSchemaFor, insertHypothesis, makeHypothesize, normalizeIcp, notesForModel, segmentRationale, type HypothesisDraft } from './hypothesize';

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

// --- The customer comes from the research brief.

async function withBrief() {
  const ctx = await makeCtx();
  const a = newId('n');
  const b = newId('n');
  await insert('research_notes', { id: a, test_id: ctx.test.id, kind: 'pain', claim: 'A groomer wrote that double bookings cost a day a week.', source_url: 'https://forum.example.com/t', confidence: 'sourced', created_at: '2026-01-01T00:00:00.000Z', line: 'buyers' });
  await insert('research_notes', { id: b, test_id: ctx.test.id, kind: 'competitor', claim: 'SalonPro sells to salons at $99.', source_url: 'https://salonpro.com', confidence: 'sourced', created_at: '2026-01-01T00:00:00.001Z', line: 'market_map' });
  const brief: ResearchBrief = {
    summary: 'Owners of vans complain; salons are served.',
    facts: [{ statement: 'SalonPro sells to salons at $99.', note_ids: [b], confidence: 'sourced' }],
    gaps: ['No price for van software.'],
    contradictions: [],
    segments: [
      { name: 'Mobile groomer owners', who: 'Owners of 1-3 vans', pain: 'Double bookings', evidence_for: [a], evidence_against: [], how_to_reach: 'Owner', alternatives_today: 'Paper', strength: 'strong', sourced_evidence: 1 },
      { name: 'Salon managers', who: 'Managers at salons', pain: 'No-shows', evidence_for: [], evidence_against: [b], how_to_reach: 'Manager', alternatives_today: 'SalonPro', strength: 'weak', sourced_evidence: 0 },
    ],
    lines: [],
    adjustments: [],
  };
  await storeBrief({ testId: ctx.test.id, hypothesisId: null, passKey: 'first', brief, costUsd: 0.01 });
  return { ctx, a, b };
}

const choice = { chosen: 's1', why_this_one: 'a groomer states the pain in n1', alternatives: [{ segment: 's2', why_not: 'salons are already served by SalonPro (n2).' }] };

test('with a research brief, the model is given its segments with the same note ids, must choose one and say why not the others', async () => {
  const { ctx } = await withBrief();
  let given: any;
  const stage = makeHypothesize({ generateJson: (async (opts: any) => ((given = opts), { ...draft(), segment_choice: choice })) as any, insightsForTest: async () => [] });
  const result = await stage(ctx);

  const brief = given.input.research_brief;
  assert.deepEqual(brief.candidate_segments.map((s: any) => [s.id, s.name, s.evidence_for, s.evidence_against]), [
    ['s1', 'Mobile groomer owners', ['n1'], []],
    ['s2', 'Salon managers', [], ['n2']],
  ]);
  assert.deepEqual(brief.facts[0].notes, ['n2']);
  assert.equal(given.input.research_notes[1].claim, 'SalonPro sells to salons at $99.');
  assert.notEqual(given.schema, hypothesisDraftSchema);

  const h = (await getActiveHypothesis(ctx.test.id))!;
  assert.match(h.rationale, /^Rests on the forum notes; the buyer is a guess\. Customer chosen from the research brief: "Mobile groomer owners" \(strong, 1 sourced notes\), because a groomer states the pain in n1\. Not chosen: "Salon managers" \(weak, 0 sourced\): salons are already served by SalonPro \(n2\)\.$/);
  assert.match(result.summary, /segment s1 of 2 in the research brief/);
});

test('the schema refuses a segment that is not in the brief, and a choice that leaves an alternative unexplained', () => {
  const schema = hypothesizeSchemaFor(['s1', 's2', 's3']);
  const ok = { ...draft(), segment_choice: { ...choice, alternatives: [...choice.alternatives, { segment: 's3', why_not: 'thin' }] } };
  assert.equal(schema.safeParse(ok).success, true);
  const invented = schema.safeParse({ ...ok, segment_choice: { ...ok.segment_choice, chosen: 'dentists' } });
  assert.equal(invented.success, false);
  assert.match(JSON.stringify(invented.error!.issues), /Choose one of the candidate segments/);
  const missing = schema.safeParse({ ...ok, segment_choice: { ...choice } });
  assert.match(JSON.stringify(missing.error!.issues), /missing: s3/);
  assert.equal(schema.safeParse(draft()).success, false, 'with a brief, segment_choice is required');
  assert.equal(hypothesizeSchemaFor([]), hypothesisDraftSchema);
});

test('segmentRationale names the chosen segment and every other one with why not', () => {
  const brief = { segments: [{ name: 'A', strength: 'strong', sourced_evidence: 3 }, { name: 'B', strength: 'moderate', sourced_evidence: 1 }] } as any;
  assert.equal(segmentRationale({ chosen: 'S2', why_this_one: 'it is reachable.', alternatives: [{ segment: 's1', why_not: 'crowded.' }] }, brief), 'Customer chosen from the research brief: "B" (moderate, 1 sourced notes), because it is reachable. Not chosen: "A" (strong, 3 sourced): crowded.');
  assert.equal(segmentRationale({ chosen: 's9', why_this_one: 'x', alternatives: [] }, brief), '');
});

test('the portfolio brain\'s insights for the test are given, labelled with their tests and their kind of evidence', async () => {
  const ctx = await makeCtx();
  let given: any;
  const insights = [{ kind: 'segment' as const, evidence: 'Synthetic: made-up respondents played by a model. A first read, not market evidence.', insight: 'Owners keep showing up.', numbers: null, from_tests: [{ test: 'other-test', idea: 'Van software', this_test: false }] }];
  await makeHypothesize({ generateJson: (async (opts: any) => ((given = opts), draft())) as any, insightsForTest: async (t) => (assert.equal(t.id, ctx.test.id), insights) })(ctx);
  assert.deepEqual(given.input.portfolio_insights, insights);
  assert.ok(!('research_brief' in given.input), 'no brief, no brief section');
});
