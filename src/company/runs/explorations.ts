import { z } from 'zod';
import { all, insert, newId, now, one, run, tx } from '../../core/db';
import { complete, enqueue } from '../../core/jobs';
import { generateJson, type CostSink } from '../../model/llm';
import { exa, type ExaResult } from '../../tools/exa';
import type { JobHandler } from '../../core/worker';
import type { CompanyPlan } from './company-plan';

export const explorationSchema = z
  .object({
    kind: z.enum(['note', 'population', 'intent']),
    prompt: z
      .string()
      .trim()
      .min(5)
      .max(60000)
      .refine((t) => !t.includes('\0')),
    budgetUsd: z.number().positive().max(50),
  })
  .strict();
type Input = z.infer<typeof explorationSchema>;
const pitch = z.object({ name: z.string().trim().min(1).max(80), idea: z.string().trim().min(10).max(3500) });
const ranked = pitch.extend({ indices: z.array(z.number().int().nonnegative()).min(1) });
const score = z.number().int().min(1).max(5);
const need = z.object({
  index: z.number().int().nonnegative(),
  quote: z.string().trim().min(20).max(240),
  action: z.string().trim().min(10).max(350),
  blatancy: score,
  deliverability: score,
});
export interface Source {
  domain: string;
  url: string;
  quote: string;
  action: string;
  published: string;
  score: number;
}
export interface Proposal {
  plan: CompanyPlan;
  sources: Source[];
}
const compact = (s: string) => s.replace(/\s+/g, ' ').trim();
const plan = (p: z.infer<typeof pitch>): CompanyPlan => ({ version: 1, name: p.name, idea: p.idea, days: 7, targetCalls: 3, prototype: 'none' });

export function verifySource(page: ExaResult | undefined, n: z.infer<typeof need>, at = Date.now()): Source | null {
  if (!page?.published || !compact(page.text).includes(compact(n.quote))) return null;
  const age = at - Date.parse(page.published);
  if (!Number.isFinite(age) || age < 0 || age > 90 * 86400000 || n.blatancy < 4 || n.deliverability < 3) return null;
  let u: URL;
  try {
    u = new URL(page.url);
  } catch {
    return null;
  }
  const domain = u.hostname.replace(/^www\./, '');
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.port ||
    !domain.includes('.') ||
    !/[a-z]$/.test(domain) ||
    /(^|\.)(reddit\.com|linkedin\.com|indeed\.com|facebook\.com|x\.com|ycombinator\.com|greenhouse\.io|lever\.co|gov|local)$/.test(domain)
  )
    return null;
  if (/@|https?:|[<>{}]|\d{3}[. -]\d{3}[. -]\d{4}/i.test(n.quote + n.action)) return null;
  return {
    domain,
    url: u.href,
    quote: compact(n.quote),
    action: compact(n.action),
    published: new Date(page.published).toISOString(),
    score: n.blatancy * n.deliverability,
  };
}

export async function explore(input: Input, ctx: CostSink, deps = { generateJson, exa }): Promise<Proposal[]> {
  const ask = deps.generateJson;
  if (input.kind === 'note') {
    const { ideas } = await ask({
      ctx,
      playbook: 'split-note',
      input: { note: input.prompt },
      schema: z.object({ ideas: z.array(pitch).max(10) }),
      maxTokens: 6000,
    });
    return ideas.map((i) => ({ plan: plan(i), sources: [] }));
  }
  const { queries } = await ask({
    ctx,
    playbook: 'triage-demand',
    model: 'fast',
    input: { kind: input.kind, population: input.prompt },
    schema: z.object({ queries: z.array(z.string().min(4).max(240)).max(8) }),
  });
  const seen = new Set<string>();
  const verified: Source[] = [];
  for (const query of new Set(queries)) {
    const result = await deps.exa.search(query, { numResults: 5, maxCharacters: 3500 });
    await ctx.addCost(result.costUsd, 'Exa search');
    const pages = result.results.filter((p) => p.text && p.published && !seen.has(p.url));
    if (!pages.length) continue;
    for (const p of pages) seen.add(p.url);
    const { needs } = await ask({
      ctx,
      playbook: 'verify-demand',
      model: 'fast',
      input: { query, pages: pages.map((p, index) => ({ ...p, index })) },
      schema: z.object({ needs: z.array(need).max(5) }),
    });
    for (const n of needs) {
      const source = verifySource(pages[n.index], n);
      if (source) verified.push(source);
    }
  }
  const sources = verified.sort((a, b) => b.score - a.score).filter((s, i, a) => a.findIndex((x) => x.domain === s.domain) === i);
  if (!sources.length) return [];
  const { offers } = await ask({
    ctx,
    playbook: 'distill-demand',
    input: sources.map((s, index) => ({ ...s, index })),
    schema: z.object({ offers: z.array(ranked).max(10) }),
  });
  const assigned = new Set<number>();
  return offers
    .map((o) => ({
      plan: plan(o),
      sources: sources.filter((_, i) => {
        if (assigned.has(i) || !o.indices.includes(i)) return false;
        assigned.add(i);
        return true;
      }),
    }))
    .filter((p) => p.sources.length)
    .sort((a, b) => b.sources[0].score - a.sources[0].score);
}

export function queueExploration(workspaceId: string, input: Input) {
  return tx(async () => {
    const id = newId('ex');
    const job = await enqueue({ kind: 'explore.' + id, payload: { id }, maxAttempts: 1 });
    if (!job) throw new Error('Could not queue exploration');
    await insert('explorations', {
      id,
      workspace_id: workspaceId,
      kind: input.kind,
      prompt: input.prompt,
      budget_usd: input.budgetUsd,
      job_id: job.id,
      created_at: now(),
    });
    return id;
  });
}
interface Exploration {
  id: string;
  kind: Input['kind'];
  prompt: string;
  budget_usd: number;
  spent_usd: number;
  status: string;
  result_json: string | null;
  created_at: string;
}
export async function explorationList(workspaceId: string) {
  const rows = await all<Exploration>(
    `SELECT e.id,e.kind,e.created_at,e.spent_usd,e.budget_usd,e.result_json,j.status
    FROM explorations e JOIN jobs j ON j.id=e.job_id WHERE e.workspace_id=? ORDER BY e.created_at DESC LIMIT 15`,
    workspaceId,
  );
  return rows.map(({ result_json, ...r }) => ({ ...r, proposals: JSON.parse(result_json ?? '[]') as Proposal[] }));
}
export const explorationJob: JobHandler = async (job, worker) => {
  const row = await one<Exploration>('SELECT * FROM explorations WHERE job_id=?', job.id);
  if (!row || row.result_json) return complete(job, worker);
  const proposals = await explore(
    { kind: row.kind, prompt: row.prompt, budgetUsd: row.budget_usd },
    {
      log() {},
      async addCost(usd) {
        if (!Number.isFinite(usd) || usd < 0) throw new Error('Unknown research cost');
        await run('UPDATE explorations SET spent_usd=spent_usd+? WHERE id=?', usd, row.id);
        row.spent_usd += usd;
        if (row.spent_usd >= row.budget_usd) throw new Error('Research budget reached. Stopped before the next call.');
      },
    },
  );
  await tx(async () => {
    await run('UPDATE explorations SET result_json=? WHERE id=?', JSON.stringify(proposals), row.id);
    await complete(job, worker);
  });
};

export async function loadProposals(workspaceId: string, id: string, indices: number[]) {
  const row = await one<{ result_json: string }>('SELECT result_json FROM explorations WHERE workspace_id=? AND id=?', workspaceId, id);
  if (!row?.result_json) return null;
  const options: Proposal[] = JSON.parse(row.result_json);
  if (!indices.length || indices.length > 10 || new Set(indices).size !== indices.length || indices.some((i) => !Number.isInteger(i) || !options[i]))
    return null;
  return indices.map((i) => options[i]);
}
