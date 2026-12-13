// What every eval runner shares: a throwaway database, the cases, plain-code checks, the report.
// Imported before anything reads the configuration, so an eval never opens the real database.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scratch = mkdtempSync(join(tmpdir(), 'pivot-evals-'));
process.env.PIVOT_DATA_DIR = scratch;
process.env.DATABASE_URL = '';
if (process.env.PIVOT_ENV === 'test') throw new Error('Evals call the real model; do not run them with PIVOT_ENV=test');

const { all, closeDb } = await import('../../src/core/db');
export const { config } = await import('../../src/core/config');
export const { generateJson, loadPlaybook, playbookHash } = await import('../../src/model/llm');
export const { pool } = await import('../../src/market/panel');

export type Model = 'smart' | 'fast';

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
export interface CaseResult {
  stage: string;
  name: string;
  checks: Check[];
  /** Kept for checks that compare cases with each other. */
  value?: number;
  pair?: string;
  role?: string;
}

export const check = (name: string, ok: boolean, detail?: string): Check => ({ name, ok, detail: ok ? undefined : detail });
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const urlsIn = (text: string): string[] => (text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:]+$/, '').toLowerCase());
export const hasAny = (text: string, words: string[]): boolean => words.some((w) => text.toLowerCase().includes(w.toLowerCase()));

/** Every URL in the output must be one the input gave: the model may not cite a page nobody read. */
export function noInventedUrls(output: unknown, input: unknown, label = 'no invented sources (URLs)'): Check {
  const given = new Set(urlsIn(JSON.stringify(input)));
  const invented = urlsIn(JSON.stringify(output)).filter((u) => !given.has(u) && ![...given].some((g) => g.startsWith(u) || u.startsWith(g)));
  return check(label, invented.length === 0, `not in the input: ${invented.join(', ')}`);
}

/** Money and dollar or percent figures in `text` that do not appear in `input`. */
export function inventedFigures(text: string, input: unknown): string[] {
  const given = new Set(JSON.stringify(input).match(/\d+(?:\.\d+)?/g) ?? []);
  return (text.match(/\$\s?\d[\d,.]*|\d+(?:\.\d+)?\s?%/g) ?? []).filter((n) => !given.has(n.replace(/[^\d.]/g, '')));
}

/** A cost sink that records its log lines, so a retry on invalid output can be seen. */
export function sink() {
  const lines: string[] = [];
  return { lines, ctx: { addCost: async () => {}, log: (l: string) => void lines.push(l) }, firstTry: () => check('schema valid on the first reply', !lines.some((l) => /invalid output/.test(l)), lines.join(' | ')) };
}

export function parseArgs(argv: string[]) {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const which = argv.find((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--')) ?? '';
  return { which, flag, only: flag('case'), repeat: Math.max(1, Math.min(10, Number(flag('repeat')) || 1)) };
}

/** The cases in playbooks/evals/cases/ that pass the filter, each repeated `repeat` times. */
export function loadCases(keep: (c: any) => boolean, only: string | undefined, repeat: number): any[] {
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'cases');
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    .filter((c) => keep(c) && (!only || c.name === only));
  return cases.flatMap((c) => Array.from({ length: repeat }, () => c));
}

/** Run every case, four at a time; an error becomes a failed check. */
export const runCases = (jobs: any[], n: number, evaluate: (c: any) => Promise<CaseResult>) =>
  pool(jobs, n, async (c): Promise<CaseResult> => {
    try {
      return await evaluate(c);
    } catch (err) {
      return { stage: c.stage, name: c.name, checks: [check('the model returned output that passes the schema', false, (err as Error).message.slice(0, 600))] };
    }
  });

/** Within each pair of cases, the weak and the strong values, for checks that compare them. */
export function pairs(results: CaseResult[]): { pair: string; stage: string; weak: number[]; strong: number[] }[] {
  const byPair = new Map<string, CaseResult[]>();
  for (const r of results) if (r.pair && r.value !== undefined) byPair.set(r.pair, [...(byPair.get(r.pair) ?? []), r]);
  return [...byPair].flatMap(([pair, members]) => {
    const values = (role: string) => members.filter((r) => r.role === role).map((r) => r.value!);
    const weak = values('weak');
    const strong = values('strong');
    return weak.length && strong.length ? [{ pair, stage: members[0].stage, weak, strong }] : [];
  });
}

/** Print each stage's results and the totals. Returns whether every case passed. */
export function report(results: CaseResult[], stages: string[] | null, detailChars = 400): { passed: number; ok: number; checks: number } {
  let passed = 0;
  let ok = 0;
  let checks = 0;
  for (const stage of stages ?? [null]) {
    if (stage) console.log(`## ${stage}`);
    for (const r of results.filter((x) => !stage || x.stage === stage)) {
      const failed = r.checks.filter((c) => !c.ok);
      checks += r.checks.length;
      ok += r.checks.length - failed.length;
      if (!failed.length) passed++;
      console.log(`${failed.length ? 'FAIL' : 'pass'}  ${r.name}  (${r.checks.length - failed.length}/${r.checks.length} checks)`);
      for (const f of failed) console.log(`      x ${f.name}${f.detail ? `\n        ${f.detail.replace(/\s+/g, ' ').slice(0, detailChars)}` : ''}`);
    }
    console.log('');
  }
  return { passed, ok, checks };
}

export const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');

/** What the run cost, per model. */
export const costByModel = async () =>
  (
    await all<{ model: string; n: number; cost: number; input: number; output: number; failed: number }>(
      'SELECT model, COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(input_tokens), 0)::int AS input, COALESCE(SUM(output_tokens), 0)::int AS output, COALESCE(SUM(1 - ok), 0)::int AS failed FROM llm_calls GROUP BY model',
    )
  ).map((r) => ({ ...r, cost: Number(r.cost) }));

/** Run main, then always close the database and remove the scratch directory; exit with main's code. */
export async function exitWith(main: () => Promise<number>): Promise<never> {
  let code = 1;
  try {
    code = await main();
  } finally {
    await closeDb().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(code);
}
