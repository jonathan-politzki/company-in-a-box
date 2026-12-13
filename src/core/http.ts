// The one way Company in a Box calls an outside service: a timeout on every call, retries with backoff where
// repeating is safe, and a circuit breaker per provider that every worker shares (in the database).

import { now, one, run } from './db';
import { log } from './log';

export class HttpError extends Error {
  constructor(
    public provider: string,
    public status: number,
    message: string,
    /** True when the error proves the request had no effect (it was refused, or never left). */
    public definite: boolean,
    public body?: string,
  ) {
    super(message);
  }
}

export class CircuitOpenError extends Error {
  definite = true;
  constructor(
    public provider: string,
    public until: string,
  ) {
    super(`${provider} is failing; calls are paused until ${until}`);
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  /** Sent as JSON. */
  body?: unknown;
  timeoutMs?: number;
  /**
   * Retries after a failure whose outcome is unknown (timeout, 5xx). Default 2 for GET, 0 otherwise:
   * a write is repeated only when the caller says it is safe. 429 is always retried (the server did nothing).
   */
  retries?: number;
  /** Used in error messages instead of the URL path. Set it when the path itself is a secret. */
  label?: string;
}

const BREAKER = { failures: 3, windowMs: 10 * 60_000, openMs: 5 * 60_000 };

/** Replaceable in tests. */
export const deps = { fetch: (url: string, init: RequestInit) => fetch(url, init), sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };

export async function breakerOpenUntil(provider: string): Promise<string | null> {
  const s = await one<{ open_until: string | null }>('SELECT open_until FROM provider_state WHERE provider = ?', provider);
  return s?.open_until && s.open_until > now() ? s.open_until : null;
}

/** Count a failure inside a sliding window; open the breaker when there are too many. Shared with src/model/llm.ts. */
export async function recordFailure(provider: string): Promise<void> {
  const t = Date.now();
  const at = new Date(t).toISOString();
  const windowStart = new Date(t - BREAKER.windowMs).toISOString();
  const s = await one<{ failures: number }>(
    `INSERT INTO provider_state (provider, failures, window_started_at, updated_at) VALUES (?, 1, ?, ?)
     ON CONFLICT (provider) DO UPDATE SET
       failures = CASE WHEN provider_state.window_started_at IS NULL OR provider_state.window_started_at < ? THEN 1 ELSE provider_state.failures + 1 END,
       window_started_at = CASE WHEN provider_state.window_started_at IS NULL OR provider_state.window_started_at < ? THEN EXCLUDED.window_started_at ELSE provider_state.window_started_at END,
       updated_at = EXCLUDED.updated_at
     RETURNING failures`,
    provider,
    at,
    at,
    windowStart,
    windowStart,
  );
  if (s && Number(s.failures) >= BREAKER.failures) {
    const until = new Date(t + BREAKER.openMs).toISOString();
    await run('UPDATE provider_state SET open_until = ?, failures = 0, window_started_at = NULL WHERE provider = ?', until, provider);
    log.warn('circuit opened', { provider, until });
  }
}

export const recordSuccess = (provider: string) =>
  run('UPDATE provider_state SET failures = 0, window_started_at = NULL, open_until = NULL, updated_at = ? WHERE provider = ? AND (failures > 0 OR open_until IS NOT NULL)', now(), provider);

/** A person closes a breaker after fixing the cause. */
export const resetBreaker = (provider: string) => run('DELETE FROM provider_state WHERE provider = ?', provider);

/** Call a provider and return the parsed JSON body (or text when it is not JSON). */
export async function request<T = any>(provider: string, url: string, opts: RequestOptions = {}): Promise<T> {
  const open = await breakerOpenUntil(provider);
  if (open) throw new CircuitOpenError(provider, open);

  const method = opts.method ?? 'GET';
  const retries = opts.retries ?? (method === 'GET' ? 2 : 0);
  const u = new URL(url);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
  const where = opts.label ?? u.pathname;
  const hasBody = opts.body !== undefined;
  const init: RequestInit = {
    method,
    headers: { accept: 'application/json', ...(hasBody ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    body: opts.body instanceof URLSearchParams ? opts.body.toString() : hasBody ? JSON.stringify(opts.body) : undefined,
  };

  let unknownTries = 0;
  let rateTries = 0;
  /** After an outcome-unknown failure: true when another try is allowed (after a backoff). */
  const retryUnknown = async () => {
    await recordFailure(provider);
    if (unknownTries++ >= retries) return false;
    await deps.sleep(500 * 2 ** unknownTries * (0.5 + Math.random()));
    return true;
  };
  for (;;) {
    let res: Response;
    try {
      res = await deps.fetch(u.toString(), { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
    } catch (e) {
      // Timeout or network error: the request may or may not have arrived.
      if (await retryUnknown()) continue;
      throw new HttpError(provider, 0, `${provider} ${method} ${where}: ${(e as Error).name === 'TimeoutError' ? 'timed out' : 'network error'}`, false);
    }

    if (res.ok) {
      await recordSuccess(provider);
      const text = await res.text();
      try {
        return (text ? JSON.parse(text) : null) as T;
      } catch {
        return text as T;
      }
    }

    const body = (await res.text().catch(() => '')).slice(0, 500);
    if (res.status === 429 && rateTries++ < 3) {
      const after = Number(res.headers.get('retry-after'));
      await deps.sleep(Math.min(60_000, Number.isFinite(after) && after > 0 ? after * 1000 : 1000 * 2 ** rateTries));
      continue;
    }
    if (res.status >= 500) {
      if (await retryUnknown()) continue;
      throw new HttpError(provider, res.status, `${provider} ${method} ${where}: ${res.status}`, false, body);
    }
    // 4xx: the provider refused the request, so nothing happened. Not a provider outage.
    throw new HttpError(provider, res.status, `${provider} ${method} ${where}: ${res.status} ${body.slice(0, 200)}`, true, body);
  }
}
