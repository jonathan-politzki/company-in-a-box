import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getTest, insert, newId, now } from '../db';
import type { AgentTool } from '../llm';
import { normalizeUrl, type ReadLog } from '../tools/exa';
import { GithubRateLimitError, type GithubClient, type GithubRepo } from '../tools/github';
import type { Hypothesis, ResearchNote, StageContext, Test } from '../types';
import { getRepo, reposOfTest, upsertRepo } from './store';
import { makeStudyRepo } from './study';

after(closeDb);

let seq = 0;
const gh = (fullName: string, over: Partial<GithubRepo> = {}): GithubRepo => ({
  fullName, url: `https://github.com/${fullName}`, description: 'A vector database', homepage: null, language: 'Rust', topics: ['database'], stars: 12000, forks: 700, openIssues: 90,
  licenseSpdx: 'Apache-2.0', ownerType: 'Organization', createdAt: '2025-03-01T00:00:00Z', pushedAt: '2026-11-28T00:00:00Z', archived: false, isFork: false, ...over,
});

async function setup(over: Partial<GithubRepo> = {}, opts: { attach?: boolean } = {}) {
  const name = `Acme${++seq}/VectorBase`;
  const stored = await upsertRepo(gh(name, over));
  const t = now();
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), kind: 'repo', repo_id: opts.attach === false ? null : stored.id, idea: 'A hosted version of VectorBase', status: 'active', stage: 'research', budget_usd: 5, created_at: t, updated_at: t });
  const lines: string[] = [];
  const ctx: StageContext & { lines: string[] } = { test: (await getTest(id)) as Test, hypothesis: null, runId: 'r_1', lines, log: (l) => void lines.push(l), addCost: async () => {}, remainingBudgetUsd: async () => 5 };
  return { ctx, name, stored };
}

function fakes(name: string, over: Partial<GithubClient> = {}, fresh: Partial<GithubRepo> = {}) {
  const calls: string[] = [];
  const seen: any[] = [];
  const log: ReadLog = new Map();
  const web: AgentTool = { name: 'web_search', description: '', inputSchema: {}, run: async () => '' };
  const github: GithubClient = {
    authenticated: false,
    rateLimit: async () => ({ core: { limit: 60, remaining: 60, resetAt: '' }, search: { limit: 10, remaining: 10, resetAt: '' } }),
    searchRepos: async () => assert.fail('a study does not search'),
    getRepo: async (n) => (calls.push(`repo ${n}`), gh(name, { stars: 12500, ...fresh })),
    getReadme: async (n) => (calls.push(`readme ${n}`), { url: `https://github.com/${name}/blob/main/README.md`, text: '# VectorBase\nNeeds a GPU.', truncated: false }),
    listIssues: async (n) => (calls.push(`issues ${n}`), [
      { number: 41, title: 'Index corrupts after upgrade', url: `https://github.com/${name}/issues/41`, state: 'open', comments: 31, labels: ['bug'], createdAt: '2026-11-01T00:00:00Z', excerpt: 'After upgrading, the index will not load.' },
    ]),
    ...over,
  };
  const notes = [
    { kind: 'pain' as const, claim: 'A user reported the index corrupts after an upgrade; 31 comments, no fix.', source_url: `https://github.com/${name}/issues/41`, source_title: null },
    { kind: 'technology' as const, claim: 'The README says it needs a GPU.', source_url: `https://github.com/${name}/blob/main/README.md`, source_title: null },
    { kind: 'competitor' as const, claim: 'HostedVec sells a managed alternative.', source_url: 'https://hostedvec.example.com/pricing', source_title: null },
    { kind: 'buyer' as const, claim: 'A blog post never read.', source_url: 'https://blog.example.com/unread', source_title: null },
    { kind: 'buyer' as const, claim: 'Guess: platform leads would pay.', source_url: null, source_title: null },
  ];
  const deps = {
    github,
    tools: () => ({ tools: [web], log }),
    runAgent: (async (opts: any) => {
      seen.push(opts);
      log.set(normalizeUrl('https://hostedvec.example.com/pricing'), { url: 'https://hostedvec.example.com/pricing', title: 'Pricing', via: 'read' });
      return { summary: 'Platform teams run it; upgrades hurt.', notes };
    }) as any,
  };
  return { deps, calls, seen, log };
}

const notesOf = (testId: string) => all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id', testId);

test('a permissive project is refreshed, read, studied with the web tools, noted with sources, attached as the subject, and handed to hypothesize', async () => {
  const { ctx, name, stored } = await setup();
  const { deps, calls, seen } = fakes(name);
  const result = await makeStudyRepo(deps)(ctx);

  assert.deepEqual(calls, [`repo ${stored.full_name}`, `readme ${name}`, `issues ${name}`], 'only reads, and each once');
  assert.equal(result.next, 'hypothesize');
  assert.equal(result.pause, undefined);
  assert.match(result.summary, /12500 stars, Apache-2\.0, permissive\): 5 notes, 3 sourced/);

  const given = seen[0];
  assert.equal(given.playbook, 'research-repo');
  assert.equal(given.input.project.full_name, stored.full_name);
  assert.equal(given.input.project.stars, 12500, 'the facts are the refreshed ones');
  assert.equal(given.input.project.licence_class, 'permissive');
  assert.match(given.input.readme.text, /Needs a GPU/);
  assert.equal(given.input.recent_issues[0].comments, 31);
  assert.equal(given.input.github_read_in_this_run, true);
  assert.equal(given.input.web_tools_available, true);
  assert.deepEqual(given.tools.map((t: AgentTool) => t.name), ['web_search']);
  assert.ok(given.minBudgetUsd > 0);

  const notes = await notesOf(ctx.test.id);
  assert.deepEqual(notes.map((n) => n.confidence), ['sourced', 'sourced', 'sourced', 'guess', 'guess'], 'GitHub issues and the README count as read; an unread page does not');
  assert.match(notes[0].source_title!, /issue #41: Index corrupts after upgrade/);

  const attached = await reposOfTest(ctx.test.id);
  assert.deepEqual(attached.map((r) => [r.id, r.relation]), [[stored.id, 'subject']]);
  assert.equal((await getRepo(stored.id))!.stars, 12500);
  assert.match((await getRepo(stored.id))!.readme_excerpt!, /VectorBase/);
});

test('a project with no licence does not proceed: paused with the reason, before any model or web spend', async () => {
  const { ctx, name } = await setup();
  // GitHub now says the licence is gone, whatever the index held.
  const { deps, calls } = fakes(name, {}, { licenseSpdx: null });
  const stage = makeStudyRepo({ ...deps, runAgent: (async () => assert.fail('the model must not be called')) as any });
  const result = await stage(ctx);
  assert.equal(result.next, 'research', 'the test stays where it is');
  assert.match(result.pause!, /has no licence, so nobody but its owner has the right to use, host or sell it/);
  assert.ok(!calls.some((c) => c.startsWith('issues')));
  assert.equal((await notesOf(ctx.test.id)).length, 0);

  // Resuming checks again: once the project has a licence the study runs.
  const later = fakes(name);
  assert.equal((await makeStudyRepo(later.deps)(ctx)).next, 'hypothesize');
});

test('a restricted licence is studied, then held for a person; a repeated run holds again; after a pivot it is not held', async () => {
  const { ctx, name } = await setup({ licenseSpdx: 'AGPL-3.0' });
  const first = fakes(name, {}, { licenseSpdx: 'AGPL-3.0' });
  const result = await makeStudyRepo(first.deps)(ctx);
  assert.equal(result.next, 'hypothesize', 'resuming continues from the hypothesis');
  assert.match(result.pause!, /is under AGPL-3\.0/);
  assert.match(result.pause!, /confirm it allows the offering you intend/);
  assert.match(result.pause!, /then resume/);
  assert.equal((await notesOf(ctx.test.id)).length, 5, 'the study itself was done');

  // The same step again (a retry after a crash before the pause was committed): no second study, same hold.
  const again = fakes(name, {}, { licenseSpdx: 'AGPL-3.0' });
  const repeated = await makeStudyRepo(again.deps)(ctx);
  assert.equal(again.seen.length, 0);
  assert.match(repeated.pause!, /AGPL-3\.0/);
  assert.equal(repeated.next, 'hypothesize');

  // After a pivot the person has already confirmed; the new pass studies the new customer and goes on to the page.
  const h = { id: newId('h'), test_id: ctx.test.id, parent_id: null, version: 2, status: 'active' as const, pain: 'Upgrades', offer: 'Support', success_criteria: '3 of 40', kill_criteria: '0 of 40', rationale: 'r', created_at: now() };
  const icp = { summary: 'Platform leads', titles: ['Head of Platform'], seniorities: [], industries: [], companySizes: [], locations: ['United States'], keywords: [] };
  await insert('hypotheses', { ...h, icp_json: JSON.stringify(icp), angles_json: '[]' });
  ctx.hypothesis = { ...h, icp, angles: [] } as Hypothesis;
  const pivot = fakes(name, {}, { licenseSpdx: 'AGPL-3.0' });
  pivot.deps.runAgent = (async (opts: any) => (pivot.seen.push(opts), { summary: 's', notes: [{ kind: 'buyer', claim: 'Guess: a new note.', source_url: null, source_title: null }] })) as any;
  const after = await makeStudyRepo(pivot.deps)(ctx);
  assert.equal(after.next, 'page');
  assert.equal(after.pause, undefined);
  assert.equal(pivot.seen[0].input.active_hypothesis.pain, 'Upgrades');
});

test('when GitHub\'s rate limit is reached the study goes on from the index and says so', async () => {
  const { ctx, name, stored } = await setup();
  let asked = 0;
  const { deps, seen } = fakes(name, { getRepo: async () => { asked++; throw new GithubRateLimitError('2026-11-29T13:00:00.000Z', false); } });
  const result = await makeStudyRepo(deps)(ctx);
  assert.equal(asked, 1, 'no second try');
  assert.equal(result.next, 'hypothesize');
  assert.match(result.summary, /GitHub could not be read in this run/);
  assert.equal(seen[0].input.github_read_in_this_run, false);
  assert.equal(seen[0].input.project.stars, stored.stars);
  assert.deepEqual(seen[0].input.recent_issues, []);
  assert.ok(ctx.lines.some((l) => /rate limit is reached/.test(l)));
  const notes = await notesOf(ctx.test.id);
  assert.equal(notes[0].confidence, 'guess', 'an issue that was not read in this run is not a source');
});

test('a repo test with no project, or whose project is gone from GitHub, is paused', async () => {
  const none = await setup({}, { attach: false });
  const r1 = await makeStudyRepo(fakes(none.name).deps)(none.ctx);
  assert.match(r1.pause!, /no project attached/);

  const gone = await setup();
  const r2 = await makeStudyRepo(fakes(gone.name, { getRepo: async () => null }).deps)(gone.ctx);
  assert.equal(r2.next, 'research');
  assert.match(r2.pause!, /no public repository/);
});

test('any other GitHub failure is thrown, so the job is retried', async () => {
  const { ctx, name } = await setup();
  const { deps } = fakes(name, { getRepo: async () => { throw new Error('github GET /repos: 502'); } });
  await assert.rejects(makeStudyRepo(deps)(ctx), /502/);
});
