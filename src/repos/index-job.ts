// The index of open-source projects. One run: (1) discover established, growing projects (discover.ts), storing
// a star snapshot; (2) gate them in code (capabilities/gate.ts): metadata first, then README, contributors and
// growth while GitHub's hourly allowance lasts, every decision stored with reasons; (3) card each admitted
// project (capabilities/card.ts); (4) embed the cards; (5) score the go-to-market gap (playbook 'repo-gap') on the
// card, and file permissive projects at or above the threshold as idea candidates with the partner route.
// Bounded on every side (projects, reads, cards, scores, model spend PIVOT_REPO_INDEX_MAX_USD $3, embedding spend
// PIVOT_REPO_INDEX_EMBED_MAX_USD $1); spend belongs to no test. GitHub is only read and a refused call is never
// retried. Safe to repeat: every step does only what is missing. The job queues itself daily only with
// PIVOT_REPO_INDEX=on.

import { z } from 'zod';
import { all, one, run, tx, update } from '../core/db';
import { complete, enqueue, type Job } from '../core/jobs';
import { generateJson, type CostSink, type ModelTier } from '../model/llm';
import { log } from '../core/log';
import { github, GithubRateLimitError, type GithubIndexClient, type GithubOwner, type GithubRepo } from '../tools/github';
import { embeddings as defaultEmbedder, type Embedder } from '../tools/embeddings';
import type { CandidateEvidence, Repo } from '../core/types';
import { draftCard, maintainersOf, saveCard, sellAngleIdea, sha256, updateMaintainers, type CapabilityCard, type CardMaintainers } from '../capabilities/card';
import { decideGate, refusedByShape, shapeChecks, type GateDecision, type GateRepo } from '../capabilities/gate';
import { embedCards } from '../capabilities/search';
import { discoverySearches, orgSiblingSearches, type DiscoverySearch } from './discover';
import { classifyLicense } from './license';
import { README_EXCERPT_CHARS, repoFacts, upsertRepo } from './store';
import { envNum, parseOr, topicsOf } from './util';

/** A permissive project scoring at least this is filed as an idea candidate. */
export const GAP_CANDIDATE_THRESHOLD = 70;
/** A project that already sells something has, by definition, no wide gap: its score is held at or below this. */
export const COMMERCIAL_SCORE_CAP = 30;
const DAY_MS = 86_400_000;
/** Core API calls left untouched, so a person's own `pivot repo add` still works this hour. */
const CORE_RESERVE = 5;

/** A repos row with the columns migrations/007 added. */
export type IndexedRepo = Repo & {
  gate_status: 'admitted' | 'refused' | null;
  gate_json: string | null;
  contributors: number | null;
  growth_source: string | null;
  discovered_via: string | null;
  owner_login: string | null;
  owner_json: string | null;
  gap_card_hash: string | null;
};

export const gapSchema = z.object({
  what_it_does: z.string().min(1).describe('What the project does, as a short noun phrase a buyer would recognise, e.g. "a memory layer for LLM agents". No project name.'),
  has_commercial_offering: z.boolean().describe('True when the project\'s maintainers, or a company behind it, already sell it: a hosted cloud, a pricing page, an enterprise edition, paid support.'),
  commercial_evidence: z.string().describe('What shows that, from the README, the card or the metadata (a link, a phrase). When you only know it from memory, begin with "Guess:". Empty when there is none.'),
  buyer: z.string().min(1).describe('Who would pay for a hosted, managed or supported version: a job title in a kind of company. Begin with "Guess:" when the input does not show who uses it.'),
  gap_score: z.number().int().min(0).max(100).describe('0-100: how wide the go-to-market gap is.'),
  reasons: z.array(z.string().min(1)).min(1).describe('The reasons for the score, most important first, each one sentence. One to four.'),
});
export type GapJudgement = z.infer<typeof gapSchema>;

/** How much README the gap judgement sees next to the card. */
const GAP_README_CHARS = 3000;

/** The repo-gap playbook's input: the facts, the card, and the opening of the README. */
export function gapInput(repo: Repo, card: CapabilityCard | null, readme: string | null) {
  const m = card?.maintainers;
  return {
    project: repoFacts(repo),
    card: card
      ? {
          summary: card.summary,
          capabilities: card.capabilities.map((c) => `${c.verb} ${c.object}`),
          users: card.users,
          replaces: card.replaces,
          deploy_kinds: card.deploy_kinds,
          maturity: card.maturity,
          maturity_evidence: card.maturity_evidence,
          is_product: card.is_product,
          maintainer_company: card.maintainer_company,
          commercial_offering_by_maintainers: card.commercial_offering,
          third_party_offerings: card.third_party_offerings ?? [],
          sell_angle: card.sell_angle,
          maintainers: { owner: m!.owner, owner_type: m!.owner_type, name: m!.name, website: m!.website, project_homepage: m!.project_homepage },
        }
      : null,
    readme_excerpt: readme ? readme.slice(0, GAP_README_CHARS) : null,
  };
}

/**
 * The score the index keeps: capped when the judgement found the maintainers already selling it, low when the card
 * says it is not a product. The card's commercial flag is evidence for the judgement, which decides.
 */
export function finalGapScore(j: GapJudgement, card: Pick<CapabilityCard, 'is_product'> | null): number {
  let s = j.gap_score;
  if (j.has_commercial_offering) s = Math.min(s, COMMERCIAL_SCORE_CAP);
  if (card && !card.is_product) s = Math.min(s, 20);
  return Math.max(0, Math.min(100, Math.round(s)));
}

export interface IndexOptions {
  /** Projects stored per run. */
  maxRepos?: number;
  /** Searches per run (each page is one). */
  maxSearches?: number;
  /** Projects whose README and team are read (and so can be admitted) per run. */
  maxEnrich?: number;
  maxCards?: number;
  /** Projects scored per run (the job payload's old name). */
  maxScore?: number;
  /** Model spend per run (cards and scores), USD. */
  maxSpendUsd?: number;
  maxEmbedUsd?: number;
  /** Default PIVOT_REPO_GAP_MODEL, else 'fast'. */
  gapModel?: ModelTier;
  /** Model calls at once. */
  concurrency?: number;
  /** Only these searches (tests, a targeted run). */
  searches?: DiscoverySearch[];
  /** Skip discovery: gate, card and score what is stored. */
  skipDiscovery?: boolean;
  workspaceId?: string;
  github?: GithubIndexClient;
  generateJson?: typeof generateJson;
  embedder?: Embedder;
  fileCandidate?: typeof import('../portfolio/ideas').fileCandidate;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** A line of progress (the CLI prints it; the job logs it). */
  onProgress?: (line: string) => void;
}

export interface IndexResult {
  searches: number;
  /** Projects the searches returned, before de-duplication. */
  found: number;
  stored: number;
  /** Gate decisions made in this run. */
  admitted: number;
  refused: number;
  /** Shape-refused without any read. */
  refusedByMetadata: number;
  carded: number;
  embedded: number;
  scored: number;
  candidates: { fullName: string; score: number; idea: string }[];
  /** Model spend (cards and scores). */
  spentUsd: number;
  embedSpentUsd: number;
  /** Why the run did less than it was allowed to, in plain words. Empty when it did everything. */
  stopped: string[];
}

/** Run fn over items, at most `limit` at once, in order of the items. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

// Which projects to spend reads and judgements on first (this only orders the queue).
const OPERATED =
  /\b(self[- ]?hosted|server|database|db|platform|infrastructure|infra|orchestrat\w*|pipelines?|workflows?|engine|gateway|proxy|queue|scheduler|observability|monitoring|kubernetes|k8s|cluster|distributed|backend|api|sdk|framework|runtime|vector|storage|search|auth\w*|etl|analytics|warehouse|stream\w*|deploy\w*|devops|mlops|llmops|rag|agents?|teams?|harness)\b/i;
const PERSONAL =
  /\b(desktop|macos|windows|android|ios|iphone|app store|menu ?bar|wallpaper|theme|dotfiles|game|emulator|prompts?|skills?|cursor[- ]rules|plugin|extension|book|guide|notes|blog|free|crack\w*|personal|offline|on your (own )?(computer|machine|device))\b/i;

/** 2: reads like something an organisation runs. 1: unclear. 0: reads like a personal tool. */
export function operatedHint(repo: Pick<Repo, 'description' | 'topics_json'>): 0 | 1 | 2 {
  const text = `${repo.description ?? ''} ${topicsOf(repo).join(' ').replace(/-/g, ' ')}`;
  if (PERSONAL.test(text)) return 0;
  return OPERATED.test(text) ? 2 : 1;
}

const gateRepoOf = (r: IndexedRepo): GateRepo => ({
  full_name: r.full_name,
  description: r.description,
  topics: topicsOf(r),
  stars: r.stars,
  license_spdx: r.license_spdx,
  license_class: r.license_class,
  pushed_at: r.pushed_at,
  stars_per_day: r.stars_per_day,
  growth_source: r.growth_source,
});
const gateRepoOfGithub = (g: GithubRepo): GateRepo => ({
  full_name: g.fullName,
  description: g.description,
  topics: g.topics,
  stars: g.stars,
  license_spdx: g.licenseSpdx,
  license_class: classifyLicense(g.licenseSpdx),
  pushed_at: g.pushedAt,
  archived: g.archived,
  is_fork: g.isFork,
  stars_per_day: null,
});

async function saveGate(repoId: string, d: GateDecision): Promise<void> {
  if (d.verdict === 'pending') return;
  await run('UPDATE repos SET gate_status = ?, gate_json = ?, gated_at = ? WHERE id = ?', d.verdict, JSON.stringify(d), d.at, repoId);
}

const ownerOf = (r: IndexedRepo): GithubOwner | null => parseOr<GithubOwner | null>(r.owner_json, null);

/** The partner route, as evidence: who maintains it and where they can be reached in public. */
export function partnerEvidence(repo: Pick<Repo, 'url' | 'full_name'>, m: CardMaintainers): CandidateEvidence {
  const where = [m.profile_url, m.website, m.project_homepage, m.public_email ? `public address ${m.public_email}` : null, m.twitter ? `@${m.twitter} on X` : null]
    .filter(Boolean)
    .join('; ');
  const ownerKind = m.owner_type === 'Organization' ? 'a GitHub organisation' : m.owner_type === 'User' ? 'one GitHub user' : 'GitHub owner';
  return {
    kind: 'repo',
    url: m.profile_url,
    text: (
      `Partner route: ${repo.full_name} is maintained by ${m.name ?? m.owner} (${ownerKind} "${m.owner}"). Public pages: ${where}. ` +
      `A person may approach them as a go-to-market partner instead of competing; Company in a Box contacts nobody. (Read from ${m.source}.)`
    ).slice(0, 1000),
  };
}

const errText = (e: unknown, n: number) => (e as Error).message.slice(0, n);

/** Refresh the index: discover, gate, card, embed, score, file. */
export async function indexRepos(opts: IndexOptions = {}): Promise<IndexResult> {
  const client = opts.github ?? github;
  const generate = opts.generateJson ?? generateJson;
  const clock = opts.now ?? Date.now;
  const at = clock();
  const count = (v: number | undefined, env: string, fallback: number) => Math.max(0, Math.trunc(v ?? envNum(env, fallback)));
  const maxRepos = count(opts.maxRepos, 'PIVOT_REPO_INDEX_MAX', 300);
  const maxSearches = count(opts.maxSearches, 'PIVOT_REPO_INDEX_SEARCHES', 120);
  const maxEnrich = count(opts.maxEnrich, 'PIVOT_REPO_INDEX_ENRICH', 300);
  const maxCards = count(opts.maxCards, 'PIVOT_REPO_INDEX_CARDS', 300);
  const maxScore = count(opts.maxScore, 'PIVOT_REPO_INDEX_SCORE_MAX', 300);
  const maxSpend = opts.maxSpendUsd ?? envNum('PIVOT_REPO_INDEX_MAX_USD', 3);
  const maxEmbed = opts.maxEmbedUsd ?? envNum('PIVOT_REPO_INDEX_EMBED_MAX_USD', 1);
  const gapModel: ModelTier = opts.gapModel ?? (process.env.PIVOT_REPO_GAP_MODEL === 'smart' ? 'smart' : 'fast');
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? 4)));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const say = (line: string) => {
    log.info('repo index', { line });
    opts.onProgress?.(line);
  };
  const result: IndexResult = {
    searches: 0, found: 0, stored: 0, admitted: 0, refused: 0, refusedByMetadata: 0, carded: 0, embedded: 0, scored: 0, candidates: [], spentUsd: 0, embedSpentUsd: 0, stopped: [],
  };
  const stop = (line: string) => {
    if (!result.stopped.includes(line)) result.stopped.push(line);
    say(line);
  };
  const stamp = () => new Date(clock()).toISOString();
  const refuseOnShape = async (repoId: string, d: GateDecision) => {
    await saveGate(repoId, d);
    result.refused++;
    result.refusedByMetadata++;
  };

  // GitHub's two allowances, asked only when the run is about to read GitHub. The core one is shared with
  // everything else this hour, so some is kept back.
  let searchLeft = Infinity;
  let searchReset: string | null = null;
  let coreLeft = Infinity;
  let limitsRead = false;
  const readLimits = async () => {
    if (limitsRead) return;
    limitsRead = true;
    try {
      const limit = await client.rateLimit();
      searchLeft = limit.search.remaining;
      searchReset = limit.search.resetAt;
      coreLeft = Math.max(0, limit.core.remaining - CORE_RESERVE);
    } catch (e) {
      say(`could not read GitHub's rate limit (${(e as Error).message}); going on carefully`);
      coreLeft = 20;
    }
  };
  const spendCore = (n = 1): boolean => (coreLeft < n ? false : ((coreLeft -= n), true));
  let coreStopped = false;
  const coreLimited = (e: GithubRateLimitError) => {
    coreStopped = true;
    coreLeft = 0;
    stop(`GitHub's hourly API allowance is used: ${e.message} Contributor counts, star growth and owner profiles wait for the next run.`);
  };

  // ---- 1. Discover.
  if (!opts.skipDiscovery && maxRepos > 0) {
    await readLimits();
    // Unauthenticated: ten searches a minute; with a token, thirty. Spaced so neither is reached.
    const pauseMs = client.authenticated ? 2200 : 6500;
    const perMinute = client.authenticated ? 30 : 10;
    const lists: { via: string; repos: GithubRepo[] }[] = [];
    let searchStopped = false;
    const runSearch = async (s: DiscoverySearch): Promise<void> => {
      for (let page = 1; page <= s.pages && !searchStopped; page++) {
        if (result.searches >= maxSearches) {
          searchStopped = true;
          return stop(`The run's ${maxSearches} searches are used; the rest wait for the next run.`);
        }
        if (searchLeft <= 0) {
          // The search allowance resets every minute: wait for it when it is near, rather than end the run.
          const wait = searchReset ? Date.parse(searchReset) - clock() + 1500 : 61_000;
          if (wait > 0 && wait <= 65_000) await sleep(wait);
          searchLeft = perMinute;
        }
        if (result.searches > 0) await sleep(pauseMs);
        try {
          searchLeft--;
          const repos = await client.searchRepos(s.q, { sort: s.sort, perPage: 100, page });
          result.searches++;
          result.found += repos.length;
          lists.push({ via: s.name, repos });
          say(`search "${s.name}"${page > 1 ? ` page ${page}` : ''}: ${repos.length} projects`);
          if (repos.length < 100) return;
        } catch (e) {
          if (!(e instanceof GithubRateLimitError)) throw e;
          if (e.resetAt && Date.parse(e.resetAt) - clock() <= 65_000) {
            // A minute's allowance: wait once and go on.
            await sleep(Math.max(1000, Date.parse(e.resetAt) - clock() + 1500));
            searchLeft = perMinute;
            page--;
            continue;
          }
          searchStopped = true;
          return stop(`Searching stopped: ${e.message}`);
        }
      }
    };
    for (const s of opts.searches ?? discoverySearches(at)) {
      if (searchStopped) break;
      await runSearch(s);
    }
    // Organisation siblings: the organisations already found, best first.
    if (!searchStopped && !opts.searches) {
      const orgStars = new Map<string, number>();
      for (const l of lists) {
        for (const r of l.repos) {
          if (r.ownerType !== 'Organization' || refusedByShape(gateRepoOfGithub(r), at)) continue;
          const org = r.fullName.split('/')[0].toLowerCase();
          orgStars.set(org, Math.max(orgStars.get(org) ?? 0, r.stars));
        }
      }
      const orgs = [...orgStars.entries()].sort((a, b) => b[1] - a[1]).slice(0, 36).map(([o]) => o);
      for (const s of orgSiblingSearches(orgs, at)) {
        if (searchStopped) break;
        await runSearch(s);
      }
    }

    // Take from each list in turn, so no one slice fills the run.
    const picked = new Map<string, { gh: GithubRepo; via: string }>();
    for (let i = 0; picked.size < maxRepos && lists.some((l) => i < l.repos.length); i++) {
      for (const l of lists) {
        const r = l.repos[i];
        if (r && picked.size < maxRepos && !picked.has(r.fullName.toLowerCase())) picked.set(r.fullName.toLowerCase(), { gh: r, via: l.via });
      }
    }
    const atIso = new Date(at).toISOString();
    for (const { gh, via } of picked.values()) {
      const repo = (await upsertRepo(gh, { at: atIso, discoveredVia: via })) as IndexedRepo;
      result.stored++;
      // Archived and forks are only visible on the search result, so the shape is judged here.
      const shape = shapeChecks({ ...gateRepoOf(repo), archived: gh.archived, is_fork: gh.isFork }, at);
      const refused = shape.filter((c) => c.ok === false);
      if (refused.length && repo.gate_status !== 'refused') await refuseOnShape(repo.id, { verdict: 'refused', checks: shape, reasons: refused.map((c) => c.detail), at: atIso });
    }
    if (result.stored) say(`stored ${result.stored} projects; ${result.refusedByMetadata} refused on their metadata alone`);
  }

  // ---- 2. Gate what is not gated yet: a read or two each, the most promising first.
  const ungated = (
    await all<IndexedRepo>(
      `SELECT * FROM repos WHERE gate_status IS NULL AND status != 'dismissed' ORDER BY stars_per_day DESC NULLS LAST, stars DESC, full_name LIMIT ?`,
      Math.max(1, maxEnrich * 3),
    )
  )
    .map((repo) => ({ repo, hint: operatedHint(repo) }))
    .sort((a, b) => b.hint - a.hint)
    .map((x) => x.repo);
  if (ungated.length) await readLimits();
  let readmeStopped = false;
  let enriched = 0;
  await pool(ungated, concurrency, async (repo) => {
    // Metadata again (a project added by hand, or one from before the gate existed).
    if (refusedByShape(gateRepoOf(repo), clock())) return refuseOnShape(repo.id, { ...decideGate(gateRepoOf(repo), {}, clock()), verdict: 'refused' });
    if (enriched >= maxEnrich || readmeStopped) return;
    enriched++;
    let readme: string | null | undefined;
    try {
      // The raw file costs no API allowance; with a token and allowance to spare, the API is just as good.
      const max = { maxChars: README_EXCERPT_CHARS };
      const r = client.authenticated && spendCore() ? await client.getReadme(repo.full_name, max) : await client.getReadmeRaw(repo.full_name, max);
      readme = r?.text ?? null;
    } catch (e) {
      if (!(e instanceof GithubRateLimitError)) return say(`could not read the README of ${repo.full_name}: ${errText(e, 160)}`);
      readmeStopped = true;
      return stop(`Reading READMEs stopped: ${e.message}`);
    }
    let contributors = repo.contributors;
    let growth = repo.stars_per_day;
    let growthSource = repo.growth_source;
    if (!coreStopped) {
      try {
        if (contributors == null && spendCore()) contributors = await client.countContributors(repo.full_name);
        if (growth == null && repo.stars <= 40_000 && spendCore(2)) {
          const rate = await client.recentStarRate(repo.full_name, repo.stars, clock());
          if (rate) [growth, growthSource] = [rate.perDay, 'stargazers'];
        }
      } catch (e) {
        if (e instanceof GithubRateLimitError) coreLimited(e);
        else say(`could not count contributors or stars of ${repo.full_name}: ${errText(e, 160)}`);
      }
    }
    await update('repos', repo.id, { readme_excerpt: readme ?? repo.readme_excerpt, contributors, stars_per_day: growth, growth_source: growthSource });
    const d = decideGate({ ...gateRepoOf(repo), stars_per_day: growth, growth_source: growthSource }, { readme, contributors }, clock());
    await saveGate(repo.id, d);
    if (d.verdict === 'admitted') result.admitted++;
    else if (d.verdict === 'refused') result.refused++;
  });
  say(`gate: ${result.admitted} admitted, ${result.refused} refused (${result.refusedByMetadata} on metadata alone)`);

  // ---- 3. Cards for admitted projects without one, or whose README changed. Charged to no test.
  const sink: CostSink = { log: (line) => log.info('repo index', { line }), addCost: async (usd) => void (result.spentUsd += usd) };
  let lastCost = 0.01;
  let inFlight = 0;
  let budgetStopped = false;
  let modelDown = false;
  const canSpend = (): boolean => {
    if (modelDown) return false;
    if (result.spentUsd + lastCost * (inFlight + 1) <= maxSpend) return true;
    if (!budgetStopped) stop(`The model budget for this run ($${maxSpend.toFixed(2)}) is nearly spent ($${result.spentUsd.toFixed(2)}); the rest wait for the next run.`);
    budgetStopped = true;
    return false;
  };
  const modelCall = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    if (!canSpend()) return null;
    inFlight++;
    const before = result.spentUsd;
    try {
      const out = await fn();
      lastCost = Math.max(lastCost * 0.5, result.spentUsd - before, 0.0005);
      return out;
    } catch (e) {
      // One project the model could not handle must not end the run; it waits for the next one.
      say(`could not ${what}: ${errText(e, 200)}`);
      if (/paused until|circuit|rate limit/i.test((e as Error).message)) {
        modelDown = true;
        stop(`The model is unavailable: ${errText(e, 200)}`);
      }
      return null;
    } finally {
      inFlight--;
    }
  };

  const toCard = maxCards
    ? await all<IndexedRepo>(
        `SELECT r.* FROM repos r LEFT JOIN capability_cards c ON c.repo_id = r.id
         WHERE r.gate_status = 'admitted' AND r.status != 'dismissed'
           AND (c.repo_id IS NULL OR c.readme_hash IS DISTINCT FROM encode(sha256(convert_to(COALESCE(r.readme_excerpt, ''), 'UTF8')), 'hex'))
         ORDER BY r.stars_per_day DESC NULLS LAST, r.stars DESC, r.full_name LIMIT ?`,
        maxCards,
      )
    : [];
  await pool(toCard, concurrency, async (repo) => {
    const readme = repo.readme_excerpt ? { url: `${repo.url}#readme`, text: repo.readme_excerpt } : null;
    const card = await modelCall(`write the card of ${repo.full_name}`, () => draftCard(repo, readme, ownerOf(repo), { generateJson: generate, ctx: sink }));
    if (!card) return;
    await saveCard(repo, card, { readmeHash: sha256(repo.readme_excerpt ?? '') });
    result.carded++;
  });
  if (toCard.length) say(`cards: ${result.carded} written`);

  // ---- 4. Embeddings.
  const emb = await embedCards({ embedder: opts.embedder ?? defaultEmbedder, ctx: { log: sink.log, addCost: async (usd) => void (result.embedSpentUsd += usd) }, maxSpendUsd: maxEmbed });
  result.embedded = emb.embedded;
  if (emb.stopped) stop(emb.stopped);
  if (emb.embedded) say(`embedded ${emb.embedded} cards ($${emb.spentUsd.toFixed(4)})`);

  // ---- 5. Score the gap on the card, and file the best.
  const toScore = maxScore
    ? await all<IndexedRepo & { card_json: string }>(
        `SELECT r.*, c.card_json FROM repos r JOIN capability_cards c ON c.repo_id = r.id
         WHERE r.gate_status = 'admitted' AND r.status IN ('indexed', 'scored') AND r.license_class IN ('permissive', 'restricted')
           AND (r.gtm_gap_score IS NULL OR r.gap_card_hash IS DISTINCT FROM encode(sha256(convert_to(c.card_json, 'UTF8')), 'hex'))
         ORDER BY r.stars_per_day DESC NULLS LAST, r.stars DESC, r.full_name LIMIT ?`,
        maxScore,
      )
    : [];
  const fileCandidate = opts.fileCandidate ?? (await import('../portfolio/ideas')).fileCandidate;
  const scoredRows: { repo: IndexedRepo; card: CapabilityCard; j: GapJudgement; score: number }[] = [];
  await pool(toScore, concurrency, async (repo) => {
    const card = JSON.parse(repo.card_json) as CapabilityCard;
    const input = gapInput(repo, card, repo.readme_excerpt);
    const j = await modelCall(`judge ${repo.full_name}`, () =>
      generate({ ctx: sink, playbook: 'repo-gap', input, schema: gapSchema, model: gapModel, effort: gapModel === 'fast' ? 'low' : 'medium', maxTokens: 3000 }),
    );
    if (!j) return;
    j.reasons = j.reasons.slice(0, 4);
    const score = finalGapScore(j, card);
    const commercial = j.has_commercial_offering;
    const sold = commercial ? `Already sold: ${(j.commercial_evidence.trim() || card.commercial_offering.evidence.trim() || 'the card says so').slice(0, 300)}` : '';
    const reason = [...j.reasons.map((r) => r.trim()), `Who would pay: ${j.buyer.trim()}`, sold].filter(Boolean).join(' ').slice(0, 2000);
    // Only a project nobody filed, started or dismissed meanwhile is updated.
    const judged = await one<IndexedRepo>(
      `UPDATE repos SET has_commercial_offering = ?, gtm_gap_score = ?, gtm_gap_reason = ?, gap_card_hash = ?, gap_scored_at = ?, status = 'scored'
       WHERE id = ? AND status IN ('indexed', 'scored') RETURNING *`,
      commercial ? 1 : 0, score, reason, sha256(repo.card_json), stamp(), repo.id,
    );
    result.scored++;
    say(`${repo.full_name}: gap ${score}${commercial ? ' (already sold)' : ''}`);
    if (judged) scoredRows.push({ repo: judged, card, j, score });
  });

  // Candidates: permissive and wide. The maintainers' public profile is read for each (the partner route) while the allowance lasts.
  for (const { repo, card, j, score } of scoredRows.sort((a, b) => b.score - a.score)) {
    if (repo.license_class !== 'permissive' || score < GAP_CANDIDATE_THRESHOLD) continue;
    let owner = ownerOf(repo);
    if (!owner && !coreStopped && spendCore()) {
      try {
        owner = await client.getOwner(repo.owner_login ?? repo.full_name.split('/')[0]);
        if (owner) await update('repos', repo.id, { owner_json: JSON.stringify(owner) });
      } catch (e) {
        if (e instanceof GithubRateLimitError) coreLimited(e);
        else say(`could not read the owner of ${repo.full_name}: ${errText(e, 160)}`);
      }
    }
    const maintainers = maintainersOf(repo, owner);
    await updateMaintainers(repo.id, maintainers);
    const idea = sellAngleIdea(card);
    const growth = repo.stars_per_day == null ? null : Math.round(repo.stars_per_day * 10) / 10;
    const how = repo.growth_source === 'stargazers' ? 'from its newest stargazers' : repo.growth_source === 'snapshots' ? 'between two readings' : 'over its age';
    const facts =
      `${repo.full_name} has ${repo.stars} GitHub stars and ${repo.forks} forks${growth != null ? `, gaining about ${growth} stars a day (${how})` : ''}, ` +
      `last pushed ${repo.pushed_at?.slice(0, 10) ?? 'unknown'} (read ${stamp().slice(0, 10)}).`;
    const s = card.sell_angle;
    const evidence: CandidateEvidence[] = [
      { kind: 'repo', url: repo.url, text: facts },
      { kind: 'repo', url: repo.url, text: `Licence: ${repo.license_spdx} (permissive: it may be hosted and sold, keeping its notices).` },
      ...(repo.description ? [{ kind: 'repo' as const, url: repo.url, text: `GitHub description: ${repo.description}` }] : []),
      {
        kind: 'repo',
        url: `${repo.url}#readme`,
        text: `Guess (a model's capability card, written from the README): ${card.summary} Sell angle: ${s.offer} for ${s.buyer}. Why it is not sold yet: ${s.why_not_sold}`.slice(0, 1000),
      },
      { kind: 'repo', url: repo.url, text: `Guess (a model's reading, not a checked fact): gap ${score} of 100. ${j.reasons.map((r) => r.trim()).join(' ')}`.slice(0, 1000) },
      partnerEvidence(repo, maintainers),
    ];
    const title = `${repo.full_name.split('/')[1]}: ${s.offer.replace(/^guess:\s*/i, '')}`.slice(0, 200);
    await fileCandidate({ workspaceId: opts.workspaceId, source: 'repo', repoId: repo.id, dedupeKey: repo.full_name, title, idea, evidence, score });
    await update('repos', repo.id, { status: 'candidate' });
    result.candidates.push({ fullName: repo.full_name, score, idea });
  }

  say(
    `done: ${result.stored} stored, ${result.admitted} admitted, ${result.refused} refused, ${result.carded} carded, ${result.embedded} embedded, ` +
      `${result.scored} scored, ${result.candidates.length} candidates; $${result.spentUsd.toFixed(3)} model, $${result.embedSpentUsd.toFixed(4)} embeddings`,
  );
  return result;
}

const INDEX_KIND = 'system.repo_index';

/** The handler for 'system.repo_index' (a declared function: the engine reads it while its own module loads). */
export async function runRepoIndexJob(job: Job, workerId: string): Promise<void> {
  const p = parseOr<Record<string, unknown> | null>(job.payload_json || '{}', {});
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const payload: IndexOptions = { maxRepos: n(p?.maxRepos), maxScore: n(p?.maxScore), maxSpendUsd: n(p?.maxSpendUsd), maxCards: n(p?.maxCards), maxEmbedUsd: n(p?.maxEmbedUsd) };
  try {
    const r = await indexRepos(payload);
    const { stored, admitted, carded, scored, spentUsd, embedSpentUsd, stopped } = r;
    log.info('repo index finished', { stored, admitted, carded, scored, candidates: r.candidates.length, spentUsd, embedSpentUsd, stopped });
  } catch (e) {
    // Let the queue retry with backoff. On the last attempt, give up on this run but keep the daily schedule.
    if (job.attempts < job.max_attempts) throw e;
    log.error('repo index failed; waiting for the next run', { error: (e as Error).message });
  }
  await tx(async () => {
    await complete(job, workerId);
    if (process.env.PIVOT_REPO_INDEX === 'on') await enqueue({ kind: INDEX_KIND, runAt: new Date(Date.now() + DAY_MS).toISOString() });
  });
}
