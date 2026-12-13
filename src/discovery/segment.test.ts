import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getActiveHypothesis, getTest, insert, newId, now } from '../core/db';
import { KIND_STAGES } from '../core/engine';
import { fakeGenerate } from '../stages/outbound-testkit';
import type { HypothesisRow, StageContext, Test } from '../core/types';
import { HARVEST_MIN_REPLIES, HARVEST_MIN_SENT } from './harvest';
import { DISCOVERY_DESK_SCORE, DISCOVERY_OFFER, makeSegment, segment, type SegmentDraft } from './segment';

after(closeDb);

const SEGMENT = 'heads of operations at US freight brokers';

async function seed(idea = SEGMENT, over: Partial<Test> = {}): Promise<StageContext & { lines: string[] }> {
  const t = now();
  const id = newId('t');
  await insert('tests', { id, slug: newId('slug'), kind: 'discovery', idea, status: 'active', stage: 'research', budget_usd: 5, created_at: t, updated_at: t, ...over });
  const lines: string[] = [];
  return { test: (await getTest(id))!, hypothesis: null, runId: newId('r'), lines, log: (l) => void lines.push(l), addCost: async () => {}, remainingBudgetUsd: async () => 5 };
}

const draft = (over: Partial<SegmentDraft> = {}): SegmentDraft => ({
  fit: { ok: true, reason: 'A nameable role at a kind of business in the United States.' },
  icp: {
    summary: 'Heads of operations at US freight brokers with 20-200 employees',
    titles: ['Director of Operations', 'Head of Operations', 'VP Operations'],
    seniorities: ['director', 'vp'],
    industries: ['Freight brokerage', 'Logistics'],
    companySizes: ['21,50', '51,200'],
    locations: ['United States', 'Canada'],
    keywords: ['freight broker', '3PL'],
  },
  questions: [
    { name: 'time sink', question: 'Which recurring task on the brokerage floor eats the most of your team\'s week?' },
    { name: 'gave up on', question: 'What have you tried to fix in your operation and given up on?' },
    { name: 'pay to drop', question: 'What would you pay to never have to do again?' },
  ],
  success_criteria: 'At least 4 replies that describe a concrete problem from the first 30 emails sent.',
  kill_criteria: 'No reply that describes a problem after 30 emails sent.',
  rationale: 'Titles are a guess at how brokers name the role.',
  ...over,
});

const hypotheses = (testId: string) => all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version', testId);

test('the engine runs segment in place of research for a discovery test', () => {
  assert.equal(KIND_STAGES.discovery.research, segment);
});

test('a segment becomes hypothesis v1: a searchable US customer, an unknown pain, nothing to sell, and questions for angles', async () => {
  const ctx = await seed();
  const gen = fakeGenerate(() => draft());
  const res = await makeSegment({ generateJson: gen.fn })(ctx);
  assert.equal(res.next, 'awaiting_capacity');

  assert.equal(gen.calls.length, 1);
  assert.equal(gen.calls[0].playbook, 'discovery-segment');
  assert.equal(gen.calls[0].input.segment, SEGMENT);
  assert.match(gen.calls[0].input.rules.the_test_concludes_after, new RegExp(`${HARVEST_MIN_SENT} emails sent and ${HARVEST_MIN_REPLIES} replies`));

  const rows = await hypotheses(ctx.test.id);
  assert.equal(rows.length, 1);
  const h = (await getActiveHypothesis(ctx.test.id))!;
  assert.deepEqual([h.version, h.status, h.parent_id], [1, 'active', null]);
  assert.deepEqual(h.icp.locations, ['United States'], 'United States only, whatever the model listed');
  assert.deepEqual(h.icp.titles, ['Director of Operations', 'Head of Operations', 'VP Operations']);
  assert.match(h.pain, /^Not known yet\./);
  assert.match(h.pain, /asks Heads of operations at US freight brokers with 20-200 employees what their biggest problems are/);
  assert.equal(h.offer, DISCOVERY_OFFER);
  assert.match(h.offer, /^Nothing to sell yet\./);
  assert.deepEqual(h.angles.map((a) => a.name), ['time sink', 'gave up on', 'pay to drop']);
  assert.ok(h.angles.every((a) => a.pitch.endsWith('?')), 'each angle is a question');
  assert.match(h.success_criteria, /4 replies/);
  assert.match(h.kill_criteria, /30 emails/);

  const t = (await getTest(ctx.test.id))!;
  assert.equal(t.desk_score, DISCOVERY_DESK_SCORE);
  assert.match(t.desk_score_reason ?? '', /^Discovery default: there is no idea yet/);
  assert.match(res.summary, /Nothing is offered and no pain is assumed/);
});

test('running it again writes nothing and asks no model; two attempts at once leave one hypothesis', async () => {
  const ctx = await seed();
  const gen = fakeGenerate(() => draft());
  const stage = makeSegment({ generateJson: gen.fn });
  await stage(ctx);
  const again = await stage(ctx);
  assert.equal(again.next, 'awaiting_capacity');
  assert.match(again.summary, /already says who to ask/);
  assert.equal(gen.calls.length, 1);
  assert.equal((await hypotheses(ctx.test.id)).length, 1);

  const both = await seed();
  const gen2 = fakeGenerate(() => draft());
  const results = await Promise.all([makeSegment({ generateJson: gen2.fn })(both), makeSegment({ generateJson: gen2.fn })(both)]);
  assert.ok(results.every((r) => r.next === 'awaiting_capacity'));
  assert.equal((await hypotheses(both.test.id)).length, 1);
  assert.equal((await getTest(both.test.id))!.desk_score, DISCOVERY_DESK_SCORE);
});

test('a segment that is not a role at a business, or is in another country, pauses before anyone is looked for', async () => {
  const everyone = await seed('everyone with an email address');
  const res = await makeSegment({ generateJson: fakeGenerate(() => draft({ fit: { ok: false, reason: 'This is not a role at a kind of business; name a job title and an industry.' } })).fn })(everyone);
  assert.equal(res.next, 'research');
  assert.match(res.pause ?? '', /not a role at a kind of business/);
  assert.match(res.pause ?? '', /narrower segment/);
  assert.equal((await hypotheses(everyone.test.id)).length, 0);
  assert.equal((await getTest(everyone.test.id))!.desk_score, null);

  const abroad = await seed('heads of operations at German freight forwarders');
  const d = draft();
  const res2 = await makeSegment({ generateJson: fakeGenerate(() => ({ ...d, icp: { ...d.icp, locations: ['Germany'] } })).fn })(abroad);
  assert.equal(res2.next, 'research');
  assert.match(res2.pause ?? '', /Germany.*only to people in the United States/);
  assert.equal((await hypotheses(abroad.test.id)).length, 0);
});

test('what the model writes must be questions and counted criteria', async () => {
  const d = draft();
  const bad: Partial<SegmentDraft>[] = [
    { questions: d.questions.slice(0, 1) },
    { questions: [d.questions[0], { name: 'pitch', question: 'We built a tool that fixes check calls for brokers.' }] },
    { questions: [d.questions[0], { ...d.questions[0], name: 'same again' }] },
    { questions: [d.questions[0], { name: 'two', question: 'What takes the most time? And what would you pay to fix it?' }] },
    { success_criteria: 'People reply with real problems.' },
  ];
  for (const over of bad) {
    const ctx = await seed();
    await assert.rejects(makeSegment({ generateJson: fakeGenerate(() => draft(over)).fn })(ctx));
    assert.equal((await hypotheses(ctx.test.id)).length, 0);
  }
});
