// The outbound stages run by the real engine and a real worker: jobs, leases,
// the approval gate and the ledger together, with fakes only at the providers.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb, count, getTest, insert, newId, now, one, run } from '../core/db';
import { resolveEffect } from '../core/effects';
import { HANDLERS, STAGES, resumeTest } from '../core/engine';
import { decide, pendingApprovals } from '../core/gate';
import type { OutboundSettings } from '../core/guards';
import { POLICY_ID, batchClass, type BatchPayload } from '../core/policy';
import type { Approval, Test } from '../core/types';
import { startWorker } from '../core/worker';
import { makeOutreach } from './outreach';
import { makeProspects } from './prospects';
import { makeSend } from './send';
import { makeSignal } from './signal';
import { SETTINGS, apolloPerson, fakeApollo, fakeGenerate, fakeInstantly, goodDrafts, outMessages, seedProspects, seedTest, type Fault, fakeFit } from './outbound-testkit';

const LIVE: OutboundSettings = { ...SETTINGS, sendMode: 'instantly', dailySendCap: 100_000, batchSize: 4, publicBaseUrl: 'https://pivot.example-tests.dev' };

const instantly = fakeInstantly();
const apollo = fakeApollo({ found: (_relax, page) => (page === 1 ? Array.from({ length: 4 }, () => apolloPerson(`ap_${newId('q')}`)) : []) });
const gen = fakeGenerate(({ playbook, input }) => (playbook === 'outreach' ? goodDrafts(input.angles, input.has_page) : { classification: 'positive', wants_to_stop: false, reason: 'because' }));
STAGES.prospects = makeProspects({ apollo, target: 4, generateJson: fakeFit().generateJson });
STAGES.outreach = makeOutreach({ apollo, generateJson: gen.fn, settings: LIVE });
STAGES.send = makeSend({ instantly, settings: LIVE });
STAGES.signal = makeSignal({ instantly, generateJson: gen.fn, settings: LIVE });
STAGES.learn = async () => ({ next: 'concluded', summary: 'done' });

const worker = startWorker({ handlers: HANDLERS, pollMs: 10, concurrency: 4 });
after(async () => {
  await worker.stop(1000);
  await closeDb();
  delete process.env.PIVOT_AUTO_APPROVE;
  delete process.env.PIVOT_AUTO_APPROVE_MIN_BATCHES;
  delete process.env.PIVOT_AUTO_APPROVE_CONTROL_SHARE;
});

/** A test standing at the prospects stage with its job queued, as the allocator leaves it. */
async function inMarket(): Promise<Test> {
  const { test: t } = await seedTest(2, { stage: 'prospects' });
  await insert('jobs', { id: newId('j'), kind: 'stage', test_id: t.id, status: 'queued', run_at: now(), created_at: now() });
  return t;
}
const stagesRun = (t: Test) => all<{ stage: string; status: string }>('SELECT stage, status FROM runs WHERE test_id = ? ORDER BY started_at, id', t.id);

test('prospects to signal through the engine: held at the gate, sent once after a person approves', async () => {
  const t = await inMarket();
  await worker.idle();
  assert.equal((await getTest(t.id))!.stage, 'awaiting_approval', 'with the policy off, the batch waits for a person');
  assert.equal(instantly.calls.length, 0, 'nothing has touched Instantly');
  const [approval] = await pendingApprovals(t.id);
  assert.equal((JSON.parse(approval.payload_json) as BatchPayload).policyClass, await batchClass('outreach'));

  await decide(approval.id, 'approved');
  await worker.idle();
  const after = (await getTest(t.id))!;
  assert.equal(after.stage, 'signal');
  assert.equal(after.status, 'active');
  const msgs = await outMessages(t);
  assert.equal(msgs.length, 4);
  assert.ok(msgs.every((m) => m.status === 'sent'));
  assert.equal([...instantly.campaigns.values()].reduce((n, c) => n + c.leads.size, 0), 4);
  assert.deepEqual((await stagesRun(t)).map((r) => `${r.stage}:${r.status}`), ['prospects:ok', 'outreach:ok', 'send:ok']);
  // Every ledger row of this test belongs to a real run.
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM effects e WHERE e.test_id = ? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = e.run_id)', t.id), 0);
});

test('an outside action with an unknown outcome pauses the test for a person; resolved and resumed, it finishes without doing anything twice', async () => {
  const t = await inMarket();
  await worker.idle();
  const [approval] = await pendingApprovals(t.id);
  const createdBefore = instantly.calls.filter((c) => c.method === 'addLeads').length;
  let armed = true;
  instantly.fault = (m) => (armed && m === 'addLeads' ? ((armed = false), 'lost-before' as Fault) : null);
  await decide(approval.id, 'approved');
  await worker.idle();
  instantly.fault = null;

  const paused = (await getTest(t.id))!;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.stage, 'send');
  assert.match(paused.pause_reason ?? '', /not known whether "instantly\.leads\.add" happened/);
  assert.equal((await stagesRun(t)).filter((r) => r.stage === 'send').length, 1, 'the engine did not retry past it');
  assert.equal(instantly.calls.filter((c) => c.method === 'addLeads').length, createdBefore + 1);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status IN ('queued', 'running')", t.id), 0);
  assert.ok((await outMessages(t)).every((m) => m.status === 'held'));

  const key = (await one<{ idempotency_key: string }>("SELECT idempotency_key FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id))!.idempotency_key;
  await resolveEffect(key, 'failed');
  await resumeTest(t.id);
  await worker.idle();
  assert.equal((await getTest(t.id))!.stage, 'signal');
  const msgs = await outMessages(t);
  assert.ok(msgs.every((m) => m.status === 'sent'));
  const mine = [...instantly.campaigns.values()].filter((c) => c.name.includes(t.slug));
  assert.equal(mine.length, 2);
  assert.equal(mine.reduce((n, c) => n + c.leads.size, 0), 4);
});

test('with earned approval switched on and earned, a batch goes from draft to sent with no person, and the record says who decided', async () => {
  // Three batches of this class that a person approved, long sent and clean.
  const cls = await batchClass('outreach');
  for (let i = 0; i < 3; i++) {
    const { test: old, hypothesis } = await seedTest(1, { stage: 'concluded', status: 'concluded' });
    const ids: string[] = [];
    for (const p of await seedProspects(old, hypothesis, 8, { status: 'contacted' })) {
      const id = newId('m');
      ids.push(id);
      await insert('messages', { id, test_id: old.id, prospect_id: p.id, direction: 'out', body: 'Hi', status: 'sent', sent_at: new Date(Date.now() - 200 * 3_600_000).toISOString(), created_at: now() });
    }
    await insert<Approval>('approvals', {
      id: newId('a'), workspace_id: 'ws_default', test_id: old.id, kind: 'send_batch', summary: '8 emails',
      payload_json: JSON.stringify({ messageIds: ids, variantIds: [], pageId: null, policyClass: cls }),
      status: 'approved', note: null, decided_by: 'person', created_at: new Date(Date.now() - 201 * 3_600_000).toISOString(), decided_at: new Date(Date.now() - 200 * 3_600_000).toISOString(),
    });
  }
  // The batches approved by a person earlier in this file are too fresh to count, and an earlier rejection would revoke: there is none.
  process.env.PIVOT_AUTO_APPROVE = 'earned';
  process.env.PIVOT_AUTO_APPROVE_MIN_BATCHES = '3';
  process.env.PIVOT_AUTO_APPROVE_CONTROL_SHARE = '0';
  try {
    const t = await inMarket();
    await worker.idle();
    const after = (await getTest(t.id))!;
    assert.equal(after.stage, 'signal', 'never stopped at the gate');
    const approval = (await one<Approval>("SELECT * FROM approvals WHERE test_id = ? AND kind = 'send_batch'", t.id))!;
    assert.equal(approval.status, 'approved');
    assert.equal(approval.decided_by, POLICY_ID);
    assert.match(approval.note ?? '', /3 clean batches/);
    assert.ok((await outMessages(t)).every((m) => m.status === 'sent'));
    assert.deepEqual((await stagesRun(t)).map((r) => `${r.stage}:${r.status}`), ['prospects:ok', 'outreach:ok', 'send:ok']);

    // Switched off again, the very next batch is held.
    delete process.env.PIVOT_AUTO_APPROVE;
    const held = await inMarket();
    await worker.idle();
    assert.equal((await getTest(held.id))!.stage, 'awaiting_approval');
    assert.equal((await pendingApprovals(held.id)).length, 1);
    await run("UPDATE tests SET status = 'concluded' WHERE id = ?", held.id);
  } finally {
    delete process.env.PIVOT_AUTO_APPROVE;
  }
});
