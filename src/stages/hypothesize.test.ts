import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getActiveHypothesis, getTest, insert, newId, now, run } from '../core/db';
import { storeBrief, type ResearchBrief } from '../research/brief';
import type { HypothesisRow, Test } from '../core/types';
import { barrier, draft as baseDraft, newTest, pick, stageCtx } from './desk-testkit';
import { hypothesisDraftSchema, hypothesizeInput, hypothesizeSchemaFor, insertHypothesis, makeHypothesize, normalizeIcp, notesForModel, segmentRationale, type HypothesisDraft } from './hypothesize';

after(closeDb);

const makeCtx = async () => stageCtx(await newTest('hypothesize', { hypothesis: false }));

// An untidy ICP, as a model might write it.
const draft = (over: Partial<HypothesisDraft> = {}): HypothesisDraft =>
  baseDraft({
    icp: { summary: 'Owners of mobile grooming vans', titles: ['Owner', ' Founder '], seniorities: ['Owner'], industries: ['Pet services'], companySizes: ['1-10', '11,50', 'big'], locations: [], keywords: ['mobile grooming'] },
    rationale: 'Rests on the forum notes; the buyer is a guess.',
    ...over,
  });

/** A stage whose model answers `answer`, and what it was given. */
function stageWith(answer: () => unknown = draft, over: Parameters<typeof makeHypothesize>[0] = {}) {
  const seen: { given?: any } = {};
  const stage = makeHypothesize({ generateJson: (async (opts: any) => ((seen.given = opts), answer())) as any, ...over });
  return { stage, seen };
}
const never = makeHypothesize({ generateJson: (async () => assert.fail('the model must not be called')) as any });

test('writes hypothesis version 1 as the active one, with the default location, and hands on to the panel', async () => {
  const ctx = await makeCtx();
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'No-shows cost money.', source_url: 'https://a.com', confidence: 'sourced', created_at: now() });
  const { stage, seen } = stageWith();
  assert.equal((await stage(ctx)).next, 'panel', 'the synthetic panel reads a new hypothesis before the desk score');

  const h = (await getActiveHypothesis(ctx.test.id))!;
  assert.deepEqual(pick(h, 'version', 'status', 'parent_id'), { version: 1, status: 'active', parent_id: null });
  assert.deepEqual(pick(h.icp, 'locations', 'companySizes', 'titles'), { locations: ['United States'], companySizes: ['1,10', '11,50'], titles: ['Owner', 'Founder'] });
  assert.equal(h.angles.length, 2);
  assert.match(h.success_criteria, /\d/);
  assert.match(h.kill_criteria, /\d/);

  const { given } = seen;
  assert.equal(given.playbook, 'hypothesize');
  assert.equal(given.input.idea, ctx.test.idea);
  assert.deepEqual(given.input.research_notes, [{ id: 'n1', kind: 'pain', claim: 'No-shows cost money.', confidence: 'sourced', source_url: 'https://a.com' }]);
  assert.equal(given.input.sourced_notes, 1);
  assert.equal(given.schema, hypothesisDraftSchema);
  assert.ok(!('project' in given.input), 'an ordinary test is not given a project');
});

test('does nothing when a hypothesis is already active, two attempts at once leave one, and the database refuses a second', async () => {
  const ctx = await makeCtx();
  await stageWith().stage(ctx);
  const result = await never(ctx); // ctx.hypothesis is stale (null): the stage asks the database
  assert.equal(result.next, 'panel');
  assert.match(result.summary, /already active/);
  const [row, ...more] = await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ?', ctx.test.id);
  assert.equal(more.length, 0);
  await assert.rejects(insertHypothesis({ testId: ctx.test.id, parentId: null, draft: draft() }), /already has an active hypothesis/);
  await assert.rejects(insert('hypotheses', { ...row, id: newId('h'), version: 2 }), /idx_hyp_one_active|unique|duplicate/i, 'whatever the code does');

  const both = await makeCtx();
  const wait = barrier(2);
  const concurrent = makeHypothesize({ generateJson: (async () => (await wait(), draft())) as any });
  const results = await Promise.all([concurrent(both), concurrent(both)]);
  assert.deepEqual(results.map((r) => r.next), ['panel', 'panel']);
  const rows = await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ?', both.test.id);
  assert.deepEqual(rows.map((r) => r.version), [1]);
});

test('after earlier hypotheses were retired, the next one is the next version with the last as its parent', async () => {
  const ctx = await makeCtx();
  const v1 = await insertHypothesis({ testId: ctx.test.id, parentId: null, draft: draft() });
  await run("UPDATE hypotheses SET status = 'pivoted' WHERE id = ?", v1.id);
  const { stage, seen } = stageWith(() => draft({ pain: 'Empty chairs midweek.' }));
  assert.equal((await stage(ctx)).next, 'panel');
  assert.deepEqual(pick((await getActiveHypothesis(ctx.test.id))!, 'version', 'parent_id'), { version: 2, parent_id: v1.id });
  assert.deepEqual(seen.given.input.hypotheses_already_tried, [{ version: 1, status: 'pivoted', icp: 'Owners of mobile grooming vans', pain: 'Double bookings and no-shows.', offer: 'A booking page that fills the route.' }]);
});

test('notes get short ids, the schema demands numeric criteria and 2-3 angles that differ, and given locations are kept', () => {
  const notes = [
    { kind: 'pain' as const, claim: 'A', confidence: 'sourced' as const, source_url: 'https://a.com' },
    { kind: 'buyer' as const, claim: 'B', confidence: 'guess' as const, source_url: null },
  ];
  assert.deepEqual(notesForModel(notes).map((n) => n.id), ['n1', 'n2']);
  assert.equal(hypothesizeInput({ idea: 'x', notes, learnings: [], earlier: [] }).sourced_notes, 1);

  const ok = (d: HypothesisDraft) => hypothesisDraftSchema.safeParse(d).success;
  const one = draft().angles.slice(0, 1);
  assert.equal(ok(draft()), true);
  for (const bad of [
    { success_criteria: 'Lots of people reply warmly.' },
    { kill_criteria: 'Nobody cares at all, sadly.' },
    { angles: one },
    { angles: [one[0], one[0]] },
    { angles: [one[0], { name: 'B', pitch: 'b' }, { name: 'C', pitch: 'c' }, { name: 'D', pitch: 'd' }] },
    { icp: { ...draft().icp, titles: [] } },
  ]) assert.equal(ok(draft(bad)), false, JSON.stringify(bad));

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
  const { stage, seen } = stageWith();
  assert.equal((await stage(ctx)).next, 'panel');
  assert.equal(seen.given.playbook, 'hypothesize-repo');
  const p = seen.given.input.project;
  assert.deepEqual(pick(p, 'url', 'licence', 'licence_class', 'stars_per_day', 'already_sold_guess'), { url: 'https://github.com/acme/vectorbase', licence: 'MIT', licence_class: 'permissive', stars_per_day: 42.3, already_sold_guess: false });
  assert.match(p.what_the_licence_requires, /copyright notice/);
  assert.ok(await getActiveHypothesis(ctx.test.id));
});

test('a repo test with no project, or one with no licence, is paused without calling the model', async () => {
  const missing = await never(await repoCtx(undefined, false));
  assert.equal(missing.next, 'hypothesize');
  assert.match(missing.pause!, /no project attached/);
  assert.match((await never(await repoCtx({ spdx: null, klass: 'none' }))).pause!, /has no licence/);
});

// --- The customer comes from the research brief.

async function withBrief() {
  const ctx = await makeCtx();
  const [a, b] = [newId('n'), newId('n')];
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
  return ctx;
}

const choice = { chosen: 's1', why_this_one: 'a groomer states the pain in n1', alternatives: [{ segment: 's2', why_not: 'salons are already served by SalonPro (n2).' }] };

test('with a research brief, the model is given its segments with the same note ids, must choose one and say why not the others', async () => {
  const ctx = await withBrief();
  const { stage, seen } = stageWith(() => ({ ...draft(), segment_choice: choice }), { insightsForTest: async () => [] });
  const result = await stage(ctx);

  const { input, schema } = seen.given;
  assert.deepEqual(input.research_brief.candidate_segments.map((s: any) => [s.id, s.name, s.evidence_for, s.evidence_against]), [
    ['s1', 'Mobile groomer owners', ['n1'], []],
    ['s2', 'Salon managers', [], ['n2']],
  ]);
  assert.deepEqual(input.research_brief.facts[0].notes, ['n2']);
  assert.equal(input.research_notes[1].claim, 'SalonPro sells to salons at $99.');
  assert.notEqual(schema, hypothesisDraftSchema);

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
  assert.match(JSON.stringify(schema.safeParse({ ...ok, segment_choice: { ...choice } }).error!.issues), /missing: s3/);
  assert.equal(schema.safeParse(draft()).success, false, 'with a brief, segment_choice is required');
  assert.equal(hypothesizeSchemaFor([]), hypothesisDraftSchema);
});

test('segmentRationale names the chosen segment and every other one with why not', () => {
  const brief = { segments: [{ name: 'A', strength: 'strong', sourced_evidence: 3 }, { name: 'B', strength: 'moderate', sourced_evidence: 1 }] } as any;
  assert.equal(segmentRationale({ chosen: 'S2', why_this_one: 'it is reachable.', alternatives: [{ segment: 's1', why_not: 'crowded.' }] }, brief), 'Customer chosen from the research brief: "B" (moderate, 1 sourced notes), because it is reachable. Not chosen: "A" (strong, 3 sourced): crowded.');
  assert.equal(segmentRationale({ chosen: 's9', why_this_one: 'x', alternatives: [] }, brief), '');
});

test("the portfolio brain's insights for the test are given, labelled with their tests and their kind of evidence", async () => {
  const ctx = await makeCtx();
  const insights = [{ kind: 'segment' as const, evidence: 'Synthetic: made-up respondents played by a model. A first read, not market evidence.', insight: 'Owners keep showing up.', numbers: null, from_tests: [{ test: 'other-test', idea: 'Van software', this_test: false }] }];
  const { stage, seen } = stageWith(draft, { insightsForTest: async (t) => (assert.equal(t.id, ctx.test.id), insights) });
  await stage(ctx);
  assert.deepEqual(seen.given.input.portfolio_insights, insights);
  assert.ok(!('research_brief' in seen.given.input), 'no brief, no brief section');
});
