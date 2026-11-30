// The durable job queue, in Postgres.
//
// A worker claims a job by taking a lease (locked_by, locked_until) and keeps
// the lease alive with heartbeats. If the worker dies, the lease runs out and
// another worker takes the job. A failed job is retried with backoff until it
// has used its attempts, then it is "dead" and the caller is told.
//
// A worker that lost its lease must not write results: complete() and fail()
// only succeed for the worker that still holds it.

import { config } from './config';
import { all, insertIfAbsent, newId, now, one, run } from './db';

export interface Job {
  id: string;
  kind: string;
  test_id: string | null;
  payload_json: string;
  status: 'queued' | 'running' | 'done' | 'dead' | 'cancelled';
  priority: number;
  run_at: string;
  attempts: number;
  max_attempts: number;
  locked_by: string | null;
  locked_until: string | null;
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Queue a job. A test has at most one open stage job, and a system job kind is
 * open at most once; queueing a second one returns null and leaves the first.
 */
export async function enqueue(opts: {
  kind: string;
  testId?: string | null;
  payload?: unknown;
  runAt?: string;
  priority?: number;
  maxAttempts?: number;
}): Promise<Job | null> {
  const job: Job = {
    id: newId('j'),
    kind: opts.kind,
    test_id: opts.testId ?? null,
    payload_json: JSON.stringify(opts.payload ?? {}),
    status: 'queued',
    priority: opts.priority ?? 0,
    run_at: opts.runAt ?? now(),
    attempts: 0,
    max_attempts: opts.maxAttempts ?? config.jobMaxAttempts,
    locked_by: null,
    locked_until: null,
    last_error: null,
    created_at: now(),
    finished_at: null,
  };
  return (await insertIfAbsent('jobs', job)) ? job : null;
}

/**
 * Make sure a test has a stage job due at runAt or sooner. If one is already
 * waiting for a later time, it is pulled forward. A running job is left alone.
 */
export async function enqueueStage(testId: string, opts: { runAt?: string; priority?: number } = {}): Promise<void> {
  const runAt = opts.runAt ?? now();
  const made = await enqueue({ kind: 'stage', testId, runAt, priority: opts.priority });
  if (!made) {
    await run("UPDATE jobs SET run_at = ?, priority = GREATEST(priority, ?) WHERE test_id = ? AND kind = 'stage' AND status = 'queued' AND run_at > ?", runAt, opts.priority ?? 0, testId, runAt);
  }
}

/** Cancel a test's waiting stage job (a running one finishes on its own). */
export async function cancelQueued(testId: string): Promise<void> {
  await run("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE test_id = ? AND kind = 'stage' AND status = 'queued'", now(), testId);
}

/**
 * Take the most urgent job that is due, or whose worker's lease ran out.
 * Returns null when there is nothing to do. Safe with many workers: each
 * job goes to exactly one of them.
 */
export async function claim(workerId: string, leaseMs = config.jobLeaseMs, at = Date.now()): Promise<Job | null> {
  for (;;) {
    const job = await one<Job>(
      `UPDATE jobs SET status = 'running', locked_by = ?, locked_until = ?, attempts = attempts + 1
       WHERE id = (
         SELECT id FROM jobs
         WHERE (status = 'queued' AND run_at <= ?) OR (status = 'running' AND locked_until < ?)
         ORDER BY priority DESC, run_at
         LIMIT 1 FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      workerId,
      iso(at + leaseMs),
      iso(at),
      iso(at),
    );
    if (!job) return null;
    // A job whose workers kept dying has used its attempts without ever reporting failure.
    if (job.attempts > job.max_attempts) {
      await run("UPDATE jobs SET status = 'dead', finished_at = ?, locked_by = NULL, locked_until = NULL, last_error = COALESCE(last_error, 'worker died while running this job') WHERE id = ?", iso(at), job.id);
      await deadHandler?.({ ...job, status: 'dead', last_error: job.last_error ?? 'worker died while running this job' });
      continue;
    }
    return job;
  }
}

/** Extend the lease. False means the lease was lost: stop working on the job. */
export async function heartbeat(job: Job, workerId: string, leaseMs = config.jobLeaseMs): Promise<boolean> {
  return (await run("UPDATE jobs SET locked_until = ? WHERE id = ? AND locked_by = ? AND status = 'running'", iso(Date.now() + leaseMs), job.id, workerId)) > 0;
}

export class LeaseLostError extends Error {
  constructor(jobId: string) {
    super(`Lost the lease on job ${jobId}; another worker has it`);
  }
}

/**
 * Mark the job done. Call it inside the same transaction as the job's
 * results, so results are never committed by a worker that lost its lease.
 */
export async function complete(job: Job, workerId: string): Promise<void> {
  const ok = await run("UPDATE jobs SET status = 'done', finished_at = ?, locked_by = NULL, locked_until = NULL WHERE id = ? AND locked_by = ? AND status = 'running'", now(), job.id, workerId);
  if (!ok) throw new LeaseLostError(job.id);
}

/** Seconds to wait before attempt n+1: 30s, 2m, 8m, ... with jitter, capped at an hour. */
export const backoffMs = (attempts: number, rand = Math.random()) => Math.min(3600_000, 30_000 * 4 ** Math.max(0, attempts - 1)) * (0.75 + rand * 0.5);

/**
 * Record a failure. The job is queued again with backoff, or marked dead once
 * its attempts are used (or when retry is false). Returns the new status.
 */
export async function fail(job: Job, workerId: string, error: string, opts: { retry?: boolean } = {}): Promise<'queued' | 'dead' | 'lost'> {
  const dead = opts.retry === false || job.attempts >= job.max_attempts;
  const changed = dead
    ? await run("UPDATE jobs SET status = 'dead', finished_at = ?, last_error = ?, locked_by = NULL, locked_until = NULL WHERE id = ? AND locked_by = ? AND status = 'running'", now(), error.slice(0, 2000), job.id, workerId)
    : await run("UPDATE jobs SET status = 'queued', run_at = ?, last_error = ?, locked_by = NULL, locked_until = NULL WHERE id = ? AND locked_by = ? AND status = 'running'", iso(Date.now() + backoffMs(job.attempts)), error.slice(0, 2000), job.id, workerId);
  if (!changed) return 'lost';
  if (dead) await deadHandler?.({ ...job, status: 'dead', last_error: error });
  return dead ? 'dead' : 'queued';
}

let deadHandler: ((job: Job) => Promise<void>) | null = null;
/** Called whenever a job dies, so its owner can react (pause the test, raise an alert). */
export const onDead = (fn: (job: Job) => Promise<void>) => void (deadHandler = fn);

export interface QueueStats {
  queued: number;
  due: number;
  running: number;
  dead: number;
  oldestDueSeconds: number;
}

export async function queueStats(): Promise<QueueStats> {
  const t = now();
  const rows = await all<{ status: string; n: number }>('SELECT status, COUNT(*)::int AS n FROM jobs GROUP BY status');
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  const due = await one<{ n: number; oldest: string | null }>("SELECT COUNT(*)::int AS n, MIN(run_at) AS oldest FROM jobs WHERE status = 'queued' AND run_at <= ?", t);
  return {
    queued: by.queued ?? 0,
    due: Number(due?.n ?? 0),
    running: by.running ?? 0,
    dead: by.dead ?? 0,
    oldestDueSeconds: due?.oldest ? Math.max(0, (Date.parse(t) - Date.parse(due.oldest)) / 1000) : 0,
  };
}
