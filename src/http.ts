// The one way Pivot calls an outside service: a timeout on every call, retries
// with backoff where repeating is safe, and a circuit breaker per provider
// that every worker shares (it lives in the database).

import { now, one, run } from './db';
import { log } from './log';

export class HttpError extends Error {
  /** True when the error proves the request had no effect (it was refused, or never left). */
  definite: boolean;
  constructor(
    public provider: string,
    public status: number,
    message: string,
    definite: boolean,
    public body?: string,
  ) {
    super(message);
    this.definite = definite;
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
   * How many times to try again after a failure whose outcome is unknown
   * (timeout, 5xx). Defaults to 2 for GET and 0 otherwise: a write is only
   * repeated when the caller says it is safe. 429 is always retried, since
   * the server did nothing.
   */
  retries?: number;
  /** Used in error messages instead of the URL path. Set it when the path itself is a secret. */
  label?: string;
}

const BREAKER = { failures: 3, windowMs: 10 * 60_000, openMs: 5 * 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Replaceable in tests. */
export const deps = { fetch: (url: string, init: RequestInit) => fetch(url, init), sleep };

interface ProviderState {
  provider: string;
  failures: number;
  window_started_at: string | null;
  open_until: string | null;
}

export async function breakerOpenUntil(provider: string): Promise<string | null> {
  const s = await one<ProviderState>('SELECT * FROM provider_state WHERE provider = ?', provider);
  return s?.open_until && s.open_until > now() ? s.open_until : null;
}

async function recordFailure(provider: string): Promise<void> {
  const t = Date.now();
  const windowStart = new Date(t - BREAKER.windowMs).toISOString();
  // Count failures inside a sliding window; open the breaker when there are too many.
  const s = await one<ProviderState>(
    `INSERT INTO provider_state (provider, failures, window_started_at, updated_at) VALUES (?, 1, ?, ?)
     ON CONFLICT (provider) DO UPDATE SET
       failures = CASE WHEN provider_state.window_started_at IS NULL OR provider_state.window_started_at < ? THEN 1 ELSE provider_state.failures + 1 END,
       window_started_at = CASE WHEN provider_state.window_started_at IS NULL OR provider_state.window_started_at < ? THEN EXCLUDED.window_started_at ELSE provider_state.window_started_at END,
       updated_at = EXCLUDED.updated_at
     RETURNING *`,
    provider,
    new Date(t).toISOString(),
    new Date(t).toISOString(),
    windowStart,
    windowStart,
  );
  if (s && s.failures >= BREAKER.failures) {
    const until = new Date(t + BREAKER.openMs).toISOString();
    await run('UPDATE provider_state SET open_until = ?, failures = 0, window_started_at = NULL WHERE provider = ?', until, provider);
    log.warn('circuit opened', { provider, until });
  }
}

const recordSuccess = (provider: string) =>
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
  const init: RequestInit = {
    method,
    headers: { accept: 'application/json', ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  };

  let unknownTries = 0;
  let rateTries = 0;
  for (;;) {
    let res: Response;
    try {
      res = await deps.fetch(u.toString(), { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
    } catch (e) {
      // Timeout or network error: the request may or may not have arrived.
      await recordFailure(provider);
      if (unknownTries++ < retries) {
        await deps.sleep(500 * 2 ** unknownTries * (0.5 + Math.random()));
        continue;
      }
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
      await recordFailure(provider);
      if (unknownTries++ < retries) {
        await deps.sleep(500 * 2 ** unknownTries * (0.5 + Math.random()));
        continue;
      }
      throw new HttpError(provider, res.status, `${provider} ${method} ${where}: ${res.status}`, false, body);
    }
    // 4xx: the provider refused the request, so nothing happened. Not a provider outage.
    throw new HttpError(provider, res.status, `${provider} ${method} ${where}: ${res.status} ${body.slice(0, 200)}`, true, body);
  }
}
