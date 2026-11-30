// Pivot on a serverless host (Vercel). There is no long-running worker there,
// so the queue is drained by requests to /internal/tick, each of which runs a
// worker for a bounded time. A tick is started by:
//   - the platform's schedule (daily on the free plan, every minute on a paid one);
//   - any change made through the API (a new test, an approval, a resume);
//   - the previous tick, for as long as work is due.
// So a test runs through its stages as soon as it is created, and work that
// was set to wait (polling for replies) is picked up at the next visit or the
// next scheduled tick. The queue's leases make this safe: a job cut off by the
// time limit is taken up again later, and the effects ledger keeps it from
// acting twice.

import { timingSafeEqual } from 'node:crypto';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { initDb, now, one, run } from './db';
import { ensureSystemJobs, HANDLERS } from './engine';
import { queueStats } from './jobs';
import { log } from './log';
import { installNotifications } from './notify';
import { preflight } from './preflight';
import { createApp } from './server';
import { startWorker } from './worker';

/** The platform ends a request at maxDuration (300s). Stop claiming early so running stages can finish. */
const CLAIM_FOR_MS = Number(process.env.PIVOT_TICK_CLAIM_MS ?? 120_000);
const FINISH_WITHIN_MS = Number(process.env.PIVOT_TICK_GRACE_MS ?? 160_000);

let ready: Promise<void> | null = null;
const init = () =>
  (ready ??= (async () => {
    await initDb();
    await preflight('serve');
    installNotifications();
    await ensureSystemJobs();
  })().catch((e) => {
    ready = null; // try again on the next request
    throw e;
  }));

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** At most one tick at a time across every instance: a tick takes a short lease in the database. */
const TICK_LEASE_MS = CLAIM_FOR_MS + 20_000;
async function takeTickLease(): Promise<boolean> {
  const until = new Date(Date.now() + TICK_LEASE_MS).toISOString();
  const row = await one<{ value: string }>(
    `INSERT INTO settings (key, value, updated_at) VALUES ('tick_until', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at WHERE settings.value < ?
     RETURNING value`,
    until,
    now(),
    now(),
  );
  return !!row;
}
const releaseTickLease = () => run("UPDATE settings SET value = '' WHERE key = 'tick_until'");

/** Start another tick in its own invocation. Waits only long enough for the request to leave. */
async function kick(): Promise<void> {
  // The production address: a deployment's own address sits behind the platform's sign-in.
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const base = (process.env.PIVOT_SELF_URL || (host ? `https://${host}` : '') || process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const secret = process.env.CRON_SECRET ?? '';
  if (!base || !secret) return;
  await fetch(`${base}/internal/tick`, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(1200) }).catch(() => {});
}

let draining = false;
async function drain(): Promise<{ ran: boolean; queue: Awaited<ReturnType<typeof queueStats>> }> {
  if (draining || !(await takeTickLease())) return { ran: false, queue: await queueStats() };
  draining = true;
  try {
    const worker = startWorker({ handlers: HANDLERS, pollMs: 1000 });
    const until = Date.now() + CLAIM_FOR_MS;
    // Stop early once the queue has nothing due and nothing running.
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 3000));
      const q = await queueStats();
      if (q.due === 0 && q.running === 0) break;
    }
    await worker.stop(FINISH_WITHIN_MS);
    return { ran: true, queue: await queueStats() };
  } finally {
    draining = false;
    await releaseTickLease().catch(() => {});
  }
}

const main = createApp({ mode: 'serve' });
const app = new Hono();

app.get('/internal/tick', async (c) => {
  const secret = process.env.CRON_SECRET ?? '';
  const given = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!secret || !same(given, secret)) return c.text('Not found', 404);
  await init();
  const out = await drain();
  log.info('tick', out);
  // Work is still due (new stages were queued, or time ran out): carry on in a fresh invocation.
  if (out.ran && out.queue.due > 0) await kick();
  return c.json(out);
});

app.all('*', async (c) => {
  await init();
  const res = await main.fetch(c.req.raw, c.env as object);
  // A change through the API usually queues work: start a tick for it.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.path.startsWith('/api/') && res.status < 400) await kick();
  return res;
});

export default getRequestListener(app.fetch);
