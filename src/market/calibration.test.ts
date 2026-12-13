import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { calibrationReport, correctPanelScore, panelCorrection, panelRates, PRIOR_TESTS, summarise, UNKNOWN_VERSION, type CalibrationPair } from './calibration';
import { closeDb, insert, newId, now } from '../core/db';
import { panelScore } from './panel';
import { insertHypothesis, type HypothesisDraft } from '../stages/hypothesize';

after(closeDb);

const draft: HypothesisDraft = {
  icp: { summary: 'Owners of grooming vans', titles: ['Owner'], seniorities: ['owner'], industries: ['Pet services'], companySizes: ['1,10'], locations: ['United States'], keywords: [] },
  pain: 'No-shows.',
  offer: 'Deposits.',
  angles: [{ name: 'A', pitch: 'a' }],
  success_criteria: 's',
  kill_criteria: 'k',
  rationale: 'r',
};

// Each test gets its own workspace, so reports in different tests do not see each other's rows.
async function workspace(): Promise<string> {
  const id = newId('ws');
  await insert('workspaces', { id, name: id, created_at: now() });
  return id;
}

async function seedTest(ws: string, opts: { pain: ('yes' | 'somewhat' | 'no')[]; reply: ('yes' | 'maybe' | 'no')[]; hash?: string; study?: ('yes' | 'somewhat' | 'no' | null)[]; sent?: number; replies?: number }) {
  const testId = newId('t');
  const t = now();
  await insert('tests', { id: testId, workspace_id: ws, slug: newId('s'), idea: 'i', status: 'active', stage: 'learn', budget_usd: 5, spent_usd: 0, cycle: 0, created_at: t, updated_at: t });
  const h = await insertHypothesis({ testId, parentId: null, draft });
  for (let seat = 0; seat < opts.pain.length; seat++) {
    await insert('panel_responses', { id: newId('pr'), test_id: testId, hypothesis_id: h.id, seat, persona_json: '{}', has_pain: opts.pain[seat], would_reply: opts.reply[seat], quote: 'q', created_at: t });
  }
  if (opts.hash) {
    for (let i = 0; i < 3; i++) await insert('llm_calls', { id: newId('l'), test_id: testId, playbook: 'panel-interview', playbook_hash: opts.hash, model: 'm', created_at: t });
    await insert('llm_calls', { id: newId('l'), test_id: testId, playbook: 'panel-interview', playbook_hash: 'other', model: 'm', created_at: t });
  }
  if (opts.study) {
    const studyId = newId('st');
    await insert('studies', { id: studyId, workspace_id: ws, test_id: testId, hypothesis_id: h.id, status: 'finished', design_json: '{}', roles_json: '{}', places: opts.study.length, created_at: t, updated_at: t });
    for (const [i, p] of opts.study.entries()) {
      await insert('study_responses', { id: newId('sr'), study_id: studyId, test_id: testId, hypothesis_id: h.id, source: 'real', external_interview_id: `i${i}`, passed: 1, has_pain: p, answers_json: '[]', created_at: t, updated_at: t });
    }
    // Synthetic study answers never count as real evidence.
    await insert('study_responses', { id: newId('sr'), study_id: studyId, test_id: testId, hypothesis_id: h.id, source: 'synthetic', external_interview_id: 'syn', passed: 1, has_pain: 'yes', answers_json: '[]', created_at: t, updated_at: t });
  }
  if (opts.sent) {
    const variantId = newId('v');
    await insert('variants', { id: variantId, test_id: testId, hypothesis_id: h.id, label: 'A', angle: 'A', subject: 's', body: 'b', status: 'live', created_at: t });
    for (let i = 0; i < opts.sent; i++) {
      const prospectId = newId('p');
      await insert('prospects', { id: prospectId, test_id: testId, hypothesis_id: h.id, source: 'apollo', source_id: prospectId, status: 'contacted', created_at: t });
      await insert('messages', { id: newId('m'), test_id: testId, variant_id: variantId, prospect_id: prospectId, direction: 'out', body: 'b', status: 'sent', sent_at: t, created_at: t });
      if (i < (opts.replies ?? 0)) await insert('messages', { id: newId('m'), test_id: testId, prospect_id: prospectId, direction: 'in', body: 'r', status: 'received', classification: i === 0 ? 'positive' : 'negative', external_id: newId('x'), created_at: t });
      // Bounces are not replies.
      if (i === opts.sent - 1) await insert('messages', { id: newId('m'), test_id: testId, prospect_id: prospectId, direction: 'in', body: 'b', status: 'received', classification: 'bounce', external_id: newId('x'), created_at: t });
    }
  }
  return testId;
}

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`);

test('panel rates use the panel score\'s own weights', () => {
  const r = panelRates([
    { has_pain: 'yes', would_reply: 'maybe' },
    { has_pain: 'somewhat', would_reply: 'no' },
  ])!;
  close(r.pain, 0.75);
  close(r.reply, 0.125);
  assert.equal(panelRates([]), null);
});

test('the report compares the panel with real study answers and real emails, per playbook version, with counts', async () => {
  const ws = await workspace();
  // Panel: pain 1.0, reply 0.25. Study: pain (1 + 0.5 + 0) / 3 = 0.5. Email: 2 replies of 20 = 0.1.
  const a = await seedTest(ws, { pain: ['yes', 'yes', 'yes', 'yes'], reply: ['maybe', 'maybe', 'maybe', 'maybe'], hash: 'h1', study: ['yes', 'somewhat', 'no', null], sent: 20, replies: 2 });
  // Panel: pain 0.5, reply 0. Study: pain 1.0.
  await seedTest(ws, { pain: ['yes', 'no'], reply: ['no', 'no'], hash: 'h1', study: ['yes', 'yes', 'yes'] });
  // No real evidence at all.
  await seedTest(ws, { pain: ['yes'], reply: ['yes'], hash: 'h1' });
  // Too little real evidence: 2 respondents, 5 emails. No llm_calls: version unknown.
  await seedTest(ws, { pain: ['yes'], reply: ['yes'], study: ['no', 'no'], sent: 5 });

  const r = await calibrationReport(ws);
  assert.deepEqual(r.skipped, { noRealEvidence: 1, tooLittleRealEvidence: 2 });
  assert.equal(r.pairs.length, 3);
  const pairA = r.pairs.filter((p) => p.testId === a);
  assert.deepEqual(pairA.map((p) => [p.metric, p.playbookHash, p.realN, p.realFrom]), [
    ['pain', 'h1', 3, 'study'],
    ['reply', 'h1', 20, 'email'],
  ]);
  close(pairA[0].error, 0.5);
  close(pairA[1].predicted, 0.25);
  close(pairA[1].actual, 0.1);

  const pain = r.cells.find((c) => c.metric === 'pain')!;
  assert.equal(pain.playbookHash, 'h1');
  assert.equal(pain.tests, 2);
  assert.equal(pain.panelSeats, 6);
  assert.equal(pain.realN, 6);
  close(pain.bias, (0.5 + -0.5) / 2);
  close(pain.mae, 0.5);
  close(pain.rmse, 0.5);
  const reply = r.cells.find((c) => c.metric === 'reply')!;
  assert.equal(reply.tests, 1);
  close(reply.bias, 0.15);

  // Another workspace sees none of it.
  assert.equal((await calibrationReport(await workspace())).pairs.length, 0);
});

test('a correction is the bias shrunk by the number of tests behind it; unknown versions are not corrected', () => {
  const pairs: CalibrationPair[] = Array.from({ length: 5 }, (_, i) => ({ testId: `t${i}`, hypothesisId: 'h', playbookHash: 'v1', metric: 'reply', predicted: 0.3, actual: 0.1, error: 0.2, panelSeats: 12, realN: 40, realFrom: 'email' }));
  const report = { cells: summarise(pairs) };
  const c = panelCorrection(report, 'v1');
  close(c.reply.weight, 5 / (5 + PRIOR_TESTS));
  close(c.reply.shift, 0.2 * 0.5);
  assert.equal(c.pain.shift, 0);
  assert.match(c.basis, /reply lowered by 10\.0 points/);
  assert.equal(panelCorrection(report, 'v2').reply.shift, 0);
  assert.equal(panelCorrection({ cells: summarise(pairs.map((p) => ({ ...p, playbookHash: UNKNOWN_VERSION }))) }, UNKNOWN_VERSION).reply.shift, 0);

  const seats = [
    { has_pain: 'yes', would_reply: 'yes' },
    { has_pain: 'no', would_reply: 'no' },
  ] as const;
  const none = { pain: { shift: 0, weight: 0, tests: 0 }, reply: { shift: 0, weight: 0, tests: 0 } };
  assert.equal(correctPanelScore([...seats], none), panelScore([...seats]));
  // reply 0.5 - 0.1 = 0.4; pain 0.5: 100 * (0.4 * 0.5 + 0.6 * 0.4) = 44.
  assert.equal(correctPanelScore([...seats], c), 44);
  assert.equal(correctPanelScore([], c), null);
  // Never below zero.
  assert.equal(correctPanelScore([{ has_pain: 'no', would_reply: 'no' }], c), 0);
});
