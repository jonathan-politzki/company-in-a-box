// The index of open-source projects: find proven software, describe what it
// can do, and file the ones nobody is selling as idea candidates.
//
// One run:
//   1. Discover (src/repos/discover.ts): category, rising and organisation
//      searches for established, growing, maintained projects. Stored with a
//      snapshot of their stars.
//   2. Gate (src/capabilities/gate.ts), in code. Metadata first, which costs
//      nothing; then, for what survives, the README (from raw.githubusercontent,
//      which has no hourly limit, or the API with a token), contributors and
//      recent star growth while GitHub's hourly allowance lasts. Every
//      decision is stored with its reasons.
//   3. Card (src/capabilities/card.ts): one fast-model call per admitted
//      project, playbook 'capability-card'.
//   4. Embed the cards (src/tools/embeddings.ts) for search by meaning.
//   5. Score the go-to-market gap (playbook 'repo-gap') with the card as input.
//      A permissive project at or above the threshold is filed as an idea
//      candidate whose idea is the card's sell angle, with the maintainers'
//      organisation and public pages as evidence (the partner route).
//
// Bounded on every side: projects stored, enriched, carded and scored per run,
// model spend (PIVOT_REPO_INDEX_MAX_USD, default $3) and embedding spend
// (PIVOT_REPO_INDEX_EMBED_MAX_USD, default $1). The spend belongs to no test.
// GitHub is only read; searches are spaced to its limits, and a refused call is
// never retried: that kind of read stops for this run, with the reason.
//
// Safe to repeat: every step reads what earlier runs wrote and does only what
// is missing (ungated, uncarded, unembedded, scored on no card or an old one).
//
// The job ('system.repo_index') runs when a person queues it. It queues itself
// again for a day later only when PIVOT_REPO_INDEX=on.

import { z } from 'zod';
import { all, one, run, tx, update } from '../db';
import { complete, enqueue, type Job } from '../jobs';
import { generateJson, type CostSink, type ModelTier } from '../llm';
import { log } from '../log';
import { github, GithubRateLimitError, type GithubIndexClient, type GithubOwner, type GithubRepo } from '../tools/github';
import { embeddings as defaultEmbedder, type Embedder } from '../tools/embeddings';
import type { CandidateEvidence, Repo } from '../types';
import { draftCard, getCard, maintainersOf, saveCard, sellAngleIdea, sha256, updateMaintainers, type CapabilityCard, type CardMaintainers } from '../capabilities/card';
import { decideGate, refusedByShape, shapeChecks, type GateDecision, type GateRepo } from '../capabilities/gate';
import { embedCards } from '../capabilities/search';
import { discoverySearches, orgSiblingSearches, type DiscoverySearch } from './discover';
import { classifyLicense } from './license';
import { README_EXCERPT_CHARS, repoFacts, upsertRepo } from './store';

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
          maintainers: { owner: card.maintainers.owner, owner_type: card.maintainers.owner_type, name: card.maintainers.name, website: card.maintainers.website, project_homepage: card.maintainers.project_homepage },
        }
      : null,
    readme_excerpt: readme ? readme.slice(0, GAP_README_CHARS) : null,
  };
}

/**
 * The score the index keeps: capped when the gap judgement found the
 * maintainers already selling it, and low when the card says it is not a
 * product. The card's own commercial flag is shown to the judgement as
 * evidence; the judgement decides, since it weighs it against the README.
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
  /** Capability cards written per run. */
  maxCards?: number;
  /** Projects scored per run. Kept as the old name for the job's payload. */
  maxScore?: number;
  /** Model spend per run (cards and scores), USD. */
  maxSpendUsd?: number;
  /** Embedding spend per run, USD. */
  maxEmbedUsd?: number;
  /** The model the gap is judged on. Default PIVOT_REPO_GAP_MODEL, else 'fast'. */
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
  fileCandidate?: typeof import('../ideas').fileCandidate;
  now?: () => number;
  /** The pause between searches. Replaceable in tests. */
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
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v >= 0 ? v : fallback;
};

// Which projects to spend reads and judgements on first. Projects that read
// like something an organisation runs go first; within a group the
// fastest-growing lead. This only orders the queue.
const OPERATED =
  /\b(self[- ]?hosted|server|database|db|platform|infrastructure|infra|orchestrat\w*|pipelines?|workflows?|engine|gateway|proxy|queue|scheduler|observability|monitoring|kubernetes|k8s|cluster|distributed|backend|api|sdk|framework|runtime|vector|storage|search|auth\w*|etl|analytics|warehouse|stream\w*|deploy\w*|devops|mlops|llmops|rag|agents?|teams?|harness)\b/i;
const PERSONAL =
  /\b(desktop|macos|windows|android|ios|iphone|app store|menu ?bar|wallpaper|theme|dotfiles|game|emulator|prompts?|skills?|cursor[- ]rules|plugin|extension|book|guide|notes|blog|free|crack\w*|personal|offline|on your (own )?(computer|machine|device))\b/i;

/** 2: reads like something an organisation runs. 1: unclear. 0: reads like a personal tool. */
export function operatedHint(repo: Pick<Repo, 'description' | 'topics_json'>): 0 | 1 | 2 {
  let topics: string[] = [];
  try {
    topics = JSON.parse(repo.topics_json);
  } catch {}
  const text = `${repo.description ?? ''} ${topics.join(' ').replace(/-/g, ' ')}`;
  if (PERSONAL.test(text)) return 0;
  return OPERATED.test(text) ? 2 : 1;
}

const topicsOf = (r: Pick<Repo, 'topics_json'>): string[] => {
  try {
    return JSON.parse(r.topics_json);
  } catch {
    return [];
  }
};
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

const ownerOf = (r: IndexedRepo): GithubOwner | null => {
  if (!r.owner_json) return null;
  try {
    return JSON.parse(r.owner_json);
  } catch {
    return null;
  }
};

/** The partner route, as evidence: who maintains it and where they can be reached in public. */
export function partnerEvidence(repo: Pick<Repo, 'url' | 'full_name'>, m: CardMaintainers): CandidateEvidence {
  const where = [m.profile_url, m.website, m.project_homepage, m.public_email ? `public address ${m.public_email}` : null, m.twitter ? `@${m.twitter} on X` : null].filter(Boolean).join('; ');
  return {
    kind: 'repo',
    url: m.profile_url,
    text: `Partner route: ${repo.full_name} is maintained by ${m.name ?? m.owner} (${m.owner_type === 'Organization' ? 'a GitHub organisation' : m.owner_type === 'User' ? 'one GitHub user' : 'GitHub owner'} "${m.owner}"). Public pages: ${where}. A person may approach them as a go-to-market partner instead of competing; Pivot contacts nobody. (Read from ${m.source}.)`.slice(0, 1000),
  };
}

/** Refresh the index: discover, gate, card, embed, score, file. */
export async function indexRepos(opts: IndexOptions = {}): Promise<IndexResult> {
  const client = opts.github ?? github;
  const generate = opts.generateJson ?? generateJson;
  const embedder = opts.embedder ?? defaultEmbedder;
  const clock = opts.now ?? Date.now;
  const at = clock();
  const maxRepos = Math.max(0, Math.trunc(opts.maxRepos ?? envNum('PIVOT_REPO_INDEX_MAX', 300)));
  const maxSearches = Math.max(0, Math.trunc(opts.maxSearches ?? envNum('PIVOT_REPO_INDEX_SEARCHES', 120)));
  const maxEnrich = Math.max(0, Math.trunc(opts.maxEnrich ?? envNum('PIVOT_REPO_INDEX_ENRICH', 300)));
  const maxCards = Math.max(0, Math.trunc(opts.maxCards ?? envNum('PIVOT_REPO_INDEX_CARDS', 300)));
  const maxScore = Math.max(0, Math.trunc(opts.maxScore ?? envNum('PIVOT_REPO_INDEX_SCORE_MAX', 300)));
  const maxSpend = opts.maxSpendUsd ?? envNum('PIVOT_REPO_INDEX_MAX_USD', 3);
  const maxEmbed = opts.maxEmbedUsd ?? envNum('PIVOT_REPO_INDEX_EMBED_MAX_USD', 1);
  const gapModel: ModelTier = opts.gapModel ?? (process.env.PIVOT_REPO_GAP_MODEL === 'smart' ? 'smart' : 'fast');
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? 4)));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const say = (line: string) => {
    log.info('repo index', { line });
    opts.onProgress?.(line);
  };
  const result: IndexResult = { searches: 0, found: 0, stored: 0, admitted: 0, refused: 0, refusedByMetadata: 0, carded: 0, embedded: 0, scored: 0, candidates: [], spentUsd: 0, embedSpentUsd: 0, stopped: [] };
  const stop = (line: string) => {
    if (!result.stopped.includes(line)) result.stopped.push(line);
    say(line);
  };

  // GitHub's two allowances. The core one is shared with everything else this hour, so some is kept back.
  // Asked only when the run is about to read GitHub (asking is free, but a run with nothing to read asks nothing).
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
  const spendCore = (n = 1): boolean => {
    if (coreLeft < n) return false;
    coreLeft -= n;
    return true;
  };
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
    const lists: { via: string; repos: GithubRepo[] }[] = [];
    let searchStopped = false;
    const runSearch = async (s: DiscoverySearch): Promise<void> => {
      for (let page = 1; page <= s.pages && !searchStopped; page++) {
        if (result.searches >= maxSearches) {
          searchStopped = true;
          stop(`The run's ${maxSearches} searches are used; the rest wait for the next run.`);
          return;
        }
        if (searchLeft <= 0) {
          // The search allowance resets every minute: wait for it when it is near, rather than end the run.
          const wait = searchReset ? Date.parse(searchReset) - clock() + 1500 : 61_000;
          if (wait > 0 && wait <= 65_000) await sleep(wait);
          searchLeft = client.authenticated ? 30 : 10;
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
            searchLeft = client.authenticated ? 30 : 10;
            page--;
            continue;
          }
          searchStopped = true;
          stop(`Searching stopped: ${e.message}`);
          return;
        }
      }
    };
    const plan = opts.searches ?? discoverySearches(at);
    for (const s of plan) {
      if (searchStopped) break;
      await runSearch(s);
    }
    // Organisation siblings: the organisations already found, best first.
    if (!searchStopped && !opts.searches) {
      const orgStars = new Map<string, number>();
      for (const l of lists) for (const r of l.repos) if (r.ownerType === 'Organization' && !refusedByShape(gateRepoOfGithub(r), at)) {
        const org = r.fullName.split('/')[0].toLowerCase();
        orgStars.set(org, Math.max(orgStars.get(org) ?? 0, r.stars));
      }
      const orgs = [...orgStars.entries()].sort((a, b) => b[1] - a[1]).slice(0, 36).map(([o]) => o);
      for (const s of orgSiblingSearches(orgs, at)) {
        if (searchStopped) break;
        await runSearch(s);
      }
    }

    // Take from each list in turn, so no one slice fills the run. The shape gate refuses lists and lessons before they take a place.
    const picked = new Map<string, { gh: GithubRepo; via: string }>();
    for (let i = 0; picked.size < maxRepos && lists.some((l) => i < l.repos.length); i++) {
      for (const l of lists) {
        const r = l.repos[i];
        if (r && picked.size < maxRepos && !picked.has(r.fullName.toLowerCase())) picked.set(r.fullName.toLowerCase(), { gh: r, via: l.via });
      }
    }
    const stamp = new Date(at).toISOString();
    for (const { gh, via } of picked.values()) {
      const repo = (await upsertRepo(gh, { at: stamp, discoveredVia: via })) as IndexedRepo;
      result.stored++;
      // Archived and forks are only visible on the search result, so judge the shape here.
      const shape = shapeChecks({ ...gateRepoOf(repo), archived: gh.archived, is_fork: gh.isFork }, at);
      if (shape.some((c) => c.ok === false) && repo.gate_status !== 'refused') {
        const refused = shape.filter((c) => c.ok === false);
        await saveGate(repo.id, { verdict: 'refused', checks: shape, reasons: refused.map((c) => c.detail), at: stamp });
        result.refused++;
        result.refusedByMetadata++;
      }
    }
    if (result.stored) say(`stored ${result.stored} projects; ${result.refusedByMetadata} refused on their metadata alone`);
  }

  // ---- 2. Gate what is not gated yet: a read or two each, the most promising first.
  const ungated = (await all<IndexedRepo>(
    `SELECT * FROM repos WHERE gate_status IS NULL AND status != 'dismissed' ORDER BY stars_per_day DESC NULLS LAST, stars DESC, full_name LIMIT ?`,
    Math.max(1, maxEnrich * 3),
  ))
    .map((repo) => ({ repo, hint: operatedHint(repo) }))
    .sort((a, b) => b.hint - a.hint)
    .map((x) => x.repo);
  if (ungated.length) await readLimits();
  let readmeStopped = false;
  let enriched = 0;
  const stamp = () => new Date(clock()).toISOString();
  await pool(ungated, concurrency, async (repo) => {
    // Metadata again (a project added by hand, or one from before the gate existed).
    if (refusedByShape(gateRepoOf(repo), clock())) {
      const d = decideGate(gateRepoOf(repo), {}, clock());
      await saveGate(repo.id, { ...d, verdict: 'refused' });
      result.refused++;
      result.refusedByMetadata++;
      return;
    }
    if (enriched >= maxEnrich || readmeStopped) return;
    enriched++;
    let readme: string | null | undefined = undefined;
    try {
      // The raw file costs no API allowance; with a token and allowance to spare, the API is just as good.
      const r = client.authenticated && spendCore() ? await client.getReadme(repo.full_name, { maxChars: README_EXCERPT_CHARS }) : await client.getReadmeRaw(repo.full_name, { maxChars: README_EXCERPT_CHARS });
      readme = r?.text ?? null;
    } catch (e) {
      if (e instanceof GithubRateLimitError) {
        readmeStopped = true;
        stop(`Reading READMEs stopped: ${e.message}`);
        return;
      }
      say(`could not read the README of ${repo.full_name}: ${(e as Error).message.slice(0, 160)}`);
      return;
    }
    let contributors: number | null = repo.contributors;
    let growth = repo.stars_per_day;
    let growthSource = repo.growth_source;
    if (!coreStopped) {
      try {
        if (contributors == null && spendCore()) contributors = await client.countContributors(repo.full_name);
        if (growth == null && repo.stars <= 40_000 && spendCore(2)) {
          const rate = await client.recentStarRate(repo.full_name, repo.stars, clock());
          if (rate) {
            growth = rate.perDay;
            growthSource = 'stargazers';
          }
        }
      } catch (e) {
        if (e instanceof GithubRateLimitError) coreLimited(e);
        else say(`could not count contributors or stars of ${repo.full_name}: ${(e as Error).message.slice(0, 160)}`);
      }
    }
    await update('repos', repo.id, {
      readme_excerpt: readme ?? repo.readme_excerpt,
      contributors,
      stars_per_day: growth,
      growth_source: growthSource,
    });
    const d = decideGate({ ...gateRepoOf(repo), stars_per_day: growth, growth_source: growthSource }, { readme, contributors }, clock());
    await saveGate(repo.id, d);
    if (d.verdict === 'admitted') result.admitted++;
    else if (d.verdict === 'refused') result.refused++;
  });
  say(`gate: ${result.admitted} admitted, ${result.refused} refused (${result.refusedByMetadata} on metadata alone)`);

  // ---- 3. Cards for admitted projects without one, or whose README changed.
  // Charged to no test: the sink only adds up what this run spent.
  const sink: CostSink = { log: (line) => log.info('repo index', { line }), addCost: async (usd) => void (result.spentUsd += usd) };
  let lastCost = 0.01;
  let inFlight = 0;
  let budgetStopped = false;
  let modelDown = false;
  const canSpend = (): boolean => {
    if (modelDown) return false;
    if (result.spentUsd + lastCost * (inFlight + 1) > maxSpend) {
      if (!budgetStopped) stop(`The model budget for this run ($${maxSpend.toFixed(2)}) is nearly spent ($${result.spentUsd.toFixed(2)}); the rest wait for the next run.`);
      budgetStopped = true;
      return false;
    }
    return true;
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
      say(`could not ${what}: ${(e as Error).message.slice(0, 200)}`);
      if (/paused until|circuit|rate limit/i.test((e as Error).message)) {
        modelDown = true;
        stop(`The model is unavailable: ${(e as Error).message.slice(0, 200)}`);
      }
      return null;
    } finally {
      inFlight--;
    }
  };

  const toCard = maxCards
    ? await all<IndexedRepo & { card_readme_hash: string | null }>(
        `SELECT r.*, c.readme_hash AS card_readme_hash FROM repos r LEFT JOIN capability_cards c ON c.repo_id = r.id
         WHERE r.gate_status = 'admitted' AND r.status != 'dismissed' AND (c.repo_id IS NULL OR c.readme_hash IS DISTINCT FROM encode(sha256(convert_to(COALESCE(r.readme_excerpt, ''), 'UTF8')), 'hex'))
         ORDER BY r.stars_per_day DESC NULLS LAST, r.stars DESC, r.full_name LIMIT ?`,
        maxCards,
      )
    : [];
  await pool(toCard, concurrency, async (repo) => {
    const card = await modelCall(`write the card of ${repo.full_name}`, () =>
      draftCard(repo, repo.readme_excerpt ? { url: `${repo.url}#readme`, text: repo.readme_excerpt } : null, ownerOf(repo), { generateJson: generate, ctx: sink }),
    );
    if (!card) return;
    await saveCard(repo, card, { readmeHash: sha256(repo.readme_excerpt ?? '') });
    result.carded++;
  });
  if (toCard.length) say(`cards: ${result.carded} written`);

  // ---- 4. Embeddings.
  const emb = await embedCards({ embedder, ctx: { log: sink.log, addCost: async (usd) => void (result.embedSpentUsd += usd) }, maxSpendUsd: maxEmbed });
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
  const fileCandidate = opts.fileCandidate ?? (await import('../ideas')).fileCandidate;
  const scoredRows: { repo: IndexedRepo; card: CapabilityCard; j: GapJudgement; score: number }[] = [];
  await pool(toScore, concurrency, async (repo) => {
    const card = JSON.parse(repo.card_json) as CapabilityCard;
    const j = await modelCall(`judge ${repo.full_name}`, () =>
      generate({ ctx: sink, playbook: 'repo-gap', input: gapInput(repo, card, repo.readme_excerpt), schema: gapSchema, model: gapModel, effort: gapModel === 'fast' ? 'low' : 'medium', maxTokens: 3000 }),
    );
    if (!j) return;
    j.reasons = j.reasons.slice(0, 4);
    const score = finalGapScore(j, card);
    const commercial = j.has_commercial_offering;
    const reason = [
      ...j.reasons.map((r) => r.trim()),
      `Who would pay: ${j.buyer.trim()}`,
      commercial ? `Already sold: ${(j.commercial_evidence.trim() || card.commercial_offering.evidence.trim() || 'the card says so').slice(0, 300)}` : '',
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 2000);
    // Only a project nobody filed, started or dismissed meanwhile is updated.
    const judged = await one<IndexedRepo>(
      `UPDATE repos SET has_commercial_offering = ?, gtm_gap_score = ?, gtm_gap_reason = ?, gap_card_hash = ?, gap_scored_at = ?, status = 'scored'
       WHERE id = ? AND status IN ('indexed', 'scored') RETURNING *`,
      commercial ? 1 : 0,
      score,
      reason,
      sha256(repo.card_json),
      stamp(),
      repo.id,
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
        else say(`could not read the owner of ${repo.full_name}: ${(e as Error).message.slice(0, 160)}`);
      }
    }
    const maintainers = maintainersOf(repo, owner);
    await updateMaintainers(repo.id, maintainers);
    const idea = sellAngleIdea(card);
    const growth = repo.stars_per_day == null ? null : Math.round(repo.stars_per_day * 10) / 10;
    const read = stamp().slice(0, 10);
    const evidence: CandidateEvidence[] = [
      { kind: 'repo', url: repo.url, text: `${repo.full_name} has ${repo.stars} GitHub stars and ${repo.forks} forks${growth != null ? `, gaining about ${growth} stars a day (${repo.growth_source === 'stargazers' ? 'from its newest stargazers' : repo.growth_source === 'snapshots' ? 'between two readings' : 'over its age'})` : ''}, last pushed ${repo.pushed_at?.slice(0, 10) ?? 'unknown'} (read ${read}).` },
      { kind: 'repo', url: repo.url, text: `Licence: ${repo.license_spdx} (permissive: it may be hosted and sold, keeping its notices).` },
      ...(repo.description ? [{ kind: 'repo' as const, url: repo.url, text: `GitHub description: ${repo.description}` }] : []),
      { kind: 'repo', url: `${repo.url}#readme`, text: `Guess (a model's capability card, written from the README): ${card.summary} Sell angle: ${card.sell_angle.offer} for ${card.sell_angle.buyer}. Why it is not sold yet: ${card.sell_angle.why_not_sold}`.slice(0, 1000) },
      { kind: 'repo', url: repo.url, text: `Guess (a model's reading, not a checked fact): gap ${score} of 100. ${j.reasons.map((r) => r.trim()).join(' ')}`.slice(0, 1000) },
      partnerEvidence(repo, maintainers),
    ];
    await fileCandidate({
      workspaceId: opts.workspaceId,
      source: 'repo',
      repoId: repo.id,
      dedupeKey: repo.full_name,
      title: `${repo.full_name.split('/')[1]}: ${card.sell_angle.offer.replace(/^guess:\s*/i, '')}`.slice(0, 200),
      idea,
      evidence,
      score,
    });
    await update('repos', repo.id, { status: 'candidate' });
    result.candidates.push({ fullName: repo.full_name, score, idea });
  }

  say(
    `done: ${result.stored} stored, ${result.admitted} admitted, ${result.refused} refused, ${result.carded} carded, ${result.embedded} embedded, ${result.scored} scored, ${result.candidates.length} candidates; $${result.spentUsd.toFixed(3)} model, $${result.embedSpentUsd.toFixed(4)} embeddings`,
  );
  return result;
}

/** The card of a project, for the API and the CLI. */
export { getCard };

const INDEX_KIND = 'system.repo_index';

/**
 * The handler for 'system.repo_index'. A declared function, not a const: the
 * engine reads it while its own module is still loading.
 */
export async function runRepoIndexJob(job: Job, workerId: string): Promise<void> {
  let payload: Pick<IndexOptions, 'maxRepos' | 'maxScore' | 'maxSpendUsd' | 'maxCards' | 'maxEmbedUsd'> = {};
  try {
    const p = JSON.parse(job.payload_json || '{}');
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    payload = { maxRepos: n(p?.maxRepos), maxScore: n(p?.maxScore), maxSpendUsd: n(p?.maxSpendUsd), maxCards: n(p?.maxCards), maxEmbedUsd: n(p?.maxEmbedUsd) };
  } catch {}

  try {
    const r = await indexRepos(payload);
    log.info('repo index finished', { stored: r.stored, admitted: r.admitted, carded: r.carded, scored: r.scored, candidates: r.candidates.length, spentUsd: r.spentUsd, embedSpentUsd: r.embedSpentUsd, stopped: r.stopped });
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
