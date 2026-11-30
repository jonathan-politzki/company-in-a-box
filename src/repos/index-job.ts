// The index of open-source projects (direction B: project first).
//
// One run: a small set of GitHub searches for fast-growing projects, stored
// with a snapshot of their stars; then, for the fastest-growing projects not
// yet judged, one model call each (playbook 'repo-gap') on whether somebody
// already sells the project and how wide its go-to-market gap is. A permissive
// project with a wide gap is filed as an idea candidate; a person starts a
// 'repo' test from it.
//
// Bounded on every side: projects per run (PIVOT_REPO_INDEX_MAX, default 60),
// projects judged per run (PIVOT_REPO_INDEX_SCORE_MAX, default 15) and model
// spend per run (PIVOT_REPO_INDEX_MAX_USD, default $1). The spend belongs to
// no test; it is recorded in llm_calls with no test id. GitHub is only read:
// searches are spaced out, and a refused call (rate limit) is never retried.
// It ends the searching, or the README reads, for this run, with the reason
// in the result.
//
// The job ('system.repo_index') runs when a person queues it. It queues itself
// again for a day later only when PIVOT_REPO_INDEX=on.

import { z } from 'zod';
import { all, one, tx, update } from '../db';
import { complete, enqueue, type Job } from '../jobs';
import { generateJson, type CostSink } from '../llm';
import { log } from '../log';
import { github, GithubRateLimitError, type GithubClient, type GithubRepo } from '../tools/github';
import type { CandidateEvidence, Repo } from '../types';
import { README_EXCERPT_CHARS, repoFacts, upsertRepo } from './store';

/** A permissive project scoring at least this is filed as an idea candidate. */
export const GAP_CANDIDATE_THRESHOLD = 70;
/** A project that already sells something has, by definition, no wide gap: its score is held at or below this. */
export const COMMERCIAL_SCORE_CAP = 45;
const DAY_MS = 86_400_000;

export const gapSchema = z.object({
  what_it_does: z.string().min(1).describe('What the project does, as a short noun phrase a buyer would recognise, e.g. "a memory layer for LLM agents". No project name.'),
  has_commercial_offering: z.boolean().describe('True when the project, or a company behind it, already sells it: a hosted cloud, a pricing page, an enterprise edition, paid support.'),
  commercial_evidence: z.string().describe('What shows that, from the README or the metadata (a link, a phrase). When you only know it from memory, begin with "Guess:". Empty when there is none.'),
  buyer: z.string().min(1).describe('Who would pay for a hosted, managed or supported version: a job title in a kind of company. Begin with "Guess:" when the README does not show who uses it.'),
  gap_score: z.number().int().min(0).max(100).describe('0-100: how wide the go-to-market gap is.'),
  reasons: z.array(z.string().min(1)).min(1).max(4).describe('The reasons for the score, most important first, each one sentence.'),
});
export type GapJudgement = z.infer<typeof gapSchema>;

export interface IndexOptions {
  /** Projects stored per run. */
  maxRepos?: number;
  /** Projects judged by the model per run. */
  maxScore?: number;
  /** Model spend per run, USD. */
  maxSpendUsd?: number;
  workspaceId?: string;
  github?: GithubClient;
  generateJson?: typeof generateJson;
  fileCandidate?: typeof import('../ideas').fileCandidate;
  now?: () => number;
  /** The pause between searches. Replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** A line of progress (the CLI prints it; the job logs it). */
  onProgress?: (line: string) => void;
}

export interface IndexResult {
  searches: number;
  found: number;
  stored: number;
  scored: number;
  candidates: { fullName: string; score: number; idea: string }[];
  spentUsd: number;
  /** Why the run did less than it was allowed to, in plain words. Empty when it did everything. */
  stopped: string[];
}

const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v >= 0 ? v : fallback;
};

/** The searches of one run. Dates move with the day, so each run sees what is new. */
export function indexSearches(at: number): { name: string; q: string; sort: 'stars' | 'updated' }[] {
  const day = (daysAgo: number) => new Date(at - daysAgo * DAY_MS).toISOString().slice(0, 10);
  const slice = (topic: string) => ({ name: `topic ${topic}`, q: `topic:${topic} created:>${day(540)} stars:>800 archived:false`, sort: 'stars' as const });
  return [
    { name: 'new and starred', q: `created:>${day(90)} stars:>500 archived:false`, sort: 'stars' },
    { name: 'under a year old, many stars', q: `created:>${day(365)} stars:>3000 archived:false`, sort: 'stars' },
    { name: 'recently pushed, high stars', q: `pushed:>${day(7)} created:>${day(1095)} stars:5000..40000 archived:false`, sort: 'updated' },
    slice('ai'),
    slice('agents'),
    slice('developer-tools'),
    slice('data'),
    slice('infrastructure'),
  ];
}

/** Lists, tutorials and the like are not products anyone could host. */
const NOT_A_PRODUCT = /\b(awesome|curated|list of|roadmap|interview|tutorials?|courses?|cheat ?sheets?|leaked|system prompts?)\b/i;
const worthStoring = (r: GithubRepo): boolean => !r.archived && !r.isFork && !NOT_A_PRODUCT.test(`${r.fullName.split('/')[1].replace(/[-_.]/g, ' ')} ${r.description ?? ''}`);

// Which unjudged projects to spend the run's few judgements on. Raw star growth
// puts viral desktop apps, prompt collections and books first, and none of
// those can be hosted or supported for money. So projects that read like
// something an organisation runs go first, and ones that read like a personal
// tool go last; within each group the fastest-growing lead. This only orders
// the queue. Every project is judged in the end, and the judgement is the model's.
const OPERATED =
  /\b(self[- ]?hosted|server|database|db|platform|infrastructure|infra|orchestrat\w*|pipelines?|workflows?|engine|gateway|proxy|queue|scheduler|observability|monitoring|kubernetes|k8s|cluster|distributed|backend|api|sdk|framework|runtime|vector|storage|search|auth\w*|etl|analytics|warehouse|stream\w*|deploy\w*|devops|mlops|llmops|rag|agents?)\b/i;
const PERSONAL =
  /\b(desktop|macos|windows|android|ios|iphone|app store|menu ?bar|wallpaper|theme|dotfiles|game|emulator|prompts?|skills?|cursor[- ]rules|plugin|extension|book|guide|notes|blog|free|crack\w*|personal|offline|local[- ]first|on your (own )?(computer|machine|device))\b/i;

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

function ideaLine(repo: Repo, j: GapJudgement): string {
  const what = j.what_it_does.trim().replace(/[.\s]+$/, '');
  const who = j.buyer.trim().replace(/^guess:\s*/i, '').replace(/[.\s]+$/, '');
  return `A hosted, supported version of ${repo.full_name.split('/')[1]} (${what}) for ${who}`;
}

/** Refresh the index, judge the best unjudged projects, file the candidates. */
export async function indexRepos(opts: IndexOptions = {}): Promise<IndexResult> {
  const client = opts.github ?? github;
  const generate = opts.generateJson ?? generateJson;
  const at = (opts.now ?? Date.now)();
  const maxRepos = Math.max(0, Math.trunc(opts.maxRepos ?? envNum('PIVOT_REPO_INDEX_MAX', 60)));
  const maxScore = Math.max(0, Math.trunc(opts.maxScore ?? envNum('PIVOT_REPO_INDEX_SCORE_MAX', 15)));
  const maxSpend = opts.maxSpendUsd ?? envNum('PIVOT_REPO_INDEX_MAX_USD', 1);
  const say = (line: string) => {
    log.info('repo index', { line });
    opts.onProgress?.(line);
  };
  const result: IndexResult = { searches: 0, found: 0, stored: 0, scored: 0, candidates: [], spentUsd: 0, stopped: [] };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // GitHub limits searches and other reads separately, so one being refused does not end the other.
  let searchStopped = false;
  let readsStopped = false;
  const rateLimited = (what: 'search' | 'reads', e: GithubRateLimitError) => {
    if (what === 'search') searchStopped = true;
    else readsStopped = true;
    const line = `${what === 'search' ? 'Searching stopped' : 'Reading READMEs stopped'}: ${e.message}`;
    result.stopped.push(line);
    say(line);
  };

  // ---- 1. Search. Ask first how many searches GitHub will allow, and make no more than that.
  const searches = maxRepos > 0 ? indexSearches(at) : [];
  let coreLeft = Infinity;
  let allowed = searches.length;
  if (searches.length) {
    try {
      const limit = await client.rateLimit();
      coreLeft = limit.core.remaining;
      allowed = Math.min(searches.length, limit.search.remaining);
      if (allowed < searches.length) {
        result.stopped.push(`GitHub allowed ${limit.search.remaining} of ${searches.length} searches (resets at ${limit.search.resetAt}); the rest were skipped.`);
      }
    } catch (e) {
      if (e instanceof GithubRateLimitError) rateLimited('search', e);
      else say(`could not read GitHub's rate limit (${(e as Error).message}); going on carefully`);
    }
  }
  const perPage = Math.max(5, Math.min(50, Math.ceil((maxRepos * 2) / Math.max(1, searches.length))));
  const lists: GithubRepo[][] = [];
  // Unauthenticated callers get ten searches a minute and are cut off sooner for bursts, so go slowly.
  const pauseMs = client.authenticated ? 1000 : 3000;
  for (const [i, s] of searches.slice(0, allowed).entries()) {
    if (searchStopped) break;
    if (i > 0) await sleep(pauseMs);
    try {
      const repos = (await client.searchRepos(s.q, { sort: s.sort, perPage })).filter(worthStoring);
      result.searches++;
      result.found += repos.length;
      lists.push(repos);
      say(`search "${s.name}": ${repos.length} projects`);
    } catch (e) {
      if (!(e instanceof GithubRateLimitError)) throw e;
      rateLimited('search', e);
    }
  }

  // Take from each search in turn, so no one slice fills the run.
  const picked = new Map<string, GithubRepo>();
  for (let i = 0; picked.size < maxRepos && lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      const r = l[i];
      if (r && picked.size < maxRepos && !picked.has(r.fullName.toLowerCase())) picked.set(r.fullName.toLowerCase(), r);
    }
  }
  const stamp = new Date(at).toISOString();
  for (const r of picked.values()) {
    await upsertRepo(r, { at: stamp });
    result.stored++;
  }
  if (result.stored) say(`stored ${result.stored} projects`);

  // ---- 2. Judge the fastest-growing projects that have no score yet and a licence that could allow an offering.
  const pool = maxScore
    ? await all<Repo>(
        `SELECT * FROM repos WHERE gtm_gap_score IS NULL AND status = 'indexed' AND license_class IN ('permissive', 'restricted')
         ORDER BY stars_per_day DESC NULLS LAST, stars DESC, full_name LIMIT ?`,
        maxScore * 8,
      )
    : [];
  // A stable sort: within a group the pool's order (fastest-growing first) is kept.
  const pending = pool
    .map((repo) => ({ repo, hint: operatedHint(repo) }))
    .sort((a, b) => b.hint - a.hint)
    .slice(0, maxScore)
    .map((x) => x.repo);
  // Charged to no test: the sink only adds up what this run spent.
  const sink: CostSink = {
    log: (line) => log.info('repo index', { line }),
    addCost: async (usd) => void (result.spentUsd += usd),
  };
  let lastCost = 0.05;
  for (let repo of pending) {
    if (result.spentUsd + lastCost > maxSpend) {
      result.stopped.push(`The model budget for this run ($${maxSpend.toFixed(2)}) is nearly spent ($${result.spentUsd.toFixed(2)}); ${pending.length - result.scored} projects wait for the next run.`);
      break;
    }
    // The README is what the judgement rests on. Without one (and without a way to get it) the project waits.
    if (!repo.readme_excerpt) {
      if (readsStopped || coreLeft < 2) {
        if (!readsStopped) result.stopped.push('GitHub\'s hourly limit is nearly used; projects without a stored README wait for the next run.');
        readsStopped = true;
        continue;
      }
      try {
        coreLeft--;
        const readme = await client.getReadme(repo.full_name, { maxChars: README_EXCERPT_CHARS });
        if (readme?.text) {
          await update('repos', repo.id, { readme_excerpt: readme.text });
          repo = { ...repo, readme_excerpt: readme.text };
        }
      } catch (e) {
        if (!(e instanceof GithubRateLimitError)) throw e;
        rateLimited('reads', e);
        continue;
      }
    }

    const before = result.spentUsd;
    let j: GapJudgement;
    try {
      j = await generate({
        ctx: sink,
        playbook: 'repo-gap',
        input: { project: repoFacts(repo), readme_excerpt: repo.readme_excerpt ?? null },
        schema: gapSchema,
        maxTokens: 4000,
      });
    } catch (e) {
      // One project the model could not judge must not end the run; it stays unjudged for the next one.
      say(`could not judge ${repo.full_name}: ${(e as Error).message.slice(0, 200)}`);
      lastCost = Math.max(lastCost, result.spentUsd - before);
      if (/paused until|circuit|rate limit/i.test((e as Error).message)) {
        result.stopped.push(`The model is unavailable: ${(e as Error).message.slice(0, 200)}`);
        break;
      }
      continue;
    }
    lastCost = Math.max(0.005, result.spentUsd - before);

    const score = j.has_commercial_offering ? Math.min(j.gap_score, COMMERCIAL_SCORE_CAP) : j.gap_score;
    const reason = [...j.reasons.map((r) => r.trim()), `Who would pay: ${j.buyer.trim()}`, j.commercial_evidence.trim() ? `Already sold: ${j.commercial_evidence.trim()}` : '']
      .filter(Boolean)
      .join(' ')
      .slice(0, 2000);
    // Only a project nobody judged or dismissed meanwhile is updated.
    const judged = await one<Repo>(
      `UPDATE repos SET has_commercial_offering = ?, gtm_gap_score = ?, gtm_gap_reason = ?, status = 'scored' WHERE id = ? AND status = 'indexed' RETURNING *`,
      j.has_commercial_offering ? 1 : 0,
      score,
      reason,
      repo.id,
    );
    result.scored++;
    say(`${repo.full_name}: gap ${score}${j.has_commercial_offering ? ' (already sold)' : ''}`);
    if (!judged || judged.license_class !== 'permissive' || score < GAP_CANDIDATE_THRESHOLD) continue;

    const idea = ideaLine(judged, j);
    const growth = judged.stars_per_day == null ? null : Math.round(judged.stars_per_day * 10) / 10;
    const evidence: CandidateEvidence[] = [
      { kind: 'repo', url: judged.url, text: `${judged.full_name} has ${judged.stars} GitHub stars and ${judged.forks} forks${growth != null ? `, gaining about ${growth} stars a day` : ''} (read ${stamp.slice(0, 10)}).` },
      { kind: 'repo', url: judged.url, text: `Licence: ${judged.license_spdx} (permissive: it may be hosted and sold, keeping its notices).` },
      ...(judged.description ? [{ kind: 'repo' as const, url: judged.url, text: `GitHub description: ${judged.description}` }] : []),
      { kind: 'repo', url: judged.url, text: `Guess (a model's reading of the README, not a checked fact): no commercial offering found. ${j.reasons.map((r) => r.trim()).join(' ')}`.slice(0, 1000) },
    ];
    const fileCandidate = opts.fileCandidate ?? (await import('../ideas')).fileCandidate;
    await fileCandidate({
      workspaceId: opts.workspaceId,
      source: 'repo',
      repoId: judged.id,
      dedupeKey: judged.full_name,
      title: `${judged.full_name.split('/')[1]}: hosted and supported`,
      idea,
      evidence,
      score,
    });
    await update('repos', judged.id, { status: 'candidate' });
    result.candidates.push({ fullName: judged.full_name, score, idea });
  }

  say(`done: ${result.stored} stored, ${result.scored} judged, ${result.candidates.length} candidates, $${result.spentUsd.toFixed(3)} of model spend`);
  return result;
}

const INDEX_KIND = 'system.repo_index';

/**
 * The handler for 'system.repo_index'. A declared function, not a const: the
 * engine reads it while its own module is still loading.
 */
export async function runRepoIndexJob(job: Job, workerId: string): Promise<void> {
  let payload: Pick<IndexOptions, 'maxRepos' | 'maxScore' | 'maxSpendUsd'> = {};
  try {
    const p = JSON.parse(job.payload_json || '{}');
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    payload = { maxRepos: n(p?.maxRepos), maxScore: n(p?.maxScore), maxSpendUsd: n(p?.maxSpendUsd) };
  } catch {}

  try {
    const r = await indexRepos(payload);
    log.info('repo index finished', { stored: r.stored, scored: r.scored, candidates: r.candidates.length, spentUsd: r.spentUsd, stopped: r.stopped });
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
