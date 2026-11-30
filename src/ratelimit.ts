// Rate limiting that holds across processes: a fixed-window counter in
// Postgres (table rate_limits), with an in-memory fast path.
//
// Every allowed request is one upsert that returns the shared count. Once a
// process has seen a key reach its limit, it refuses that key from memory
// until the window ends, so a flood costs no writes at all. The most a key can
// write in one window is therefore about `limit` rows-worth of upserts, plus
// one per process.
//
// If the database cannot be reached the limiter falls back to what this
// process has counted itself, so it still limits (per process) rather than
// letting everything through or refusing everyone.

import { createHash } from 'node:crypto';
import { one, run } from './db';
import { log } from './log';

export interface RateRule {
  /** Requests allowed per window. */
  limit: number;
  windowMs: number;
}

export interface RateDecision {
  allowed: boolean;
  /** Requests counted for this key in this window, across all processes, as far as this process knows. */
  hits: number;
  /** Seconds until the window ends. */
  retryAfterSec: number;
  /** True for the first refusal of this key in this window in this process: the moment to log it. */
  firstDenial: boolean;
}

export interface RateLimiter {
  /** Count one request for `key` in `bucket` and say whether it is within the rule. */
  hit(bucket: string, key: string, rule: RateRule): Promise<RateDecision>;
  /** Delete windows that have ended. Returns how many rows went. Runs on its own every few minutes of use. */
  cleanup(): Promise<number>;
  /** Forget what this process remembers (the table is left alone). */
  forget(): void;
}

interface Local {
  windowStart: number;
  resetAt: number;
  hits: number;
  denied: boolean;
}

export interface RateLimiterOptions {
  now?: () => number;
  /** How often old windows are deleted, at most. */
  cleanupEveryMs?: number;
  /** Keys remembered in this process. */
  maxLocalKeys?: number;
}

const keyHash = (bucket: string, key: string) => createHash('sha256').update(`${bucket}\n${key}`).digest('hex').slice(0, 40);

export function createRateLimiter(opts: RateLimiterOptions = {}): RateLimiter {
  const clock = opts.now ?? Date.now;
  const cleanupEveryMs = opts.cleanupEveryMs ?? 5 * 60_000;
  const maxLocalKeys = opts.maxLocalKeys ?? 20_000;
  const local = new Map<string, Local>();
  let lastCleanup = clock();
  let lastDbWarning = 0;

  function trim(t: number): void {
    if (local.size <= maxLocalKeys) return;
    for (const [k, v] of local) if (v.resetAt <= t) local.delete(k);
    // Still full of live windows: drop the oldest half. A dropped key is counted again from the table.
    let drop = local.size - Math.floor(maxLocalKeys / 2);
    for (const k of local.keys()) {
      if (drop-- <= 0) break;
      local.delete(k);
    }
  }

  async function cleanup(): Promise<number> {
    lastCleanup = clock();
    return run('DELETE FROM rate_limits WHERE expires_at < ?', new Date(clock()).toISOString());
  }

  async function hit(bucket: string, key: string, rule: RateRule): Promise<RateDecision> {
    const t = clock();
    const windowMs = Math.max(1000, Math.floor(rule.windowMs));
    const limit = Math.max(0, Math.floor(rule.limit));
    const windowStart = Math.floor(t / windowMs) * windowMs;
    const resetAt = windowStart + windowMs;
    const retryAfterSec = Math.max(1, Math.ceil((resetAt - t) / 1000));
    const hashed = keyHash(bucket, key);
    const localKey = `${bucket}:${windowMs}:${hashed}`;

    let mine = local.get(localKey);
    if (!mine || mine.windowStart !== windowStart) {
      mine = { windowStart, resetAt, hits: 0, denied: false };
      local.set(localKey, mine);
      trim(t);
    }

    const deny = (): RateDecision => {
      const firstDenial = !mine.denied;
      mine.denied = true;
      return { allowed: false, hits: mine.hits, retryAfterSec, firstDenial };
    };

    // The fast path: already at the limit, so refuse without touching the database.
    if (mine.hits >= limit) return deny();

    // Counted here before the write, so requests racing in this process cannot all slip through.
    mine.hits += 1;
    let shared = mine.hits;
    try {
      const row = await one<{ hits: number }>(
        `INSERT INTO rate_limits (bucket, key, window_start, hits, expires_at) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (bucket, key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
         RETURNING hits`,
        bucket,
        hashed,
        new Date(windowStart).toISOString(),
        new Date(resetAt).toISOString(),
      );
      shared = Math.max(mine.hits, Number(row?.hits ?? 0));
      mine.hits = shared;
    } catch (e) {
      if (t - lastDbWarning > 60_000) {
        lastDbWarning = t;
        log.warn('rate limiter could not reach the database; limiting per process', { bucket, error: (e as Error).name });
      }
    }

    if (t - lastCleanup >= cleanupEveryMs) void cleanup().catch(() => {});
    return shared > limit ? deny() : { allowed: true, hits: shared, retryAfterSec, firstDenial: false };
  }

  return { hit, cleanup, forget: () => local.clear() };
}

/** The limiter the public edge uses. */
export const rateLimiter = createRateLimiter();
