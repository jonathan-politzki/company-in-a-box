// One way for the company layer to spend a company's money. Every model call a company makes outside a stage
// (an agent run, a brief, a prototype, a reply draft, an apprentice) is charged to the same tests.spent_usd the
// engine charges, and is refused once the company has spent its budget, exactly as the engine pauses a stage.
//
// Concurrency safety: companyCostSink() atomically reserves an estimated budget slice in Postgres before work
// starts (UPDATE ... WHERE spent_usd + reserve <= budget_usd RETURNING ...). Concurrent operations serialize
// on the row lock so two simultaneous calls cannot both slip past the cap. Actual spend reconciles against
// the reservation via addCost(), and release() refunds any unused reserved portion in a finally block.

import { getTest, one, run } from '../core/db';
import type { CostSink } from '../model/llm';
import { log } from '../core/log';

/** Default upfront reservation per operation when a caller does not pass an explicit estimate. */
export const DEFAULT_RESERVE_USD = 0.05;

/** Thrown before any work when a company has no budget left (or cannot fit the reservation). */
export class BudgetSpentError extends Error {
  constructor(spentUsd: number, budgetUsd: number) {
    super(`This company has spent its budget ($${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}). Raise the budget to continue.`);
    this.name = 'BudgetSpentError';
  }
}

export interface CompanyCostSink extends CostSink {
  /** Amount atomically reserved against tests.spent_usd when this sink was acquired. */
  readonly reservedUsd: number;
  /** Refund any unused portion of the reservation. Idempotent; safe to call in finally. */
  release(): Promise<void>;
}

/**
 * The cost sink for work done for one company. Atomically reserves `reserveUsd` against `tests.spent_usd`
 * before work begins and throws BudgetSpentError if the reservation would exceed `tests.budget_usd`.
 * `onCost` lets a caller keep its own tally as well (an agent's own budget, a run's cost).
 */
export async function companyCostSink(
  testId: string,
  label: string,
  fields: Record<string, unknown> = {},
  onCost?: (usd: number) => Promise<void> | void,
  opts: { reserveUsd?: number } = {},
): Promise<CompanyCostSink> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);

  const budgetUsd = Number(test.budget_usd);
  const reserveUsd =
    opts.reserveUsd !== undefined
      ? Math.max(0.0001, Number(opts.reserveUsd))
      : Math.min(DEFAULT_RESERVE_USD, Math.max(0.01, budgetUsd * 0.1));

  // Atomic conditional reservation: Postgres locks the tests row so concurrent callers cannot both
  // pass the budget check when remaining headroom only fits one operation.
  const reserved = await one<{ spent_usd: number; budget_usd: number }>(
    `UPDATE tests
        SET spent_usd = spent_usd + ?
      WHERE id = ?
        AND spent_usd + ? <= budget_usd + 1e-9
      RETURNING spent_usd, budget_usd`,
    reserveUsd,
    testId,
    reserveUsd,
  );
  if (!reserved) {
    const latest = await getTest(testId);
    throw new BudgetSpentError(Number(latest?.spent_usd ?? test.spent_usd), Number(latest?.budget_usd ?? budgetUsd));
  }

  let remainingReserve = reserveUsd;

  return {
    reservedUsd: reserveUsd,
    log: (line) => log.info(label, { test: testId, ...fields, line }),
    async addCost(usd) {
      if (!(usd > 0)) return;
      const covered = Math.min(remainingReserve, usd);
      remainingReserve = Math.max(0, remainingReserve - covered);
      const overage = usd - covered;
      if (overage > 1e-9) {
        await run('UPDATE tests SET spent_usd = spent_usd + ? WHERE id = ?', overage, testId);
      }
      await onCost?.(usd);
    },
    async release() {
      if (remainingReserve <= 1e-9) {
        remainingReserve = 0;
        return;
      }
      const refund = remainingReserve;
      remainingReserve = 0;
      await run('UPDATE tests SET spent_usd = GREATEST(0, spent_usd - ?) WHERE id = ?', refund, testId);
    },
  };
}
