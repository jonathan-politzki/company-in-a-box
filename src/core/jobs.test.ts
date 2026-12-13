import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, claim, complete, enqueue, enqueueStage, fail, heartbeat, onDead, queueStats, LeaseLostError, type Job } from './jobs';
import { closeDb, insert, now, one, run, tx } from './db';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

let seq = 0;
async function makeTest(): Promise<string> {
  const id = `t_jobs${++seq}`;
  await insert('tests', { id, slug: id, idea: 'x', budget_usd: 5, created_at: now(), updated_at: now() });
  return id;
}
const drain = () => run("UPDATE jobs SET status = 'cancelled' WHERE status IN ('queued','running')");

test('a test has at most one open stage job; queueing again pulls it forward', async () => {
  await drain();
  const t = await makeTest();
  const later = new Date(Date.now() + 3600_000).toISOString();
  assert.ok(await enqueue({ kind: 'stage', testId: t, runAt: later }));
  assert.equal(await enqueue({ kind: 'stage', testId: t }), null);
  assert.equal(await claim('w1'), null, 'not due yet');
  await enqueueStage(t);
  const job = await claim('w1');
  assert.equal(job?.test_id, t);
});

test('each job goes to exactly one of many workers', async () => {
  await drain();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await enqueue({ kind: 'stage', testId: await makeTest() }))!.id);
  const claimed = (await Promise.all(Array.from({ length: 12 }, (_, i) => claim(`w${i}`)))).filter(Boolean) as Job[];
  assert.equal(claimed.length, 5);
  assert.equal(new Set(claimed.map((j) => j.id)).size, 5);
});

test('higher priority is claimed first', async () => {
  await drain();
  const low = await makeTest();
  const high = await makeTest();
  await enqueue({ kind: 'stage', testId: low, priority: 1 });
  await enqueue({ kind: 'stage', testId: high, priority: 90 });
  assert.equal((await claim('w'))?.test_id, high);
});

test('a dead worker loses its lease and cannot commit; another worker takes the job', async () => {
  await drain();
  const t = await makeTest();
  await enqueue({ kind: 'stage', testId: t });
  const first = (await claim('crashed', 1000))!;
  const second = (await claim('rescuer', 60_000, Date.now() + 5000))!;
  assert.equal(second.id, first.id);
  assert.equal(second.attempts, 2);
  assert.equal(await heartbeat(first, 'crashed'), false);
  // The crashed worker wakes up and tries to commit its results: everything rolls back.
  await assert.rejects(
    tx(async () => {
      await run("UPDATE tests SET stage = 'page' WHERE id = ?", t);
      await complete(first, 'crashed');
    }),
    LeaseLostError,
  );
  assert.equal((await one<{ stage: string }>('SELECT stage FROM tests WHERE id = ?', t))!.stage, 'research');
  await complete(second, 'rescuer');
});

test('a failed job is retried with backoff, then dies and reports it', async () => {
  await drain();
  const dead: Job[] = [];
  onDead(async (j) => void dead.push(j));
  const t = await makeTest();
  await enqueue({ kind: 'stage', testId: t, maxAttempts: 2 });
  const a = (await claim('w'))!;
  assert.equal(await fail(a, 'w', 'boom'), 'queued');
  assert.equal(await claim('w'), null, 'waiting for backoff');
  const b = (await claim('w', 60_000, Date.now() + 3600_000))!;
  assert.equal(await fail(b, 'w', 'boom again'), 'dead');
  assert.equal(dead.at(-1)?.id, a.id);
  assert.equal(dead.at(-1)?.last_error, 'boom again');
  assert.ok(await enqueue({ kind: 'stage', testId: t }), 'a new job can be queued once the old one is dead');
});

test('a job whose workers keep dying is marked dead instead of looping forever', async () => {
  await drain();
  const dead: Job[] = [];
  onDead(async (j) => void dead.push(j));
  const t = await makeTest();
  await enqueue({ kind: 'stage', testId: t, maxAttempts: 2 });
  let at = Date.now();
  assert.ok(await claim('a', 1000, at));
  assert.ok(await claim('b', 1000, (at += 5000)));
  assert.equal(await claim('c', 1000, (at += 5000)), null);
  assert.equal(dead.at(-1)?.test_id, t);
});

test('backoff grows and stays under an hour', () => {
  assert.ok(backoffMs(1, 0.5) < backoffMs(2, 0.5));
  assert.ok(backoffMs(20, 1) <= 3600_000 * 1.25);
});

test('queue stats count what is waiting', async () => {
  await drain();
  await enqueue({ kind: 'stage', testId: await makeTest() });
  const s = await queueStats();
  assert.equal(s.due, 1);
  assert.equal(s.running, 0);
});
