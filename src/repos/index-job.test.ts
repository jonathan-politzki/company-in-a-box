import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { all, closeDb, one, run } from '../db';
import { claim, enqueue, type Job } from '../jobs';
import { listCandidates } from '../ideas';
import { setClientForTests } from '../llm';
import { GithubRateLimitError, type GithubClient, type GithubRepo } from '../tools/github';
import type { Repo } from '../types';
import { COMMERCIAL_SCORE_CAP, GAP_CANDIDATE_THRESHOLD, indexRepos, indexSearches, operatedHint, runRepoIndexJob, type GapJudgement } from './index-job';
import { getRepo, upsertRepo } from './store';

after(closeDb);
beforeEach(async () => {
  // Each case starts from an empty index.
  await run('DELETE FROM idea_candidates');
  await run('DELETE FROM repo_snapshots');
  await run('DELETE FROM test_repos');
  await run('DELETE FROM repos');
  await run("DELETE FROM jobs WHERE kind = 'system.repo_index'");
  delete process.env.PIVOT_REPO_INDEX;
});

const NOW = Date.parse('2026-11-29T12:00:00Z');
const pauses: number[] = [];
const sleep = async (ms: number) => void pauses.push(ms);
const gh = (fullName: string, over: Partial<GithubRepo> = {}): GithubRepo => ({
  fullName, url: `https://github.com/${fullName}`, description: 'A workflow engine', homepage: null, language: 'Go', topics: ['infra'], stars: 5000, forks: 200, openIssues: 40,
  licenseSpdx: 'Apache-2.0', ownerType: 'Organization', createdAt: '2026-08-01T00:00:00Z', pushedAt: '2026-11-28T00:00:00Z', archived: false, isFork: false, ...over,
});

function fakeGithub(lists: GithubRepo[][], over: Partial<GithubClient> = {}) {
  const calls = { searches: [] as string[], readmes: [] as string[], other: 0 };
  let i = 0;
  const client: GithubClient = {
    authenticated: false,
    rateLimit: async () => ({ core: { limit: 60, remaining: 60, resetAt: 'r' }, search: { limit: 10, remaining: 10, resetAt: 'r' } }),
    searchRepos: async (q) => (calls.searches.push(q), lists[i++] ?? []),
    getReadme: async (n) => (calls.readmes.push(n), { url: `https://github.com/${n}#readme`, text: `README of ${n}`, truncated: false }),
    getRepo: async () => (calls.other++, null),
    listIssues: async () => (calls.other++, []),
    ...over,
  };
  return { client, calls };
}

const judge = (over: Partial<GapJudgement> = {}): GapJudgement => ({
  what_it_does: 'a durable workflow engine.', has_commercial_offering: false, commercial_evidence: '', buyer: 'Guess: platform engineering leads at 50-500 person software companies.',
  gap_score: 82, reasons: ['It gains many stars a day and has no cloud.'], ...over,
});
/** A fake model: answers by project name, records what it was asked, and charges the sink. */
function fakeModel(byName: Record<string, Partial<GapJudgement> | Error>, costEach = 0.02) {
  const asked: any[] = [];
  const generateJson = (async (opts: any) => {
    asked.push(opts);
    await opts.ctx.addCost(costEach, 'fake');
    const a = byName[opts.input.project.full_name] ?? {};
    if (a instanceof Error) throw a;
    return opts.schema.parse(judge(a));
  }) as any;
  return { generateJson, asked };
}

test('the searches look for fast growth and a few topic slices, with dates that move with the day', () => {
  const s = indexSearches(NOW);
  assert.ok(s.length >= 6 && s.length <= 10, 'a small set: within GitHub\'s ten unauthenticated searches a minute');
  assert.ok(s.some((x) => /created:>2026-08-31 stars:>500/.test(x.q)));
  assert.ok(s.some((x) => /pushed:>2026-11-22/.test(x.q)));
  for (const topic of ['ai', 'agents', 'developer-tools', 'data', 'infrastructure']) assert.ok(s.some((x) => x.q.includes(`topic:${topic} `)), topic);
  assert.ok(s.every((x) => x.q.includes('archived:false')));
});

test('a run stores what the searches found, judges the fastest-growing, and files permissive projects with a wide gap as candidates', async () => {
  const { client, calls } = fakeGithub([
    [gh('Fast/Engine', { stars: 9000 }), gh('big/company-cloud', { stars: 8000 }), gh('some/awesome-list', { description: 'A curated list of awesome things' }), gh('old/archived', { archived: true })],
    [gh('fast/engine', { stars: 9000 }), gh('copyleft/server', { stars: 7000, licenseSpdx: 'AGPL-3.0' }), gh('no/licence', { stars: 99000, licenseSpdx: null }), gh('meh/tool', { stars: 600 })],
  ]);
  const { generateJson, asked } = fakeModel({
    'big/company-cloud': { has_commercial_offering: true, commercial_evidence: 'The README links to a pricing page.', gap_score: 90 },
    'copyleft/server': { gap_score: 95 },
    'meh/tool': { gap_score: 30 },
  });
  const r = await indexRepos({ github: client, generateJson, now: () => NOW, sleep });

  assert.equal(r.searches, indexSearches(NOW).length);
  assert.equal(r.stored, 5, 'lists, archived projects and duplicates are not stored');
  assert.equal(calls.other, 0);
  assert.deepEqual(new Set(asked.map((a) => a.input.project.full_name)), new Set(['fast/engine', 'big/company-cloud', 'copyleft/server', 'meh/tool']), 'a project with no licence is never judged');
  assert.equal(asked[0].playbook, 'repo-gap');
  assert.equal(asked[0].input.readme_excerpt, 'README of fast/engine');
  assert.equal(asked[0].input.project.licence_class, 'permissive');
  assert.equal(r.scored, 4);
  assert.ok(Math.abs(r.spentUsd - 0.08) < 1e-9);

  // Only the permissive project above the threshold becomes a candidate.
  assert.deepEqual(r.candidates.map((c) => c.fullName), ['fast/engine']);
  const [cand] = await listCandidates({ source: 'repo' });
  assert.equal(cand.dedupe_key, 'fast/engine');
  assert.equal(cand.score, 82);
  assert.equal(cand.idea, 'A hosted, supported version of engine (a durable workflow engine) for platform engineering leads at 50-500 person software companies');
  const evidence = JSON.parse(cand.evidence_json);
  assert.ok(evidence.every((e: any) => e.kind === 'repo' && e.url === 'https://github.com/fast/engine'));
  assert.match(evidence[0].text, /9000 GitHub stars/);
  assert.match(evidence[1].text, /Apache-2\.0/);
  assert.ok(evidence.some((e: any) => /^Guess \(a model's reading/.test(e.text)), 'the model\'s judgement is labelled as a guess');

  const fast = (await getRepo('fast/engine'))!;
  assert.equal(fast.status, 'candidate');
  assert.equal(cand.repo_id, fast.id);
  assert.equal(fast.has_commercial_offering, 0);
  assert.match(fast.gtm_gap_reason!, /no cloud.*Who would pay: Guess: platform/);
  const sold = (await getRepo('big/company-cloud'))!;
  assert.equal(sold.has_commercial_offering, 1);
  assert.equal(sold.gtm_gap_score, COMMERCIAL_SCORE_CAP, 'a project that is already sold cannot score a wide gap');
  assert.equal(sold.status, 'scored');
  assert.equal((await getRepo('copyleft/server'))!.gtm_gap_score, 95);
  assert.equal((await getRepo('copyleft/server'))!.status, 'scored', 'a restricted licence is judged but never filed');
  assert.equal((await getRepo('no/licence'))!.gtm_gap_score, null);
  assert.ok(GAP_CANDIDATE_THRESHOLD > COMMERCIAL_SCORE_CAP);

  // A second run judges nothing twice and files nothing twice.
  const again = fakeModel({});
  const r2 = await indexRepos({ github: fakeGithub([[gh('fast/engine', { stars: 9100 })]]).client, generateJson: again.generateJson, now: () => NOW + 86_400_000, sleep });
  assert.equal(again.asked.length, 0);
  assert.equal(r2.candidates.length, 0);
  assert.equal((await listCandidates({ source: 'repo' })).length, 1);
  assert.equal((await getRepo('fast/engine'))!.stars_per_day, 100, 'the second day gives growth from two snapshots');
});

test('the run is bounded: projects stored, projects judged, and model spend', async () => {
  const many = Array.from({ length: 30 }, (_, i) => gh(`org${i}/p${i}`, { stars: 10000 - i }));
  const { client } = fakeGithub([many.slice(0, 15), many.slice(15)]);
  const { generateJson, asked } = fakeModel({}, 0.3);
  const r = await indexRepos({ github: client, generateJson, now: () => NOW, sleep, maxRepos: 12, maxScore: 8, maxSpendUsd: 1 });
  assert.equal(r.stored, 12);
  assert.equal((await all('SELECT id FROM repos')).length, 12);
  assert.ok((await getRepo('org15/p15')), 'each search contributes in turn');
  assert.equal(asked.length, 3, 'stops before the call that would pass the cap');
  assert.ok(r.spentUsd <= 1);
  assert.ok(r.stopped.some((s) => /model budget for this run \(\$1\.00\)/.test(s)));

  const none = fakeModel({});
  const r0 = await indexRepos({ github: fakeGithub([]).client, generateJson: none.generateJson, now: () => NOW, sleep, maxRepos: 0, maxScore: 0 });
  assert.equal(r0.searches + r0.scored + none.asked.length, 0);
});

test('a refused search ends the searching cleanly: no more searches, what was found is kept and still judged, and the reason is reported', async () => {
  let n = 0;
  pauses.length = 0;
  const { client, calls } = fakeGithub([], {
    searchRepos: async () => {
      if (++n <= 2) return [gh(`found/number${n}`)];
      throw new GithubRateLimitError('2026-11-29T13:00:00.000Z', false);
    },
  });
  const { generateJson, asked } = fakeModel({});
  const r = await indexRepos({ github: client, generateJson, now: () => NOW, sleep });
  assert.equal(n, 3, 'the searches after the refused one were never made');
  assert.deepEqual(pauses, [3000, 3000], 'searches are spaced out, more so without a token');
  assert.equal(r.stored, 2);
  assert.equal(calls.readmes.length, 2, 'READMEs are a separate limit');
  assert.equal(asked.length, 2);
  assert.ok(r.stopped.some((s) => /Searching stopped: GitHub's rate limit is reached; it resets at 2026-11-29T13:00/.test(s)));
});

test('a refused README read ends the reading: one refusal, no further asks, and those projects wait', async () => {
  let reads = 0;
  const { client } = fakeGithub([[gh('a/one'), gh('b/two'), gh('c/three')]], {
    getReadme: async () => { reads++; throw new GithubRateLimitError(null, false); },
  });
  const { generateJson, asked } = fakeModel({});
  const r = await indexRepos({ github: client, generateJson, now: () => NOW, sleep });
  assert.equal(reads, 1);
  assert.equal(asked.length, 0, 'a project with no README waits for the next run');
  assert.equal(r.stored, 3);
  assert.ok(r.stopped.some((s) => /Reading READMEs stopped/.test(s)));
});

test('searches are limited to what GitHub says is left, and README reads to the hourly allowance', async () => {
  const { client, calls } = fakeGithub([[gh('a/a'), gh('b/b'), gh('c/c')]], {
    rateLimit: async () => ({ core: { limit: 60, remaining: 3, resetAt: 'r' }, search: { limit: 10, remaining: 1, resetAt: '2026-11-29T12:01:00.000Z' } }),
  });
  const { generateJson, asked } = fakeModel({ 'a/a': { gap_score: 10 }, 'b/b': { gap_score: 10 }, 'c/c': { gap_score: 10 } });
  const r = await indexRepos({ github: client, generateJson, now: () => NOW, sleep });
  assert.equal(calls.searches.length, 1);
  assert.equal(calls.readmes.length, 2, 'one call of the allowance is kept in reserve');
  assert.equal(asked.length, 2);
  assert.ok(r.stopped.some((s) => /allowed 1 of \d+ searches/.test(s)));
  assert.ok(r.stopped.some((s) => /hourly limit is nearly used/.test(s)));
});

test('the few judgements of a run go first to projects that read like something an organisation runs', async () => {
  const hint = (description: string, topics: string[] = []) => operatedHint({ description, topics_json: JSON.stringify(topics) });
  assert.equal(hint('A distributed workflow engine'), 2);
  assert.equal(hint('Does things', ['self-hosted']), 2);
  assert.equal(hint('A photo editor for your desktop'), 0);
  assert.equal(hint('A collection of agent skills', ['agents']), 0, 'a personal tool is last even when it names something operated');
  assert.equal(hint('Something new'), 1);
  assert.equal(operatedHint({ description: null, topics_json: 'not json' }), 1);

  const { client } = fakeGithub([[
    gh('viral/desktop-app', { stars: 90000, description: 'A desktop app everyone starred', topics: [] }),
    gh('unclear/thing', { stars: 50000, description: 'Something new', topics: [] }),
    gh('slow/database', { stars: 2000, description: 'A self-hosted vector database', topics: [] }),
    gh('fast/gateway', { stars: 8000, description: 'An API gateway', topics: [] }),
  ]]);
  const { generateJson, asked } = fakeModel({});
  await indexRepos({ github: client, generateJson, now: () => NOW, sleep, maxScore: 3 });
  assert.deepEqual(asked.map((a) => a.input.project.full_name), ['fast/gateway', 'slow/database', 'unclear/thing']);
  // The rest are judged on a later run, not dropped.
  const later = fakeModel({});
  await indexRepos({ github: fakeGithub([]).client, generateJson: later.generateJson, now: () => NOW, sleep, maxRepos: 0 });
  assert.deepEqual(later.asked.map((a) => a.input.project.full_name), ['viral/desktop-app']);
});

test('one project the model cannot judge does not end the run, and stays unjudged', async () => {
  const { client } = fakeGithub([[gh('bad/one', { stars: 9000 }), gh('good/two', { stars: 8000 })]]);
  const { generateJson } = fakeModel({ 'bad/one': new Error('the model returned invalid output twice') });
  const r = await indexRepos({ github: client, generateJson, now: () => NOW, sleep });
  assert.equal(r.scored, 1);
  assert.equal((await getRepo('bad/one'))!.gtm_gap_score, null);
  assert.equal((await getRepo('good/two'))!.status, 'candidate');
});

test('a dismissed project is not judged again', async () => {
  const r = await upsertRepo(gh('dis/missed'));
  await run("UPDATE repos SET status = 'dismissed' WHERE id = ?", r.id);
  const { generateJson, asked } = fakeModel({});
  await indexRepos({ github: fakeGithub([]).client, generateJson, now: () => NOW, sleep, maxRepos: 0 });
  assert.equal(asked.length, 0);
});

test('the model spend of a run is recorded in llm_calls with no test id', async () => {
  await upsertRepo(gh('real/call'), { readmeExcerpt: '# Real' });
  let params: any;
  setClientForTests({
    beta: { messages: { create: async (p: any) => {
      params = p;
      return { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(judge({ gap_score: 55 })) }], usage: { input_tokens: 2000, output_tokens: 300 } } as any;
    } } },
  });
  try {
    const r = await indexRepos({ github: fakeGithub([]).client, now: () => NOW, sleep, maxRepos: 0 });
    assert.equal(r.scored, 1);
    assert.ok(r.spentUsd > 0);
    assert.match(params.system[0].text, /^# Go-to-market gap/);
    assert.match(params.messages[0].content, /"full_name": "real\/call"/);
    const call = (await one<any>("SELECT * FROM llm_calls WHERE playbook = 'repo-gap' ORDER BY created_at DESC LIMIT 1"))!;
    assert.equal(call.test_id, null);
    assert.equal(call.run_id, null);
    assert.ok(Math.abs(call.cost_usd - r.spentUsd) < 1e-9);
    assert.equal((await getRepo('real/call'))!.gtm_gap_score, 55);
  } finally {
    setClientForTests(null);
  }
});

// --- The job

async function claimIndexJob(maxAttempts = 3): Promise<Job> {
  await enqueue({ kind: 'system.repo_index', payload: { maxRepos: 0, maxScore: 0 }, priority: 1_000_000, maxAttempts });
  const job = (await claim('w1'))!;
  assert.equal(job.kind, 'system.repo_index');
  return job;
}
const indexJobs = () => all<Job>("SELECT * FROM jobs WHERE kind = 'system.repo_index' ORDER BY created_at, run_at");

test('the job completes and does not queue itself again unless PIVOT_REPO_INDEX is on', async () => {
  await runRepoIndexJob(await claimIndexJob(), 'w1');
  const jobs = await indexJobs();
  assert.deepEqual(jobs.map((j) => j.status), ['done']);
});

test('with PIVOT_REPO_INDEX=on the job queues itself for a day later', async () => {
  process.env.PIVOT_REPO_INDEX = 'on';
  const before = Date.now();
  await runRepoIndexJob(await claimIndexJob(), 'w1');
  const jobs = await indexJobs();
  assert.deepEqual(jobs.map((j) => j.status).sort(), ['done', 'queued']);
  const next = jobs.find((j) => j.status === 'queued')!;
  const wait = Date.parse(next.run_at) - before;
  assert.ok(wait > 23.9 * 3600_000 && wait < 24.1 * 3600_000);
});

test('a worker that lost its lease completes nothing and queues nothing', async () => {
  process.env.PIVOT_REPO_INDEX = 'on';
  const job = await claimIndexJob();
  await assert.rejects(runRepoIndexJob(job, 'another-worker'), /Lost the lease/);
  assert.deepEqual((await indexJobs()).map((j) => j.status), ['running']);
});
