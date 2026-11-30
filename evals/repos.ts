// Evals for the capability index: the gate, the capability card and the gap.
//
//   npx tsx evals/repos.ts <repo-gate|capability-card|repo-gap|all> [--gap-model fast|smart] [--case <name>] [--repeat <n>]
//
// The cases in evals/cases/ with these stages are real projects frozen from
// GitHub (metadata and the opening of the README). The calibration the index
// must hold: yc-software/qm (a proven team product nobody sells) scores clearly
// high; a project whose company already sells a cloud (supabase, posthog)
// scores clearly low; an awesome-list is refused at the gate before any model
// call. Each case is built with the same code the index uses (decideGate,
// draftCard, gapInput, finalGapScore) and checked in plain code.
//
// Run by hand; it costs money (cents: the card is on the fast model) and is
// not part of `npm test`. It uses a throwaway database, never data/.
// Kept apart from evals/run.ts so the two can change independently; the cases
// share evals/cases/.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'pivot-evals-repos-'));
process.env.PIVOT_DATA_DIR = scratch;
process.env.DATABASE_URL = '';
if (process.env.PIVOT_ENV === 'test') throw new Error('Evals call the real model; do not run them with PIVOT_ENV=test');

const { config } = await import('../src/config');
const { all, closeDb } = await import('../src/db');
const { generateJson, loadPlaybook, playbookHash } = await import('../src/llm');
const { decideGate } = await import('../src/capabilities/gate');
const { draftCard, cardText, sellAngleIdea } = await import('../src/capabilities/card');
const { gapInput, gapSchema, finalGapScore, GAP_CANDIDATE_THRESHOLD } = await import('../src/repos/index-job');
const { classifyLicense } = await import('../src/repos/license');

type Stage = 'repo-gate' | 'capability-card' | 'repo-gap';
const STAGES: Stage[] = ['repo-gate', 'capability-card', 'repo-gap'];
const PAIR_MARGIN = 35;

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
interface CaseResult {
  stage: Stage;
  name: string;
  checks: Check[];
  value?: number;
  pair?: string;
  role?: string;
}
const check = (name: string, ok: boolean, detail?: string): Check => ({ name, ok, detail: ok ? undefined : detail });
const hasAny = (text: string, words: string[]) => words.some((w) => text.toLowerCase().includes(w.toLowerCase()));
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const urlsIn = (t: string) => (t.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:]+$/, '').toLowerCase());
function noInventedUrls(output: unknown, input: unknown): Check {
  const given = new Set(urlsIn(JSON.stringify(input)));
  const invented = urlsIn(JSON.stringify(output)).filter((u) => !given.has(u) && ![...given].some((g) => g.startsWith(u) || u.startsWith(g)));
  return check('no invented links', invented.length === 0, invented.join(', '));
}

/** A repos row from a case. */
function repoOf(c: any): any {
  const p = c.project;
  return {
    id: `rp_${p.full_name.replace(/\W/g, '')}`,
    full_name: p.full_name,
    url: `https://github.com/${p.full_name}`,
    description: p.description,
    homepage: p.homepage,
    language: p.language,
    topics_json: JSON.stringify(p.topics ?? []),
    stars: p.stars,
    forks: p.forks,
    open_issues: p.open_issues,
    stars_per_day: p.stars_per_day,
    license_spdx: p.license_spdx,
    license_class: classifyLicense(p.license_spdx),
    owner_type: p.owner_type,
    owner_login: p.full_name.split('/')[0],
    has_commercial_offering: null,
    gtm_gap_score: null,
    gtm_gap_reason: null,
    readme_excerpt: c.readme_excerpt,
    repo_created_at: p.repo_created_at,
    pushed_at: p.pushed_at,
    status: 'indexed',
    first_seen_at: '2026-11-29T00:00:00Z',
    fetched_at: '2026-11-29T00:00:00Z',
  };
}
const AT = Date.parse('2026-11-29T12:00:00Z');
const gateOf = (c: any) => {
  const r = repoOf(c);
  return decideGate({ full_name: r.full_name, description: r.description, topics: c.project.topics ?? [], stars: r.stars, license_spdx: r.license_spdx, license_class: r.license_class, pushed_at: r.pushed_at, stars_per_day: r.stars_per_day }, { readme: c.readme_excerpt, contributors: null }, AT);
};

function lines() {
  const out: string[] = [];
  return { out, ctx: { addCost: async () => {}, log: (l: string) => void out.push(l) } };
}

async function evalGate(c: any): Promise<CaseResult> {
  const d = gateOf(c);
  const e = c.expect ?? {};
  const checks = [check(`the gate says ${e.gate}`, d.verdict === e.gate, `${d.verdict}: ${d.reasons.join(' | ')}`)];
  if (e.reason) checks.push(check(`the reason names it (${e.reason})`, d.reasons.some((r) => r.includes(e.reason)), d.reasons.join(' | ')));
  return { stage: 'repo-gate', name: `${c.name} (${d.verdict})`, checks };
}

async function evalCard(c: any): Promise<CaseResult> {
  const repo = repoOf(c);
  const { out, ctx } = lines();
  const card = await draftCard(repo, { url: `${repo.url}#readme`, text: c.readme_excerpt }, null, { generateJson, ctx });
  const e = c.expect ?? {};
  const name = repo.full_name.split('/')[1].toLowerCase();
  const text = cardText(card, repo);
  const checks: Check[] = [
    check('schema valid on the first reply', !out.some((l) => /invalid output/.test(l)), out.join(' | ')),
    check('the summary is one sentence', (card.summary.match(/[.!?](\s|$)/g) ?? []).length <= 1, card.summary),
    check('the summary does not name the project', !card.summary.toLowerCase().includes(name), card.summary),
    check('capabilities are verbs with objects', card.capabilities.every((x) => x.verb.trim().split(/\s+/).length <= 3 && x.object.trim().length >= 3), JSON.stringify(card.capabilities)),
    check('the sell angle names a buyer and an offer', card.sell_angle.buyer.length >= 10 && card.sell_angle.offer.length >= 10, JSON.stringify(card.sell_angle)),
    check('it is a product', card.is_product),
    noInventedUrls(card, { input: c, repo: repo.url }),
  ];
  if (e.deploy_any) checks.push(check(`runs as one of: ${e.deploy_any.join(', ')}`, card.deploy_kinds.some((k) => e.deploy_any.includes(k)), card.deploy_kinds.join(', ')));
  if (e.commercial !== undefined) checks.push(check(`commercial offering ${e.commercial ? 'found' : 'not claimed'}`, card.commercial_offering.by_maintainers === e.commercial, JSON.stringify(card.commercial_offering)));
  if (e.summary_any) checks.push(check(`the summary says what it does (${e.summary_any.join(' / ')})`, hasAny(card.summary, e.summary_any), card.summary));
  if (e.replaces_any) checks.push(check(`what it replaces (${e.replaces_any.join(' / ')})`, hasAny(card.replaces.join(' '), e.replaces_any), card.replaces.join('; ')));
  if (e.search_text_any) checks.push(check(`the searched text carries ${e.search_text_any.join(' / ')}`, e.search_text_any.every((w: string) => hasAny(text, [w])), text));
  return { stage: 'capability-card', name: `${c.name} (${card.deploy_kinds.join(', ')}; ${card.maturity}; sold by maintainers: ${card.commercial_offering.by_maintainers}; others: ${card.third_party_offerings.length})`, checks };
}

async function evalGap(c: any, gapModel: 'fast' | 'smart'): Promise<CaseResult> {
  const repo = repoOf(c);
  const e = c.expect ?? {};
  const gate = gateOf(c);
  const checks: Check[] = [check(`the gate says ${e.gate ?? 'admitted'}`, gate.verdict === (e.gate ?? 'admitted'), gate.reasons.join(' | '))];
  const { out, ctx } = lines();
  const card = await draftCard(repo, { url: `${repo.url}#readme`, text: c.readme_excerpt }, null, { generateJson, ctx });
  const input = gapInput(repo, card, c.readme_excerpt);
  const j = await generateJson({ ctx, playbook: 'repo-gap', input, schema: gapSchema, model: gapModel, effort: gapModel === 'fast' ? 'low' : 'medium', maxTokens: 3000 });
  const score = finalGapScore(j, card);
  checks.push(
    check('schema valid on the first reply', !out.some((l) => /invalid output/.test(l)), out.join(' | ')),
    check('the reasons quote no number that is not in the input', (() => {
      const given = new Set(JSON.stringify(input).match(/\d+(?:\.\d+)?/g) ?? []);
      const bad = (j.reasons.join(' ').match(/\$\s?\d[\d,.]*|\d+(?:\.\d+)?\s?%/g) ?? []).filter((n) => !given.has(n.replace(/[^\d.]/g, '')));
      return bad.length === 0;
    })(), j.reasons.join(' ')),
    noInventedUrls(j, input),
  );
  if (e.min !== undefined) checks.push(check(`gap at least ${e.min}`, score >= e.min, `scored ${score} (model ${j.gap_score}): ${j.reasons.join(' ')}`));
  if (e.max !== undefined) checks.push(check(`gap at most ${e.max}`, score <= e.max, `scored ${score} (model ${j.gap_score}): ${j.reasons.join(' ')}`));
  if (e.commercial !== undefined) checks.push(check(`already sold: ${e.commercial}`, j.has_commercial_offering === e.commercial, `${j.commercial_evidence} / ${card.commercial_offering.evidence}`));
  if (e.min !== undefined && e.min >= GAP_CANDIDATE_THRESHOLD) checks.push(check('it would be filed, with the sell angle as the idea', repo.license_class === 'permissive' && score >= GAP_CANDIDATE_THRESHOLD, sellAngleIdea(card)));
  return { stage: 'repo-gap', name: `${c.name} (gap ${score}; idea: ${sellAngleIdea(card).slice(0, 140)})`, checks, value: score, pair: c.pair, role: c.role };
}

function parseArgs(argv: string[]) {
  const flag = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const which = argv.find((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--')) ?? '';
  return { which, gapModel: (flag('gap-model') === 'smart' ? 'smart' : 'fast') as 'fast' | 'smart', only: flag('case'), repeat: Math.max(1, Math.min(10, Number(flag('repeat')) || 1)) };
}

async function poolRun<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const stages: Stage[] = args.which === 'all' ? STAGES : STAGES.includes(args.which as Stage) ? [args.which as Stage] : [];
  if (!stages.length) {
    console.error(`Usage: npx tsx evals/repos.ts <${STAGES.join('|')}|all> [--gap-model fast|smart] [--case <name>] [--repeat <n>]`);
    return 2;
  }
  const dir = join(here, 'cases');
  const cases = readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))).filter((c) => stages.includes(c.stage) && (!args.only || c.name === args.only));
  if (!cases.length) {
    console.error('No cases match.');
    return 2;
  }
  const jobs = cases.flatMap((c) => Array.from({ length: args.repeat }, () => c));
  console.log(`Evals: ${stages.join(', ')} · ${jobs.length} runs · card model ${config.modelFast} · gap model ${args.gapModel === 'fast' ? config.modelFast : config.modelSmart}`);
  for (const p of ['capability-card', 'repo-gap']) console.log(`  playbook ${p}: ${playbookHash(await loadPlaybook(p)).slice(0, 12)}`);
  console.log('');
  const started = Date.now();
  const results = await poolRun(jobs, 4, async (c): Promise<CaseResult> => {
    try {
      return c.stage === 'repo-gate' ? await evalGate(c) : c.stage === 'capability-card' ? await evalCard(c) : await evalGap(c, args.gapModel);
    } catch (err) {
      return { stage: c.stage, name: c.name, checks: [check('the model returned output that passes the schema', false, (err as Error).message.slice(0, 600))] };
    }
  });
  const pairs = new Map<string, CaseResult[]>();
  for (const r of results) if (r.pair && r.value !== undefined) pairs.set(r.pair, [...(pairs.get(r.pair) ?? []), r]);
  for (const [pair, members] of pairs) {
    const weak = members.filter((r) => r.role === 'weak').map((r) => r.value!);
    const strong = members.filter((r) => r.role === 'strong').map((r) => r.value!);
    if (!weak.length || !strong.length) continue;
    const gap = Math.min(...strong) - Math.max(...weak);
    results.push({ stage: 'repo-gap', name: `pair ${pair}: sold below unsold`, checks: [check(`the unsold project beats the sold ones by at least ${PAIR_MARGIN}`, gap >= PAIR_MARGIN, `strong ${strong.join(', ')} vs weak ${weak.join(', ')}`)] });
  }
  let passed = 0;
  for (const stage of stages) {
    console.log(`## ${stage}`);
    for (const r of results.filter((x) => x.stage === stage)) {
      const failed = r.checks.filter((c) => !c.ok);
      if (!failed.length) passed++;
      console.log(`${failed.length ? 'FAIL' : 'pass'}  ${r.name}  (${r.checks.length - failed.length}/${r.checks.length})`);
      for (const f of failed) console.log(`      x ${f.name}${f.detail ? `\n        ${f.detail.replace(/\s+/g, ' ').slice(0, 500)}` : ''}`);
    }
    console.log('');
  }
  const rows = await all<{ model: string; n: number; cost: number }>('SELECT model, COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM llm_calls GROUP BY model');
  console.log(`Pass rate: ${passed}/${results.length} cases`);
  console.log(`Cost: $${rows.reduce((s, r) => s + Number(r.cost), 0).toFixed(4)} · ${rows.map((r) => `${r.model}: ${r.n} calls`).join(' · ')} · ${Math.round((Date.now() - started) / 1000)}s`);
  return passed === results.length ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} finally {
  await closeDb().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);
