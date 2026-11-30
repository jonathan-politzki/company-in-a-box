// What embedded Postgres cannot show: several processes, each with its own
// connections, working one queue, one ledger and one schema at the same time.
//
// Runs only against a real server: scripts/pg-test.sh sets
// PIVOT_TEST_DATABASE_URL to a fresh database. Without it every test here is
// skipped, so `npm test` needs no Docker.
//
// This file is also its own helper process. Started with PIVOT_IT_ROLE set, it
// does one thing (be a worker, decide an approval, attempt an effect, migrate)
// and exits, so the tests can run real separate processes without extra files.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config';
import { all, closeDb, count, initDb, insert, newId, now, one, run, tx } from './db';
import { effect, EffectInFlightError } from './effects';
import { decide, requestApproval } from './gate';
import { claim, complete, enqueue, heartbeat, LeaseLostError, type Job } from './jobs';
import { startWorker, type JobHandler } from './worker';

const URL_ = process.env.PIVOT_TEST_DATABASE_URL?.trim() ?? '';
const ROLE = process.env.PIVOT_IT_ROLE ?? '';
const KIND = 'it.work';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The work every test worker does: record that the job ran, and complete it, in one transaction. */
const recordAndComplete: JobHandler = async (job, workerId) => {
  await sleep(Math.random() * 15);
  await tx(async () => {
    await insert('it_runs', { job_id: job.id, worker: workerId, at: now() });
    await complete(job, workerId);
  });
};

/** Children start together: each waits for the same moment before acting, so the race is real. */
async function gate(): Promise<void> {
  const at = Number(process.env.PIVOT_IT_START_AT ?? 0);
  if (at > Date.now()) await sleep(at - Date.now());
}

// ---------------------------------------------------------------------------
// Helper-process roles

async function child(role: string): Promise<void> {
  const arg = process.env.PIVOT_IT_ARG ?? '';
  if (role === 'migrate') {
    await gate();
    await initDb();
    await closeDb();
    return;
  }
  await initDb();
  if (role === 'worker') {
    await gate();
    const w = startWorker({ handlers: { [KIND]: recordAndComplete }, pollMs: 20, concurrency: 3 });
    while ((await count("SELECT COUNT(*)::int AS n FROM jobs WHERE kind = ? AND status IN ('queued', 'running')", KIND)) > 0) await sleep(50);
    await w.stop(5000);
  } else if (role === 'hang') {
    // Claims a job and never finishes it. The parent kills this process without warning.
    startWorker({ handlers: { [KIND]: () => new Promise<void>(() => {}) }, pollMs: 20, concurrency: 1, leaseMs: Number(arg) });
    await new Promise(() => {});
  } else if (role === 'effect') {
    await gate();
    try {
      await effect({ key: arg, kind: 'it.effect', provider: 'it', repeatable: false }, async () => {
        await insert('it_runs', { job_id: arg, worker: String(process.pid), at: now() });
        await sleep(150);
        return { by: process.pid };
      });
      process.stdout.write('acted-or-replayed\n');
    } catch (e) {
      if (!(e instanceof EffectInFlightError)) throw e;
      process.stdout.write('in-flight\n');
    }
  } else if (role === 'decide') {
    const [id, decision] = arg.split(':');
    await gate();
    try {
      await decide(id, decision as 'approved' | 'rejected', undefined, `pid-${process.pid}`);
      process.stdout.write('won\n');
    } catch (e) {
      if (!/already (approved|rejected)/.test((e as Error).message)) throw e;
      process.stdout.write('lost\n');
    }
  } else {
    throw new Error(`Unknown role ${role}`);
  }
  await closeDb();
}

// ---------------------------------------------------------------------------
// Spawning helper processes

interface Finished {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  err: string;
}
const children = new Set<ChildProcess>();

function spawnRole(role: string, opts: { arg?: string; startAt?: number; databaseUrl?: string } = {}): { proc: ChildProcess; done: Promise<Finished> } {
  const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], {
    cwd: config.root,
    env: {
      ...process.env,
      PIVOT_ENV: 'test',
      PIVOT_TEST_DATABASE_URL: opts.databaseUrl ?? URL_,
      PIVOT_IT_ROLE: role,
      PIVOT_IT_ARG: opts.arg ?? '',
      PIVOT_IT_START_AT: String(opts.startAt ?? 0),
      NODE_TEST_CONTEXT: '', // a helper is a plain process, not a nested test run
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(proc);
  let out = '';
  let err = '';
  proc.stdout!.on('data', (d) => (out += d));
  proc.stderr!.on('data', (d) => (err += d));
  const done = new Promise<Finished>((resolve) =>
    proc.on('close', (code, signal) => {
      children.delete(proc);
      resolve({ code, signal, out, err });
    }),
  );
  return { proc, done };
}

/** Long enough for every helper to have started Node, loaded the code and connected. */
const soon = () => Date.now() + 4000;

function assertClean(results: Finished[], what: string): void {
  for (const r of results) assert.equal(r.code, 0, `${what}: a helper process exited with ${r.code ?? r.signal}: ${r.err.slice(-1500)}`);
}

async function until(what: string, fn: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(25);
  }
}

let seq = 0;
async function makeTest(patch: Record<string, unknown> = {}): Promise<string> {
  const id = `t_it${process.pid}_${++seq}`;
  await insert('tests', { id, slug: id, idea: 'integration', budget_usd: 5, created_at: now(), updated_at: now(), ...patch });
  return id;
}
const drain = () => run("UPDATE jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')");

/** Run a statement against another database on the same server. */
async function onDatabase(database: string, sql: string): Promise<any[]> {
  const u = new URL(URL_);
  u.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: u.toString() });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------------------

if (ROLE) {
  child(ROLE).then(
    () => process.exit(0),
    (e) => {
      process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      process.exit(1);
    },
  );
} else if (!URL_) {
  test('real Postgres integration (skipped: PIVOT_TEST_DATABASE_URL is not set; run scripts/pg-test.sh)', { skip: true }, () => {});
} else {
  before(async () => {
    await initDb();
    await run('CREATE TABLE IF NOT EXISTS it_runs (job_id TEXT NOT NULL, worker TEXT NOT NULL, at TEXT NOT NULL)');
  });
  after(async () => {
    for (const c of children) c.kill('SIGKILL');
    await closeDb();
  });

  test('this really is a Postgres server, not the embedded database', async () => {
    const v = await one<{ v: string; pid: number }>('SELECT version() AS v, pg_backend_pid() AS pid');
    assert.match(v!.v, /^PostgreSQL \d+/);
    // The pool hands out several connections: two overlapping queries have different backends.
    const pids = await Promise.all(Array.from({ length: 6 }, () => one<{ pid: number }>('SELECT pg_backend_pid() AS pid, pg_sleep(0.05)')));
    assert.ok(new Set(pids.map((p) => p!.pid)).size > 1, 'queries ran on more than one connection');
  });

  test('four worker processes drain one queue: every job runs exactly once', async () => {
    await drain();
    await run('DELETE FROM it_runs');
    const t = await makeTest();
    const N = 300;
    const ids: string[] = [];
    for (let i = 0; i < N; i++) ids.push((await enqueue({ kind: KIND, testId: t, payload: { i }, priority: i % 7 }))!.id);

    const startAt = soon();
    const workers = Array.from({ length: 4 }, () => spawnRole('worker', { startAt }));
    assertClean(await Promise.all(workers.map((w) => w.done)), 'workers');

    const runs = await all<{ job_id: string; worker: string }>('SELECT job_id, worker FROM it_runs');
    assert.equal(runs.length, N, 'one recorded run per job, no more');
    assert.equal(new Set(runs.map((r) => r.job_id)).size, N, 'no job ran twice');
    assert.deepEqual([...new Set(runs.map((r) => r.job_id))].sort(), [...ids].sort());
    const jobs = await all<Job>('SELECT * FROM jobs WHERE kind = ? AND test_id = ?', KIND, t);
    assert.ok(jobs.every((j) => j.status === 'done' && j.attempts === 1 && j.locked_by === null), 'every job is done after one attempt');
    const byWorker = new Set(runs.map((r) => r.worker));
    assert.ok(byWorker.size >= 2, `the work was shared between processes (${byWorker.size} took part)`);
  });

  test('concurrent claims on separate connections never hand one job to two workers', async () => {
    await drain();
    const t = await makeTest();
    for (let round = 0; round < 10; round++) {
      for (let i = 0; i < 8; i++) await enqueue({ kind: KIND, testId: t });
      const claimed = (await Promise.all(Array.from({ length: 24 }, (_, i) => claim(`c${round}-${i}`)))).filter(Boolean) as Job[];
      assert.equal(claimed.length, 8, `round ${round}: every due job was claimed`);
      assert.equal(new Set(claimed.map((j) => j.id)).size, 8, `round ${round}: no job was claimed twice`);
      await Promise.all(claimed.map((j) => complete(j, j.locked_by!)));
    }
  });

  test('a test never has two open stage jobs, however many enqueue at once', async () => {
    await drain();
    const t = await makeTest();
    const made = await Promise.all(Array.from({ length: 12 }, () => enqueue({ kind: 'stage', testId: t })));
    assert.equal(made.filter(Boolean).length, 1);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND kind = 'stage' AND status = 'queued'", t), 1);
    await drain();
  });

  test('mailboxes asked for at once on separate connections: one test per domain, never two', async () => {
    const { assignSender } = await import('./senders');
    const tag = newId('d').slice(2);
    for (let i = 0; i < 3; i++) {
      for (const who of ['a', 'b']) {
        const email = `${who}@it${i}-${tag}.test`;
        await insert('sending_identities', { id: newId('si'), workspace_id: 'ws_default', provider: 'instantly', email, domain: email.split('@')[1], status: 'ready', daily_limit: 20, warmup_score: 100, created_at: now() });
      }
    }
    const tests = await Promise.all(Array.from({ length: 9 }, () => makeTest()));
    const results = await Promise.all(tests.map((t) => assignSender(t)));
    const won = results.filter((r) => r.ok).map((r) => (r.ok ? r.identity.domain : ''));
    assert.equal(won.length, 3);
    assert.equal(new Set(won).size, 3, 'no domain went to two tests');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM test_senders WHERE domain LIKE ?', `%-${tag}.test`), 3);
  });

  test('a worker process killed mid-job: its job is taken over after the lease and runs once', async () => {
    await drain();
    await run('DELETE FROM it_runs');
    const t = await makeTest();
    const job = (await enqueue({ kind: KIND, testId: t }))!;

    const leaseMs = 2500;
    const victim = spawnRole('hang', { arg: String(leaseMs) });
    await until('the doomed worker to claim the job', async () => (await one<Job>('SELECT * FROM jobs WHERE id = ?', job.id))!.status === 'running');
    const held = (await one<Job>('SELECT * FROM jobs WHERE id = ?', job.id))!;
    victim.proc.kill('SIGKILL'); // no SIGTERM handler runs, no heartbeat follows
    assert.equal((await victim.done).signal, 'SIGKILL');

    assert.equal(await claim('too-early'), null, 'the lease still protects the job right after the crash');

    const rescuer = startWorker({ handlers: { [KIND]: recordAndComplete }, pollMs: 50, concurrency: 1 });
    try {
      await until('another worker to take the job over', async () => (await one<Job>('SELECT * FROM jobs WHERE id = ?', job.id))!.status === 'done');
    } finally {
      await rescuer.stop(2000);
    }
    const done = (await one<Job>('SELECT * FROM jobs WHERE id = ?', job.id))!;
    assert.equal(done.attempts, 2);
    assert.ok(Date.parse(done.finished_at!) >= Date.parse(held.locked_until!), 'it was not taken before the lease ran out');
    const runs = await all<{ worker: string }>('SELECT worker FROM it_runs WHERE job_id = ?', job.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].worker, rescuer.id);
    assert.notEqual(held.locked_by, rescuer.id);
  });

  test('a stalled worker that wakes after losing its lease commits nothing', async () => {
    await drain();
    await run('DELETE FROM it_runs');
    const t = await makeTest();
    await enqueue({ kind: KIND, testId: t });
    const first = (await claim('stalled', 300))!; // never heartbeats
    await sleep(600);
    const second = (await claim('rescuer', 60_000))!;
    assert.equal(second.id, first.id);
    assert.equal(await heartbeat(first, 'stalled'), false);
    await assert.rejects(
      tx(async () => {
        await insert('it_runs', { job_id: first.id, worker: 'stalled', at: now() });
        await complete(first, 'stalled');
      }),
      LeaseLostError,
    );
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM it_runs WHERE job_id = ?', first.id), 0, "the stalled worker's results rolled back");
    await recordAndComplete(second, 'rescuer');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM it_runs WHERE job_id = ?', first.id), 1);
  });

  /** A test waiting at the approval gate with one held email. */
  async function heldBatch(): Promise<{ testId: string; approvalId: string; messageId: string }> {
    const testId = await makeTest({ stage: 'awaiting_approval' });
    const messageId = newId('m');
    await insert('messages', { id: messageId, test_id: testId, direction: 'out', channel: 'email', body: 'hi', status: 'held', created_at: now() });
    const a = await requestApproval({ testId, kind: 'send_batch', summary: '1 email', payload: { messageIds: [messageId], variantIds: [], pageId: null } as any });
    return { testId, approvalId: a.id, messageId };
  }

  async function assertDecidedOnce(b: { testId: string; approvalId: string; messageId: string }): Promise<void> {
    const a = (await one<{ status: string }>('SELECT status FROM approvals WHERE id = ?', b.approvalId))!;
    const t = (await one<{ stage: string; status: string }>('SELECT stage, status FROM tests WHERE id = ?', b.testId))!;
    const m = (await one<{ status: string }>('SELECT status FROM messages WHERE id = ?', b.messageId))!;
    const open = await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status IN ('queued', 'running')", b.testId);
    if (a.status === 'approved') {
      assert.deepEqual({ ...t, message: m.status, open }, { stage: 'send', status: 'active', message: 'held', open: 1 });
    } else {
      assert.equal(a.status, 'rejected');
      assert.deepEqual({ ...t, message: m.status, open }, { stage: 'outreach', status: 'paused', message: 'cancelled', open: 0 });
    }
  }

  test('two decisions on one approval at once: exactly one wins and the state matches it', async () => {
    await drain();
    for (let round = 0; round < 15; round++) {
      const b = await heldBatch();
      const results = await Promise.allSettled([decide(b.approvalId, 'approved'), decide(b.approvalId, 'rejected'), decide(b.approvalId, 'approved')]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, `round ${round}: one winner`);
      for (const r of results) if (r.status === 'rejected') assert.match(String(r.reason?.message), /already (approved|rejected)/);
      await assertDecidedOnce(b);
    }
    // And from separate processes, started at the same moment.
    const b = await heldBatch();
    const startAt = soon();
    const procs = ['approved', 'rejected', 'approved', 'rejected'].map((d) => spawnRole('decide', { arg: `${b.approvalId}:${d}`, startAt }));
    const done = await Promise.all(procs.map((p) => p.done));
    assertClean(done, 'deciders');
    assert.equal(done.filter((d) => d.out.trim() === 'won').length, 1, 'one process won');
    assert.equal(done.filter((d) => d.out.trim() === 'lost').length, 3);
    await assertDecidedOnce(b);
    await drain();
  });

  test('two attempts at one effect at once: the action happens once', async () => {
    for (let round = 0; round < 20; round++) {
      let calls = 0;
      const key = `it.effect:${process.pid}:${round}`;
      const attempt = () => effect({ key, kind: 'it.effect', provider: 'it', repeatable: false }, async () => (await sleep(20), ++calls));
      const results = await Promise.allSettled(Array.from({ length: 5 }, attempt));
      assert.equal(calls, 1, `round ${round}: the action ran once`);
      for (const r of results) {
        if (r.status === 'fulfilled') assert.equal(r.value, 1);
        else assert.ok(r.reason instanceof EffectInFlightError, `round ${round}: unexpected ${r.reason}`);
      }
      assert.equal(await count('SELECT COUNT(*)::int AS n FROM effects WHERE idempotency_key = ?', key), 1);
    }
    // And from separate processes.
    await run('DELETE FROM it_runs');
    const key = `it.effect:${process.pid}:processes`;
    const startAt = soon();
    const done = await Promise.all(Array.from({ length: 4 }, () => spawnRole('effect', { arg: key, startAt }).done));
    assertClean(done, 'effect attempts');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM it_runs WHERE job_id = ?', key), 1, 'one process acted');
    assert.equal((await one<{ status: string }>('SELECT status FROM effects WHERE idempotency_key = ?', key))!.status, 'done');
    assert.equal(await effect({ key, kind: 'it.effect', provider: 'it', repeatable: false }, async () => ({ by: -1 })).then((r) => r.by > 0), true, 'a later attempt replays the recorded result');
  });

  test('migrations run by several processes at once apply exactly once, without error', async () => {
    const database = `${new URL(URL_).pathname.slice(1)}_mig`.slice(0, 63);
    await onDatabase('postgres', `DROP DATABASE IF EXISTS "${database}"`);
    await onDatabase('postgres', `CREATE DATABASE "${database}"`);
    const u = new URL(URL_);
    u.pathname = `/${database}`;
    const files = readdirSync(join(config.root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    try {
      const startAt = soon();
      const first = await Promise.all(Array.from({ length: 5 }, () => spawnRole('migrate', { databaseUrl: u.toString(), startAt }).done));
      assertClean(first, 'concurrent first migration');
      const applied = await onDatabase(database, 'SELECT name FROM schema_migrations ORDER BY name');
      assert.deepEqual(applied.map((r) => r.name), files);
      assert.equal((await onDatabase(database, 'SELECT COUNT(*)::int AS n FROM workspaces'))[0].n, 1, 'seed rows were inserted once');
      // Starting again changes nothing.
      const again = await Promise.all(Array.from({ length: 3 }, () => spawnRole('migrate', { databaseUrl: u.toString(), startAt: soon() }).done));
      assertClean(again, 'migration on an already migrated database');
      assert.equal((await onDatabase(database, 'SELECT COUNT(*)::int AS n FROM schema_migrations'))[0].n, files.length);
    } finally {
      await onDatabase('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
  });
}
