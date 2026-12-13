// Evals for the capability index: the gate, the capability card and the gap.
//
//   npx tsx playbooks/evals/repos.ts <repo-gate|capability-card|repo-gap|all> [--gap-model fast|smart] [--case <name>] [--repeat <n>]
//
// The cases with these stages are real projects frozen from GitHub (metadata and the opening of the
// README). The calibration the index must hold: yc-software/qm (a proven team product nobody sells)
// scores clearly high; a project whose company already sells a cloud (supabase, posthog) scores clearly
// low; an awesome-list is refused at the gate before any model call. Each case is built with the code the
// index uses (decideGate, draftCard, gapInput, finalGapScore) and checked in plain code. Run by hand; it
// costs cents (the card is on the fast model). Kept apart from playbooks/evals/run.ts; the cases share playbooks/evals/cases/.

import { type CaseResult, type Check, check, config, costByModel, exitWith, generateJson, hasAny, inventedFigures, loadCases, loadPlaybook, noInventedUrls, pairs, parseArgs, playbookHash, report, runCases, sink } from './lib';

const { decideGate } = await import('../../src/capabilities/gate');
const { draftCard, cardText, sellAngleIdea } = await import('../../src/capabilities/card');
const { gapInput, gapSchema, finalGapScore, GAP_CANDIDATE_THRESHOLD } = await import('../../src/repos/index-job');
const { classifyLicense } = await import('../../src/repos/license');

type Stage = 'repo-gate' | 'capability-card' | 'repo-gap';
const STAGES: Stage[] = ['repo-gate', 'capability-card', 'repo-gap'];
const PAIR_MARGIN = 35;
const FROZEN_AT = '2026-11-29T00:00:00Z';
const AT = Date.parse('2026-11-29T12:00:00Z');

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
    first_seen_at: FROZEN_AT,
    fetched_at: FROZEN_AT,
  };
}
const gateOf = (c: any) => {
  const r = repoOf(c);
  const { full_name, description, stars, license_spdx, license_class, pushed_at, stars_per_day } = r;
  return decideGate({ full_name, description, topics: c.project.topics ?? [], stars, license_spdx, license_class, pushed_at, stars_per_day }, { readme: c.readme_excerpt, contributors: null }, AT);
};
const cardOf = (repo: any, c: any, ctx: ReturnType<typeof sink>['ctx']) => draftCard(repo, { url: `${repo.url}#readme`, text: c.readme_excerpt }, null, { generateJson, ctx });

async function evalGate(c: any): Promise<CaseResult> {
  const d = gateOf(c);
  const e = c.expect ?? {};
  const checks = [check(`the gate says ${e.gate}`, d.verdict === e.gate, `${d.verdict}: ${d.reasons.join(' | ')}`)];
  if (e.reason) checks.push(check(`the reason names it (${e.reason})`, d.reasons.some((r) => r.includes(e.reason)), d.reasons.join(' | ')));
  return { stage: 'repo-gate', name: `${c.name} (${d.verdict})`, checks };
}

async function evalCard(c: any): Promise<CaseResult> {
  const repo = repoOf(c);
  const s = sink();
  const card = await cardOf(repo, c, s.ctx);
  const e = c.expect ?? {};
  const name = repo.full_name.split('/')[1].toLowerCase();
  const text = cardText(card, repo);
  const checks: Check[] = [
    s.firstTry(),
    check('the summary is one sentence', (card.summary.match(/[.!?](\s|$)/g) ?? []).length <= 1, card.summary),
    check('the summary does not name the project', !card.summary.toLowerCase().includes(name), card.summary),
    check('capabilities are verbs with objects', card.capabilities.every((x) => x.verb.trim().split(/\s+/).length <= 3 && x.object.trim().length >= 3), JSON.stringify(card.capabilities)),
    check('the sell angle names a buyer and an offer', card.sell_angle.buyer.length >= 10 && card.sell_angle.offer.length >= 10, JSON.stringify(card.sell_angle)),
    check('it is a product', card.is_product),
    noInventedUrls(card, { input: c, repo: repo.url }, 'no invented links'),
  ];
  if (e.deploy_any) checks.push(check(`runs as one of: ${e.deploy_any.join(', ')}`, card.deploy_kinds.some((k) => e.deploy_any.includes(k)), card.deploy_kinds.join(', ')));
  if (e.commercial !== undefined) checks.push(check(`commercial offering ${e.commercial ? 'found' : 'not claimed'}`, card.commercial_offering.by_maintainers === e.commercial, JSON.stringify(card.commercial_offering)));
  if (e.summary_any) checks.push(check(`the summary says what it does (${e.summary_any.join(' / ')})`, hasAny(card.summary, e.summary_any), card.summary));
  if (e.replaces_any) checks.push(check(`what it replaces (${e.replaces_any.join(' / ')})`, hasAny(card.replaces.join(' '), e.replaces_any), card.replaces.join('; ')));
  if (e.search_text_any) checks.push(check(`the searched text carries ${e.search_text_any.join(' / ')}`, e.search_text_any.every((w: string) => hasAny(text, [w])), text));
  const about = `${card.deploy_kinds.join(', ')}; ${card.maturity}; sold by maintainers: ${card.commercial_offering.by_maintainers}; others: ${card.third_party_offerings.length}`;
  return { stage: 'capability-card', name: `${c.name} (${about})`, checks };
}

async function evalGap(c: any, gapModel: 'fast' | 'smart'): Promise<CaseResult> {
  const repo = repoOf(c);
  const e = c.expect ?? {};
  const gate = gateOf(c);
  const checks: Check[] = [check(`the gate says ${e.gate ?? 'admitted'}`, gate.verdict === (e.gate ?? 'admitted'), gate.reasons.join(' | '))];
  const s = sink();
  const card = await cardOf(repo, c, s.ctx);
  const input = gapInput(repo, card, c.readme_excerpt);
  const j = await generateJson({ ctx: s.ctx, playbook: 'repo-gap', input, schema: gapSchema, model: gapModel, effort: gapModel === 'fast' ? 'low' : 'medium', maxTokens: 3000 });
  const score = finalGapScore(j, card);
  const scored = `scored ${score} (model ${j.gap_score}): ${j.reasons.join(' ')}`;
  checks.push(s.firstTry(), check('the reasons quote no number that is not in the input', inventedFigures(j.reasons.join(' '), input).length === 0, j.reasons.join(' ')), noInventedUrls(j, input, 'no invented links'));
  if (e.min !== undefined) checks.push(check(`gap at least ${e.min}`, score >= e.min, scored));
  if (e.max !== undefined) checks.push(check(`gap at most ${e.max}`, score <= e.max, scored));
  if (e.commercial !== undefined) checks.push(check(`already sold: ${e.commercial}`, j.has_commercial_offering === e.commercial, `${j.commercial_evidence} / ${card.commercial_offering.evidence}`));
  if (e.min !== undefined && e.min >= GAP_CANDIDATE_THRESHOLD) checks.push(check('it would be filed, with the sell angle as the idea', repo.license_class === 'permissive' && score >= GAP_CANDIDATE_THRESHOLD, sellAngleIdea(card)));
  return { stage: 'repo-gap', name: `${c.name} (gap ${score}; idea: ${sellAngleIdea(card).slice(0, 140)})`, checks, value: score, pair: c.pair, role: c.role };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const gapModel = args.flag('gap-model') === 'smart' ? 'smart' : 'fast';
  const stages: Stage[] = args.which === 'all' ? STAGES : STAGES.includes(args.which as Stage) ? [args.which as Stage] : [];
  if (!stages.length) {
    console.error(`Usage: npx tsx playbooks/evals/repos.ts <${STAGES.join('|')}|all> [--gap-model fast|smart] [--case <name>] [--repeat <n>]`);
    return 2;
  }
  const jobs = loadCases((c) => stages.includes(c.stage), args.only, args.repeat);
  if (!jobs.length) {
    console.error('No cases match.');
    return 2;
  }
  console.log(`Evals: ${stages.join(', ')} · ${jobs.length} runs · card model ${config.modelFast} · gap model ${gapModel === 'fast' ? config.modelFast : config.modelSmart}`);
  for (const p of ['capability-card', 'repo-gap']) console.log(`  playbook ${p}: ${playbookHash(await loadPlaybook(p)).slice(0, 12)}`);
  console.log('');
  const started = Date.now();
  const results = await runCases(jobs, 4, (c) => (c.stage === 'repo-gate' ? evalGate(c) : c.stage === 'capability-card' ? evalCard(c) : evalGap(c, gapModel)));
  for (const { pair, weak, strong } of pairs(results)) {
    const gap = Math.min(...strong) - Math.max(...weak);
    const ok = check(`the unsold project beats the sold ones by at least ${PAIR_MARGIN}`, gap >= PAIR_MARGIN, `strong ${strong.join(', ')} vs weak ${weak.join(', ')}`);
    results.push({ stage: 'repo-gap', name: `pair ${pair}: sold below unsold`, checks: [ok] });
  }
  const { passed } = report(results, stages, 500);
  const rows = await costByModel();
  console.log(`Pass rate: ${passed}/${results.length} cases`);
  console.log(`Cost: $${rows.reduce((s, r) => s + r.cost, 0).toFixed(4)} · ${rows.map((r) => `${r.model}: ${r.n} calls`).join(' · ')} · ${Math.round((Date.now() - started) / 1000)}s`);
  return passed === results.length ? 0 : 1;
}

await exitWith(main);
