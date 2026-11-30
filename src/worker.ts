// A worker: claims jobs, runs their handlers, keeps leases alive, and shuts
// down cleanly. Run as many as you like; they coordinate through the database.

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { config } from './config';
import { claim, fail, heartbeat, type Job } from './jobs';
import { log } from './log';

/**
 * A handler does the job's work and marks it complete itself, inside the
 * transaction that writes its results (see complete() in jobs.ts). If it
 * throws, the worker records the failure and the job is retried or dies.
 */
export type JobHandler = (job: Job, workerId: string) => Promise<void>;

export interface Worker {
  id: string;
  /** Stop claiming, wait for running jobs to finish (up to graceMs), then resolve. */
  stop(graceMs?: number): Promise<void>;
  /** Resolves when the worker is idle: nothing running and nothing due. For tests. */
  idle(): Promise<void>;
}

export function startWorker(opts: {
  handlers: Record<string, JobHandler>;
  concurrency?: number;
  pollMs?: number;
  leaseMs?: number;
}): Worker {
  const id = `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`;
  const concurrency = opts.concurrency ?? config.workerConcurrency;
  const pollMs = opts.pollMs ?? 1000;
  const leaseMs = opts.leaseMs ?? config.jobLeaseMs;
  const inFlight = new Set<Promise<void>>();
  let stopping = false;
  let lastClaimEmpty = false;
  let wake: (() => void) | null = null;

  async function runJob(job: Job): Promise<void> {
    const handler = opts.handlers[job.kind];
    const beat = setInterval(() => {
      heartbeat(job, id, leaseMs).then(
        (held) => held || log.warn('lease lost', { job: job.id }),
        (e) => log.warn('heartbeat failed', { job: job.id, error: e.message }),
      );
    }, Math.max(1000, leaseMs / 3));
    try {
      if (!handler) throw new Error(`No handler for job kind "${job.kind}"`);
      await log.with({ job: job.id, kind: job.kind, test: job.test_id ?? undefined, attempt: job.attempts }, () => handler(job, id));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // A handler that deals with its own failure marks the job itself; this is the fallback.
      const outcome = await fail(job, id, message).catch(() => 'lost' as const);
      if (outcome !== 'lost') log.error('job failed', { job: job.id, kind: job.kind, test: job.test_id, outcome, error: message });
    } finally {
      clearInterval(beat);
    }
  }

  const loop = (async () => {
    while (!stopping) {
      let claimed = false;
      while (!stopping && inFlight.size < concurrency) {
        let job: Job | null = null;
        try {
          job = await claim(id, leaseMs);
        } catch (e) {
          log.error('claim failed', { error: (e as Error).message });
        }
        if (!job) break;
        claimed = true;
        const p: Promise<void> = runJob(job).finally(() => {
          inFlight.delete(p);
          wake?.();
        });
        inFlight.add(p);
      }
      lastClaimEmpty = !claimed && inFlight.size === 0;
      // Sleep until a job finishes (a slot is free, and it may have queued the next stage) or the poll interval passes.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, claimed ? 0 : pollMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  })();

  return {
    id,
    async stop(graceMs = 30_000) {
      stopping = true;
      wake?.();
      await loop;
      // Jobs still running after the grace period keep their lease until it expires; another worker then takes them.
      await Promise.race([Promise.allSettled([...inFlight]), new Promise((r) => setTimeout(r, graceMs))]);
    },
    async idle() {
      for (;;) {
        await new Promise((r) => setTimeout(r, 20));
        if (lastClaimEmpty && inFlight.size === 0) return;
      }
    },
  };
}
