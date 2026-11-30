import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, insert, newId, now, one } from '../db';
import { GithubRateLimitError, type GithubClient, type GithubRepo } from '../tools/github';
import type { IdeaCandidate, Repo } from '../types';
import { addRepo, attachRepo, dismissRepo, getRepo, listRepos, reposOfTest, starsPerDay, upsertRepo } from './store';

after(closeDb);

let seq = 0;
const gh = (over: Partial<GithubRepo> = {}): GithubRepo => {
  const fullName = over.fullName ?? `Owner${++seq}/Project`;
  return {
    fullName, url: `https://github.com/${fullName}`, description: 'A thing', homepage: null, language: 'Rust', topics: ['infra'], stars: 1000, forks: 50, openIssues: 5,
    licenseSpdx: 'MIT', ownerType: 'Organization', createdAt: '2020-01-01T00:00:00Z', pushedAt: '2026-11-01T00:00:00Z', archived: false, isFork: false, ...over,
  };
};
const client = (over: Partial<GithubClient>): GithubClient => ({
  authenticated: false,
  searchRepos: async () => [], getRepo: async () => null, getReadme: async () => null, listIssues: async () => [],
  rateLimit: async () => ({ core: { limit: 60, remaining: 60, resetAt: '' }, search: { limit: 10, remaining: 10, resetAt: '' } }),
  ...over,
});

test('a repo is stored once under its lower-case name, with its licence class and a snapshot for the day', async () => {
  const first = await upsertRepo(gh({ fullName: 'Acme/Widget', licenseSpdx: 'AGPL-3.0' }), { readmeExcerpt: '# Widget', at: '2026-11-01T10:00:00.000Z' });
  assert.equal(first.full_name, 'acme/widget');
  assert.equal(first.url, 'https://github.com/acme/widget');
  assert.equal(first.license_class, 'restricted');
  assert.equal(first.status, 'indexed');
  assert.equal(first.readme_excerpt, '# Widget');

  // Pivot's own judgement survives a refresh; GitHub's facts are replaced; a missing README does not erase the stored one.
  await insert('idea_candidates', { id: newId('c'), source: 'repo', repo_id: first.id, dedupe_key: 'acme/widget', title: 't', idea: 'i', created_at: now(), updated_at: now() });
  await one("UPDATE repos SET status = 'scored', gtm_gap_score = 80 WHERE id = ? RETURNING id", first.id);
  const again = await upsertRepo(gh({ fullName: 'acme/WIDGET', licenseSpdx: 'MIT', stars: 1010 }), { at: '2026-11-01T18:00:00.000Z' });
  assert.equal(again.id, first.id);
  assert.equal(again.license_class, 'permissive');
  assert.equal(again.status, 'scored');
  assert.equal(again.gtm_gap_score, 80);
  assert.equal(again.readme_excerpt, '# Widget');
  assert.equal(again.first_seen_at, '2026-11-01T10:00:00.000Z');
  assert.deepEqual(await all('SELECT day, stars FROM repo_snapshots WHERE repo_id = ?', first.id), [{ day: '2026-11-01', stars: 1010 }]);
  assert.equal((await all("SELECT id FROM repos WHERE full_name = 'acme/widget'")).length, 1);
});

test('growth comes from the two most recent snapshots at least a day apart', async () => {
  const g = gh({ stars: 1000 });
  assert.equal((await upsertRepo(g, { at: '2026-11-01T00:00:00.000Z' })).stars_per_day, null, 'an old project with one snapshot has no known growth');
  assert.equal((await upsertRepo({ ...g, stars: 1100 }, { at: '2026-11-03T00:00:00.000Z' })).stars_per_day, 50);
  // A second look on the same day replaces the day's snapshot, not the comparison.
  assert.equal((await upsertRepo({ ...g, stars: 1200 }, { at: '2026-11-03T20:00:00.000Z' })).stars_per_day, 100);
  assert.equal((await upsertRepo({ ...g, stars: 1230 }, { at: '2026-11-04T00:00:00.000Z' })).stars_per_day, 30);
});

test('with one snapshot, a project younger than a year is measured by stars over age', async () => {
  const young = await upsertRepo(gh({ stars: 3000, createdAt: '2026-10-02T00:00:00Z' }), { at: '2026-11-01T00:00:00.000Z' });
  assert.equal(young.stars_per_day, 100);
  assert.equal(starsPerDay([], 500, '2026-11-01T00:00:00Z', Date.parse('2026-11-01T06:00:00Z')), 500, 'a project hours old is not divided by a fraction of a day');
  assert.equal(starsPerDay([], 500, '2025-01-01T00:00:00Z', Date.parse('2026-11-01T00:00:00Z')), null);
  assert.equal(starsPerDay([], 500, null), null);
  assert.equal(starsPerDay([{ day: '2026-11-01', stars: 10 }, { day: '2026-11-05', stars: 50 }], 50, null), 10, 'order of the snapshots does not matter');
});

test('listRepos sorts and filters, and leaves out dismissed projects', async () => {
  const tag = `list${++seq}`;
  const mk = async (name: string, over: Partial<GithubRepo>, patch: Record<string, unknown> = {}) => {
    const r = await upsertRepo(gh({ fullName: `${tag}/${name}`, ...over }));
    const keys = Object.keys(patch);
    if (keys.length) await one(`UPDATE repos SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? RETURNING id`, ...(Object.values(patch) as any[]), r.id);
    return r;
  };
  await mk('a', { stars: 900000 }, { gtm_gap_score: 10, stars_per_day: 5 });
  await mk('b', { stars: 800000, licenseSpdx: 'GPL-3.0' }, { gtm_gap_score: 90, stars_per_day: 1 });
  await mk('c', { stars: 700000 }, { stars_per_day: 900000 });
  const d = await mk('d', { stars: 950000 }, { gtm_gap_score: 99 });
  await dismissRepo(d.id);

  const mine = (rs: Repo[]) => rs.filter((r) => r.full_name.startsWith(`${tag}/`)).map((r) => r.full_name.split('/')[1]);
  assert.deepEqual(mine(await listRepos({ sort: 'gap', minStars: 600000 })), ['b', 'a', 'c'], 'unscored projects come last');
  assert.deepEqual(mine(await listRepos({ minStars: 600000 })), ['b', 'a', 'c'], 'gap is the default order');
  assert.deepEqual(mine(await listRepos({ sort: 'growth', minStars: 600000 })), ['c', 'a', 'b']);
  assert.deepEqual(mine(await listRepos({ sort: 'stars', minStars: 600000 })), ['a', 'b', 'c']);
  assert.deepEqual(mine(await listRepos({ sort: 'stars', minStars: 850000 })), ['a']);
  assert.deepEqual(mine(await listRepos({ sort: 'stars', licenseClass: 'restricted', minStars: 600000 })), ['b']);
  assert.deepEqual(mine(await listRepos({ sort: 'stars', minStars: 600000, limit: 1, offset: 1 })), ['b']);
  assert.deepEqual(mine(await listRepos({ sort: 'stars', minStars: 600000, includeDismissed: true })), ['d', 'a', 'b', 'c']);
  assert.deepEqual(mine(await listRepos({ sort: 'nonsense' as any, minStars: 600000 })), ['b', 'a', 'c'], 'an unknown sort never reaches the SQL');
});

test('getRepo finds a project by id, name in any case, or URL', async () => {
  const r = await upsertRepo(gh({ fullName: 'Find/Me' }));
  assert.equal((await getRepo(r.id))?.id, r.id);
  assert.equal((await getRepo('FIND/me'))?.id, r.id);
  assert.equal((await getRepo('https://github.com/find/me'))?.id, r.id);
  assert.equal(await getRepo('not a repo'), undefined);
  assert.equal(await getRepo('no/such'), undefined);
});

test('addRepo fetches one project and its README and stores it; an unknown project is an error', async () => {
  const asked: string[] = [];
  const c = client({
    getRepo: async (n) => (asked.push(n), n === 'Add/This' ? gh({ fullName: 'Add/This', licenseSpdx: null }) : null),
    getReadme: async () => ({ url: 'u', text: 'README text', truncated: false }),
  });
  const r = await addRepo('https://github.com/Add/This', { client: c });
  assert.deepEqual(asked, ['Add/This']);
  assert.equal(r.full_name, 'add/this');
  assert.equal(r.license_class, 'none');
  assert.equal(r.readme_excerpt, 'README text');
  await assert.rejects(addRepo('gone/project', { client: c }), /no public repository gone\/project/);
  await assert.rejects(addRepo('what is this', { client: c }), /Not a GitHub repository/);

  // The rate limit reached on the README still stores the project.
  const limited = client({ getRepo: async () => gh({ fullName: 'Add/Limited' }), getReadme: async () => { throw new GithubRateLimitError(null, false); } });
  assert.equal((await addRepo('add/limited', { client: limited })).readme_excerpt, null);
});

test('dismissing a project dismisses its unstarted candidate, and an unknown id is an error', async () => {
  const r = await upsertRepo(gh());
  await insert('idea_candidates', { id: newId('c'), source: 'repo', repo_id: r.id, dedupe_key: r.full_name, title: 't', idea: 'i', created_at: now(), updated_at: now() });
  await dismissRepo(r.id);
  assert.equal((await getRepo(r.id))!.status, 'dismissed');
  assert.equal((await one<IdeaCandidate>('SELECT * FROM idea_candidates WHERE repo_id = ?', r.id))!.status, 'dismissed');
  await assert.rejects(dismissRepo('rp_nope'), /No repo rp_nope/);
  // A refresh from GitHub does not bring a dismissed project back.
  assert.equal((await upsertRepo(gh({ fullName: r.full_name }))).status, 'dismissed');
});

test('attachRepo links a project to a test once per relation; the subject is listed first', async () => {
  const t = now();
  const testId = newId('t');
  await insert('tests', { id: testId, slug: newId('s'), idea: 'x', status: 'active', stage: 'research', budget_usd: 5, created_at: t, updated_at: t });
  const a = await upsertRepo(gh());
  const b = await upsertRepo(gh());
  await attachRepo(testId, a.id, 'foundation', 'First reason');
  await attachRepo(testId, a.id, 'foundation', 'A later reason');
  await attachRepo(testId, b.id, 'subject', null);
  await assert.rejects(attachRepo(testId, b.id, 'owner' as any, null), /Bad relation/);
  const rows = await reposOfTest(testId);
  assert.deepEqual(rows.map((r) => [r.id, r.relation, r.reason]), [[b.id, 'subject', null], [a.id, 'foundation', 'First reason']]);
});
