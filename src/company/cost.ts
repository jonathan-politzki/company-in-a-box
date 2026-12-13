// One way for the company layer to spend a company's money. Every model call a company makes outside a stage
// (an agent run, a brief, a prototype, a reply draft, an apprentice) is charged to the same tests.spent_usd the
// engine charges, and is refused once the company has spent its budget, exactly as the engine pauses a stage.

import { getTest, run } from '../core/db';
import type { CostSink } from '../model/llm';
import { log } from '../core/log';

/** Thrown before any work when a company has no budget left. */
export class BudgetSpentError extends Error {
  constructor(spentUsd: number, budgetUsd: number) {
    super(`This company has spent its budget ($${spentUsd.toFixed(2)} of $${budgetUsd.toFixed(2)}). Raise the budget to continue.`);
    this.name = 'BudgetSpentError';
  }
}

/**
 * The cost sink for work done for one company. Throws BudgetSpentError if the budget is already spent.
 * `onCost` lets a caller keep its own tally as well (an agent's own budget, a run's cost).
 */
export async function companyCostSink(
  testId: string,
  label: string,
  fields: Record<string, unknown> = {},
  onCost?: (usd: number) => Promise<void> | void,
): Promise<CostSink> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  if (Number(test.spent_usd) >= Number(test.budget_usd)) throw new BudgetSpentError(Number(test.spent_usd), Number(test.budget_usd));
  return {
    log: (line) => log.info(label, { test: testId, ...fields, line }),
    async addCost(usd) {
      if (!(usd > 0)) return;
      await run('UPDATE tests SET spent_usd = spent_usd + ? WHERE id = ?', usd, testId);
      await onCost?.(usd);
    },
  };
}
