import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { effect, resolveEffect, EffectInFlightError, UncertainEffectError } from './effects';
import { closeDb, one, run } from './db';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

const base = { kind: 'instantly.campaign.create', provider: 'instantly' };
const status = async (key: string) => (await one<{ status: string }>('SELECT status FROM effects WHERE idempotency_key = ?', key))?.status;

test('the same key acts once and replays the recorded result', async () => {
  let calls = 0;
  const act = () => effect({ ...base, key: 'k1', repeatable: false, cost: () => 0.5 }, async () => ({ campaignId: `c${++calls}` }));
  assert.deepEqual(await act(), { campaignId: 'c1' });
  assert.deepEqual(await act(), { campaignId: 'c1' });
  assert.equal(calls, 1);
  assert.equal((await one<{ cost_usd: number }>("SELECT cost_usd FROM effects WHERE idempotency_key = 'k1'"))!.cost_usd, 0.5);
});

test('a refused call is recorded as failed and may be retried', async () => {
  let calls = 0;
  const act = () =>
    effect({ ...base, key: 'k2', repeatable: false }, async () => {
      if (++calls === 1) throw Object.assign(new Error('401 refused'), { definite: true });
      return 'ok';
    });
  await assert.rejects(act(), /401/);
  assert.equal(await status('k2'), 'failed');
  assert.equal(await act(), 'ok');
});

test('an unknown outcome on a send is never retried until a person resolves it', async () => {
  let calls = 0;
  const act = () =>
    effect({ ...base, key: 'k3', repeatable: false }, async () => {
      calls++;
      throw new Error('socket hang up');
    });
  await assert.rejects(act(), UncertainEffectError);
  await assert.rejects(act(), UncertainEffectError);
  assert.equal(calls, 1, 'the action did not run a second time');
  await resolveEffect('k3', 'done', { campaignId: 'found-by-hand' });
  assert.deepEqual(await effect({ ...base, key: 'k3', repeatable: false }, async () => ({ campaignId: 'never' })), { campaignId: 'found-by-hand' });
});

test('a crash mid-call: repeatable actions are retried, others become uncertain', async () => {
  const old = new Date(Date.now() - 3600_000).toISOString();
  await effect({ kind: 'exa.search', provider: 'exa', key: 'k4', repeatable: true }, async () => 1);
  await run("UPDATE effects SET status = 'pending', created_at = ? WHERE idempotency_key = 'k4'", old);
  assert.equal(await effect({ kind: 'exa.search', provider: 'exa', key: 'k4', repeatable: true }, async () => 2), 2);

  await effect({ ...base, key: 'k5', repeatable: false }, async () => 1);
  await run("UPDATE effects SET status = 'pending', created_at = ? WHERE idempotency_key = 'k5'", old);
  await assert.rejects(effect({ ...base, key: 'k5', repeatable: false }, async () => 2), UncertainEffectError);
  assert.equal(await status('k5'), 'uncertain');
});

test('two attempts at once: only one acts', async () => {
  let calls = 0;
  const slow = () => effect({ ...base, key: 'k6', repeatable: false }, async () => (await new Promise((r) => setTimeout(r, 50)), ++calls));
  const results = await Promise.allSettled([slow(), slow()]);
  assert.equal(calls, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason instanceof EffectInFlightError).length, 1);
});
