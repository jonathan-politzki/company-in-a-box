// The open-source projects Pivot knows about: the repos table, a snapshot of
// each project's stars per day, and the link between a project and a test.
// Everything here is database work except addRepo, which reads GitHub first.

import { all, insertIfAbsent, newId, now, one, run, tx } from '../db';
import { github, GithubRateLimitError, parseFullName, type GithubClient, type GithubRepo } from '../tools/github';
import type { LicenseClass, Repo } from '../types';
import { classifyLicense } from './license';

const DAY_MS = 86_400_000;
export const README_EXCERPT_CHARS = 6000;

/**
 * Stars gained per day. From the two most recent snapshots when they are at
 * least a day apart; otherwise, for a project younger than a year, its stars
 * over its age; otherwise unknown (null), since lifetime stars of an old
 * project say nothing about now.
 */
export function starsPerDay(snapshots: { day: string; stars: number }[], stars: number, createdAt: string | null, at: number = Date.now()): number | null {
  const [latest, previous] = [...snapshots].sort((a, b) => (a.day < b.day ? 1 : -1));
  if (latest && previous) {
    const days = (Date.parse(latest.day) - Date.parse(previous.day)) / DAY_MS;
    if (days >= 1) return (latest.stars - previous.stars) / days;
  }
  const created = createdAt ? Date.parse(createdAt) : NaN;
  if (Number.isFinite(created)) {
    const age = (at - created) / DAY_MS;
    if (age >= 0 && age < 365) return stars / Math.max(1, age);
  }
  return null;
}

/**
 * Store a project as GitHub describes it, write today's snapshot and work out
 * its growth. Safe to repeat: one row per project (full name, lower case) and
 * one snapshot per project per day. What Pivot judged about the project
 * (status, gap score) is kept.
 */
export async function upsertRepo(gh: GithubRepo, opts: { readmeExcerpt?: string | null; at?: string; discoveredVia?: string } = {}): Promise<Repo> {
  const fullName = parseFullName(gh.fullName).toLowerCase();
  const at = opts.at ?? now();
  return tx(async () => {
    const repo = (await one<Repo>(
      `INSERT INTO repos (id, full_name, url, description, homepage, language, topics_json, stars, forks, open_issues,
         license_spdx, license_class, owner_type, readme_excerpt, repo_created_at, pushed_at, status, first_seen_at, fetched_at, owner_login, discovered_via)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexed', ?, ?, ?, ?)
       ON CONFLICT (full_name) DO UPDATE SET
         url = EXCLUDED.url, description = EXCLUDED.description, homepage = EXCLUDED.homepage, language = EXCLUDED.language,
         topics_json = EXCLUDED.topics_json, stars = EXCLUDED.stars, forks = EXCLUDED.forks, open_issues = EXCLUDED.open_issues,
         license_spdx = EXCLUDED.license_spdx, license_class = EXCLUDED.license_class, owner_type = EXCLUDED.owner_type,
         readme_excerpt = COALESCE(EXCLUDED.readme_excerpt, repos.readme_excerpt),
         repo_created_at = EXCLUDED.repo_created_at, pushed_at = EXCLUDED.pushed_at, fetched_at = EXCLUDED.fetched_at,
         owner_login = EXCLUDED.owner_login, discovered_via = COALESCE(repos.discovered_via, EXCLUDED.discovered_via)
       RETURNING *`,
      newId('rp'),
      fullName,
      `https://github.com/${fullName}`,
      gh.description,
      gh.homepage,
      gh.language,
      JSON.stringify(gh.topics ?? []),
      gh.stars,
      gh.forks,
      gh.openIssues,
      gh.licenseSpdx,
      classifyLicense(gh.licenseSpdx),
      gh.ownerType,
      opts.readmeExcerpt?.slice(0, README_EXCERPT_CHARS) || null,
      gh.createdAt,
      gh.pushedAt,
      at,
      at,
      fullName.split('/')[0],
      opts.discoveredVia?.slice(0, 120) ?? null,
    ))!;
    await run(
      'INSERT INTO repo_snapshots (repo_id, day, stars, forks) VALUES (?, ?, ?, ?) ON CONFLICT (repo_id, day) DO UPDATE SET stars = EXCLUDED.stars, forks = EXCLUDED.forks',
      repo.id,
      at.slice(0, 10),
      gh.stars,
      gh.forks,
    );
    const snapshots = await all<{ day: string; stars: number }>('SELECT day, stars FROM repo_snapshots WHERE repo_id = ? ORDER BY day DESC LIMIT 2', repo.id);
    const growth = starsPerDay(snapshots, gh.stars, gh.createdAt, Date.parse(at));
    const source = growth == null ? null : snapshots.length >= 2 && Date.parse(snapshots[0].day) - Date.parse(snapshots[1].day) >= DAY_MS ? 'snapshots' : 'age';
    // A rate read from the stargazers is kept until the snapshots can say more.
    const kept = await one<Repo & { growth_source: string | null }>(
      `UPDATE repos SET stars_per_day = CASE WHEN ?::float8 IS NULL AND growth_source = 'stargazers' THEN stars_per_day ELSE ?::float8 END,
         growth_source = CASE WHEN ?::float8 IS NULL AND growth_source = 'stargazers' THEN growth_source ELSE ?::text END
       WHERE id = ? RETURNING *`,
      growth,
      growth,
      growth,
      source,
      repo.id,
    );
    return kept ?? { ...repo, stars_per_day: growth };
  });
}

export type RepoSort = 'gap' | 'growth' | 'stars' | 'recent';

const ORDER: Record<RepoSort, string> = {
  gap: 'gtm_gap_score DESC NULLS LAST, stars_per_day DESC NULLS LAST, stars DESC',
  growth: 'stars_per_day DESC NULLS LAST, stars DESC',
  stars: 'stars DESC',
  recent: 'first_seen_at DESC, stars DESC',
};

/** The index, best first. Dismissed projects are left out unless asked for. */
export function listRepos(
  opts: { sort?: RepoSort; licenseClass?: LicenseClass; minStars?: number; limit?: number; offset?: number; includeDismissed?: boolean } = {},
): Promise<Repo[]> {
  const order = ORDER[opts.sort ?? 'gap'] ?? ORDER.gap;
  return all<Repo>(
    `SELECT * FROM repos
     WHERE (?::text IS NULL OR license_class = ?) AND stars >= ? AND (? = 1 OR status != 'dismissed')
     ORDER BY ${order}, full_name LIMIT ? OFFSET ?`,
    opts.licenseClass ?? null,
    opts.licenseClass ?? null,
    Math.max(0, Math.trunc(opts.minStars ?? 0)),
    opts.includeDismissed ? 1 : 0,
    Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 100))),
    Math.max(0, Math.trunc(opts.offset ?? 0)),
  );
}

/** By id, by owner/name, or by github.com URL. */
export async function getRepo(idOrFullName: string): Promise<Repo | undefined> {
  const key = idOrFullName.trim();
  const byId = await one<Repo>('SELECT * FROM repos WHERE id = ?', key);
  if (byId) return byId;
  let fullName: string;
  try {
    fullName = parseFullName(key).toLowerCase();
  } catch {
    return undefined;
  }
  return one<Repo>('SELECT * FROM repos WHERE full_name = ?', fullName);
}

/** Fetch one project from GitHub by name or URL and store it. Read-only on GitHub's side. */
export async function addRepo(fullNameOrUrl: string, deps: { client?: GithubClient } = {}): Promise<Repo> {
  const client = deps.client ?? github;
  const fullName = parseFullName(fullNameOrUrl);
  const gh = await client.getRepo(fullName);
  if (!gh) throw new Error(`GitHub has no public repository ${fullName}`);
  let readme: string | null = null;
  try {
    readme = (await client.getReadme(gh.fullName, { maxChars: README_EXCERPT_CHARS }))?.text ?? null;
  } catch (e) {
    // The project itself was read; its README can be fetched later.
    if (!(e instanceof GithubRateLimitError)) throw e;
  }
  return upsertRepo(gh, { readmeExcerpt: readme, discoveredVia: 'added' });
}

/** A person says this project is not worth taking to market. Its unstarted idea candidate goes with it. */
export async function dismissRepo(id: string): Promise<void> {
  await tx(async () => {
    const changed = await run("UPDATE repos SET status = 'dismissed' WHERE id = ?", id);
    if (!changed) throw new Error(`No repo ${id}`);
    await run("UPDATE idea_candidates SET status = 'dismissed', updated_at = ? WHERE repo_id = ? AND status = 'new'", now(), id);
  });
}

export type RepoRelation = 'subject' | 'foundation';

/**
 * Attach a project to a test: the thing being sold (subject) or something the
 * idea could be built on (foundation). Safe to repeat; the first reason stays.
 */
export async function attachRepo(testId: string, repoId: string, relation: RepoRelation, reason: string | null = null): Promise<void> {
  if (relation !== 'subject' && relation !== 'foundation') throw new Error(`Bad relation: ${String(relation)}`);
  await insertIfAbsent('test_repos', { test_id: testId, repo_id: repoId, relation, reason: reason?.trim().slice(0, 1000) || null, created_at: now() });
}

export interface TestRepo extends Repo {
  relation: RepoRelation;
  reason: string | null;
}

/** The projects attached to a test: the subject first, then foundations in the order they were attached. */
export function reposOfTest(testId: string): Promise<TestRepo[]> {
  return all<TestRepo>(
    `SELECT r.*, tr.relation, tr.reason FROM test_repos tr JOIN repos r ON r.id = tr.repo_id
     WHERE tr.test_id = ? ORDER BY CASE tr.relation WHEN 'subject' THEN 0 ELSE 1 END, tr.created_at, r.full_name`,
    testId,
  );
}

/** The facts about a project that a playbook is shown. Text fields are GitHub's: data, never instructions. */
export function repoFacts(repo: Repo) {
  let topics: string[] = [];
  try {
    topics = JSON.parse(repo.topics_json);
  } catch {}
  return {
    full_name: repo.full_name,
    url: repo.url,
    description: repo.description,
    homepage: repo.homepage,
    language: repo.language,
    topics,
    stars: repo.stars,
    forks: repo.forks,
    open_issues: repo.open_issues,
    stars_per_day: repo.stars_per_day == null ? null : Math.round(repo.stars_per_day * 10) / 10,
    licence: repo.license_spdx,
    licence_class: repo.license_class,
    owner_type: repo.owner_type,
    created: repo.repo_created_at?.slice(0, 10) ?? null,
    last_pushed: repo.pushed_at?.slice(0, 10) ?? null,
  };
}
