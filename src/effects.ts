// The effects ledger: every action on the outside world goes through effect().
//
// Before the call, a row is written under a key that names the action
// ("instantly.campaign.create:<test>:<variant>"). Then:
//   - the call succeeds      -> the result is stored; any later call with the
//                               same key returns that result and does nothing
//   - the call is refused    -> recorded as failed; a retry may try again
//   - the outcome is unknown -> (timeout, crash mid-call) an action that is
//                               safe to repeat is retried; one that is not
//                               (creating a campaign, sending) is marked
//                               "uncertain" and stops until a person has
//                               looked. Pivot never guesses about a send.
//
// The ledger is also the audit log and the record of money spent.

import { config } from './config';
import { insertIfAbsent, newId, now, one, run } from './db';

export interface EffectRow {
  id: string;
  idempotency_key: string;
  kind: string;
  provider: string;
  test_id: string | null;
  run_id: string | null;
  status: 'pending' | 'done' | 'failed' | 'uncertain';
  request_json: string | null;
  response_json: string | null;
  error: string | null;
  cost_usd: number;
  created_at: string;
  finished_at: string | null;
}

/** The outcome of an outside action is unknown. A person must resolve it; do not retry. */
export class UncertainEffectError extends Error {
  constructor(
    public key: string,
    public kind: string,
    detail: string,
  ) {
    super(`It is not known whether "${kind}" happened (${detail}). Check the provider, then resolve effect ${key}.`);
  }
}

/** Another attempt at the same action is still in flight. Try again later. */
export class EffectInFlightError extends Error {
  constructor(public key: string) {
    super(`Effect ${key} is already in flight`);
  }
}

/**
 * An error that proves nothing happened on the other side (the request was
 * refused or never left). Throw it, or an error with `definite: true`, from
 * the action to allow a clean retry.
 */
export const isDefiniteFailure = (e: unknown): boolean => !!(e && typeof e === 'object' && (e as { definite?: boolean }).definite === true);

export interface EffectOptions<T> {
  /** Names this exact action. The same key never acts twice. */
  key: string;
  kind: string;
  provider: string;
  testId?: string | null;
  runId?: string | null;
  /** What is being asked, for the audit log. No secrets, no more personal data than needed. */
  request?: unknown;
  /**
   * True when repeating the call is harmless (a read, or a write the provider
   * de-duplicates). False for anything that creates, sends or spends.
   */
  repeatable: boolean;
  /** Money this action cost, from its result. */
  cost?: (result: T) => number;
  /** A pending row older than this is taken to be from a crashed attempt. */
  staleMs?: number;
}

export async function effect<T>(opts: EffectOptions<T>, action: () => Promise<T>): Promise<T> {
  const staleMs = opts.staleMs ?? config.jobLeaseMs;
  const fresh = await insertIfAbsent('effects', {
    id: newId('e'),
    idempotency_key: opts.key,
    kind: opts.kind,
    provider: opts.provider,
    test_id: opts.testId ?? null,
    run_id: opts.runId ?? null,
    status: 'pending',
    request_json: opts.request === undefined ? null : JSON.stringify(opts.request),
    cost_usd: 0,
    created_at: now(),
  });

  if (!fresh) {
    const row = (await one<EffectRow>('SELECT * FROM effects WHERE idempotency_key = ?', opts.key))!;
    if (row.status === 'done') return JSON.parse(row.response_json ?? 'null') as T;
    if (row.status === 'uncertain') throw new UncertainEffectError(opts.key, opts.kind, row.error ?? 'outcome unknown');
    if (row.status === 'pending') {
      if (Date.now() - Date.parse(row.created_at) < staleMs) throw new EffectInFlightError(opts.key);
      // The attempt that wrote this row died mid-call.
      if (!opts.repeatable) {
        await run("UPDATE effects SET status = 'uncertain', error = ?, finished_at = ? WHERE id = ? AND status = 'pending'", 'the worker stopped during the call', now(), row.id);
        throw new UncertainEffectError(opts.key, opts.kind, 'the worker stopped during the call');
      }
    }
    // failed, or a stale repeatable pending: take it over. Only one caller wins.
    const took = await run("UPDATE effects SET status = 'pending', error = NULL, created_at = ?, run_id = ? WHERE id = ? AND status = ?", now(), opts.runId ?? null, row.id, row.status);
    if (!took) throw new EffectInFlightError(opts.key);
  }

  let result: T;
  try {
    result = await action();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (isDefiniteFailure(e) || opts.repeatable) {
      await run("UPDATE effects SET status = 'failed', error = ?, finished_at = ? WHERE idempotency_key = ?", message.slice(0, 2000), now(), opts.key);
      throw e;
    }
    await run("UPDATE effects SET status = 'uncertain', error = ?, finished_at = ? WHERE idempotency_key = ?", message.slice(0, 2000), now(), opts.key);
    throw new UncertainEffectError(opts.key, opts.kind, message);
  }

  const cost = opts.cost ? opts.cost(result) : 0;
  await run(
    "UPDATE effects SET status = 'done', response_json = ?, cost_usd = ?, finished_at = ? WHERE idempotency_key = ?",
    JSON.stringify(result ?? null),
    Number.isFinite(cost) ? cost : 0,
    now(),
    opts.key,
  );
  return result;
}

/**
 * A person settles an uncertain effect after checking the provider:
 * "done" (it did happen; give the result so later steps can use it) or
 * "failed" (it did not; the action may run again).
 */
export async function resolveEffect(key: string, outcome: 'done' | 'failed', response?: unknown): Promise<void> {
  const changed =
    outcome === 'done'
      ? await run("UPDATE effects SET status = 'done', response_json = ?, finished_at = ? WHERE idempotency_key = ? AND status = 'uncertain'", JSON.stringify(response ?? null), now(), key)
      : await run("UPDATE effects SET status = 'failed', finished_at = ? WHERE idempotency_key = ? AND status = 'uncertain'", now(), key);
  if (!changed) throw new Error(`No uncertain effect with key ${key}`);
}
