import { z } from 'zod';

export const MAX_DROP_CHARS = 12_000;
const text = (n: number) => z.string().trim().min(1).max(n).refine(s => !s.includes('\0'));
export const planSchema = z.object({
  version: z.literal(1),
  name: text(80),
  idea: text(MAX_DROP_CHARS),
  days: z.number().int().min(1).max(30),
  targetCalls: z.number().int().min(1).max(1000),
  prototype: z.enum(['none', 'time-estimator']),
}).strict();
export type CompanyPlan = z.infer<typeof planSchema>;

// Permissions and budget are chosen locally and never accepted from a fork.
export const launchSchema = z.object({
  plans: z.array(planSchema).min(1).max(10),
  budgetUsd: z.number().finite().positive().max(10000),
  deskOnly: z.boolean(),
}).strict();
