import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { all, closeDb, count, one, run } from '../db';
import { claim, enqueue, type Job } from '../jobs';
import { listCandidates } from '../ideas';
import { setClientForTests } from '../llm';
import { EMBEDDING_DIMS, normalize, type Embedder } from '../tools/embeddings';
import { GithubRateLimitError, type GithubIndexClient, type GithubOwner, type GithubRepo } from '../tools/github';
import type { CandidateEvidence } from '../types';
import type { CardDraft } from '../capabilities/card';
import { searchCapabilities } from '../capabilities/search';
import { discoverySearches, orgSiblingSearches } from './discover';
import { COMMERCIAL_SCORE_CAP, finalGapScore, GAP_CANDIDATE_THRESHOLD, indexRepos, operatedHint, runRepoIndexJob, type GapJudgement, type IndexedRepo } from './index-job';
import { getRepo, upsertRepo } from './store';

after(closeDb);
beforeEach(async () => {
  // Each case starts from an empty index.
  await run('DELETE FROM idea_candidates');
  await run('DELETE FROM capability_embeddings');
  await run('DELETE FROM capability_cards');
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
  fullName, url: `https://github.com/${fullName}`, description: 'A workflow engine for teams', homepage: null, language: 'Go', topics: ['workflow'], stars: 5000, forks: 200, openIssues: 40,
  licenseSpdx: 'Apache-2.0', ownerType: 'Organization', createdAt: '2026-08-01T00:00:00Z', pushedAt: '2026-11-28T00:00:00Z', archived: false, isFork: false, ...over,
});
const README = (name: string) => `# ${name}\n\nA product.\n\n## Getting started\n\n\`\`\`sh\ndocker compose up\n\`\`\`\n`.padEnd(600, '.');

interface FakeOpts {
  authenticated?: boolean;
  core?: number;
  search?: number;
  readmes?: Record<string, string | null>;
  contributors?: Record<string, number | null>;
  owners?: Record<string, GithubOwner>;
}
function fakeGithub(lists: GithubRepo[][], o: FakeOpts = {}, over: Partial<GithubIndexClient> = {}) {
  const calls = { searches: [] as string[], rawReadmes: [] as string[], apiReadmes: [] as string[], contributors: [] as string[], stars: [] as string[], owners: [] as string[] };
  let i = 0;
  const readme = (n: string) => {
    const t = o.readmes && n.toLowerCase() in o.readmes ? o.readmes[n.toLowerCase()] : README(n);
    return t == null ? null : { url: `https://github.com/${n}#readme`, text: t, truncated: false };
  };
  const client: GithubIndexClient = {
    authenticated: o.authenticated ?? false,
    rateLimit: async () => ({ core: { limit: 60, remaining: o.core ?? 60, resetAt: 'r' }, search: { limit: 10, remaining: o.search ?? 10, resetAt: new Date(NOW + 30_000).toISOString() } }),
    searchRepos: async (q) => (calls.searches.push(q), lists[i++] ?? []),
    getReadme: async (n) => (calls.apiReadmes.push(n), readme(n)),
    getReadmeRaw: async (n) => (calls.rawReadmes.push(n), readme(n)),
    countContributors: async (n) => (calls.contributors.push(n), o.contributors && n in o.contributors ? o.contributors[n] : 5),
    recentStarRate: async (n) => (calls.stars.push(n), { perDay: 12, sample: 200, since: '2026-11-10T00:00:00Z' }),
    getOwner: async (l) => (calls.owners.push(l), o.owners?.[l] ?? null),
    getRepo: async () => null,
    listIssues: async () => [],
    ...over,
  };
  return { client, calls };
}

const card = (over: Partial<CardDraft> = {}): CardDraft => ({
  summary: 'Runs durable workflows for engineering teams.', capabilities: [{ verb: 'run', object: 'durable workflows' }], inputs: ['workflow definitions'], outputs: ['run history'], users: ['platform engineers at software companies'],
  replaces: ['Guess: hosted workflow services'], deploy_kinds: ['self_host'], maturity: 'established', maturity_evidence: 'Versioned releases.', is_product: true, maintainer_company: '',
  commercial_offering: { by_maintainers: false, evidence: '' }, third_party_offerings: [],
  sell_angle: { buyer: 'platform leads at 50-500 person software companies', offer: 'a managed, single-tenant deployment with support', why_pay: 'Operating it reliably is work they would rather hand off', why_not_sold: 'Guess: the maintainers are a lab whose business is elsewhere.' },
  ...over,
});
const judge = (over: Partial<GapJudgement> = {}): GapJudgement => ({
  what_it_does: 'a durable workflow engine', has_commercial_offering: false, commercial_evidence: '', buyer: 'Guess: platform engineering leads.', gap_score: 82, reasons: ['It gains many stars a day and nobody sells it.'], ...over,
});

/** A fake model: answers each playbook by project name, records what it was asked, and charges the sink. */
function fakeModel(cards: Record<string, Partial<CardDraft> | Error> = {}, gaps: Record<string, Partial<GapJudgement> | Error> = {}, costEach = 0.01) {
  const asked: any[] = [];
  const generateJson = (async (opts: any) => {
    asked.push(opts);
    await opts.ctx.addCost(costEach, 'fake');
    const name = opts.input.project.full_name;
    const a = (opts.playbook === 'capability-card' ? cards : gaps)[name] ?? {};
    if (a instanceof Error) throw a;
    return opts.schema.parse(opts.playbook === 'capability-card' ? card(a as Partial<CardDraft>) : judge(a as Partial<GapJudgement>));
  }) as any;
  return { generateJson, asked, of: (playbook: string) => asked.filter((x) => x.playbook === playbook).map((x) => x.input.project.full_name) };
}

function fakeEmbedder(): Embedder & { texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    model: 'fake-embed',
    dims: EMBEDDING_DIMS,
    async embed(input, ctx) {
      texts.push(...input);
      await ctx.addCost(0.0001, 'fake embeddings');
      return {
        vectors: input.map((t) => {
          const v = new Array(EMBEDDING_DIMS).fill(0);
          for (const w of t.toLowerCase().match(/[a-z]{3,}/g) ?? []) v[[...w].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % EMBEDDING_DIMS, 0)] += 1;
          return normalize(v);
        }),
        model: 'fake-embed',
        tokens: 1,
        costUsd: 0,
      };
    },
  };
}

const gated = (name: string) => one<IndexedRepo>('SELECT * FROM repos WHERE full_name = ?', name);
const base = { now: () => NOW, sleep, searches: [{ name: 'test slice', q: 'stars:2000..100000', sort: 'stars' as const, pages: 1 }] };

// ---------------------------------------------------------------------------
// Discovery

test('discovery looks for established, growing, maintained projects: rising and category slices, pushed in the last 30 days', () => {
  const s = discoverySearches(NOW);
  assert.ok(s.every((x) => x.q.includes('pushed:>2026-10-30') && x.q.includes('archived:false')));
  const rising = s.filter((x) => x.name.startsWith('rising'));
  assert.ok(rising.length >= 3 && rising.every((x) => x.q.includes('created:>2025-11-29') && x.pages === 2));
  assert.ok(rising.some((x) => /stars:12000\.\.30000/.test(x.q)), 'a band that holds a 16k-star project created this year');
  for (const topic of ['ai-agents', 'developer-tools', 'observability', 'database', 'self-hosted']) {
    assert.ok(s.some((x) => x.q.startsWith(`topic:${topic} stars:2000..10000`)), topic);
    assert.ok(s.some((x) => x.q.startsWith(`topic:${topic} stars:10000..100000`)), topic);
  }
  assert.ok(s.every((x) => x.q.length <= 250));
});

test('organisation siblings are asked several organisations at a time, under the query limit, with bad names left out', () => {
  const s = orgSiblingSearches(['yc-software', 'PostHog', 'posthog', 'bad name', ...Array.from({ length: 10 }, (_, i) => `org-${i}`)], NOW);
  assert.equal(s.length, 2);
  assert.match(s[0].q, /^org:yc-software org:posthog org:org-0 org:org-1 org:org-2 org:org-3 stars:>=1000 pushed:>2026-10-30 archived:false$/);
  assert.ok(s.every((x) => x.q.length <= 250));
});

// ---------------------------------------------------------------------------
// A run

test('a run gates every project with reasons, cards and embeds the admitted, scores them on the card, and files the wide permissive ones with the partner route', async () => {
  const { client, calls } = fakeGithub(
    [[
      gh('yc-software/qm', { description: 'Multiplayer agent harness for teams', topics: ['ai', 'harness'], stars: 16000, licenseSpdx: 'MIT', createdAt: '2026-07-29T00:00:00Z' }),
      gh('supabase/supabase', { description: 'The Postgres development platform', stars: 95000, createdAt: '2019-10-12T00:00:00Z' }),
      gh('sindresorhus/awesome', { description: 'Awesome lists about all kinds of interesting topics', topics: ['awesome', 'awesome-list'], stars: 99000, licenseSpdx: 'CC0-1.0', ownerType: 'User' }),
      gh('old/archived', { archived: true }),
      gh('some/fork', { isFork: true }),
      gh('no/licence', { licenseSpdx: null }),
      gh('stale/thing', { pushedAt: '2026-03-01T00:00:00Z' }),
      gh('copyleft/server', { licenseSpdx: 'AGPL-3.0' }),
      gh('solo/tool', { ownerType: 'User' }),
      gh('readme/less'),
    ]],
    {
      contributors: { 'solo/tool': 1 },
      readmes: { 'readme/less': null },
      owners: { 'yc-software': { login: 'yc-software', type: 'Organization', name: 'YC Software', url: 'https://github.com/yc-software', blog: 'https://labs.ycombinator.com/', email: null, twitter: null, company: null, description: null } },
    },
  );
  const model = fakeModel(
    { 'supabase/supabase': { commercial_offering: { by_maintainers: true, evidence: 'The README offers a hosted Postgres database at supabase.com.' }, maintainer_company: 'Supabase' } },
    { 'supabase/supabase': { has_commercial_offering: true, commercial_evidence: 'supabase.com sells it.', gap_score: 75 }, 'copyleft/server': { gap_score: 90 } },
  );
  const embedder = fakeEmbedder();
  const r = await indexRepos({ ...base, github: client, generateJson: model.generateJson, embedder });

  // The gate, with reasons.
  const status = async (n: string) => (await gated(n))?.gate_status;
  assert.equal(await status('yc-software/qm'), 'admitted');
  assert.equal(await status('supabase/supabase'), 'admitted');
  assert.equal(await status('copyleft/server'), 'admitted');
  for (const n of ['sindresorhus/awesome', 'old/archived', 'some/fork', 'no/licence', 'stale/thing', 'solo/tool', 'readme/less']) assert.equal(await status(n), 'refused', n);
  const awesome = JSON.parse((await gated('sindresorhus/awesome'))!.gate_json!);
  assert.match(awesome.reasons.join(' '), /a list, a lesson/);
  assert.match(JSON.parse((await gated('solo/tool'))!.gate_json!).reasons.join(' '), /One contributor/);
  assert.match(JSON.parse((await gated('copyleft/server'))!.gate_json!).reasons.join(' '), /restricted/);
  assert.equal(r.refusedByMetadata, 5, 'list, archived, fork, no licence and stale cost no read');
  assert.ok(!calls.rawReadmes.includes('sindresorhus/awesome') && !calls.rawReadmes.includes('old/archived'));
  assert.equal(calls.apiReadmes.length, 0, 'unauthenticated: READMEs come from the raw files, which have no hourly limit');

  // Cards, embeddings, scores: only for the admitted.
  assert.deepEqual(model.of('capability-card').sort(), ['copyleft/server', 'supabase/supabase', 'yc-software/qm']);
  assert.ok(model.asked.filter((x) => x.playbook === 'capability-card').every((x) => x.model === 'fast'));
  assert.equal(r.carded, 3);
  assert.equal(r.embedded, 3);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM capability_embeddings'), 3);
  const gapAsk = model.asked.find((x) => x.playbook === 'repo-gap' && x.input.project.full_name === 'yc-software/qm');
  assert.equal(gapAsk.input.card.summary, card().summary, 'the gap is judged with the card as input');
  assert.equal((await getRepo('supabase/supabase'))!.gtm_gap_score, COMMERCIAL_SCORE_CAP, 'already sold: capped');
  assert.equal((await getRepo('copyleft/server'))!.gtm_gap_score, 90);

  // Candidates: permissive, wide, not sold. The idea is the sell angle; the evidence names the maintainers.
  assert.deepEqual(r.candidates.map((c) => c.fullName), ['yc-software/qm']);
  const [c] = await listCandidates({ source: 'repo' });
  assert.equal(c.idea, 'a managed, single-tenant deployment with support, built on the open-source yc-software/qm, for platform leads at 50-500 person software companies. Operating it reliably is work they would rather hand off.');
  const ev = JSON.parse(c.evidence_json) as CandidateEvidence[];
  const partner = ev.find((e) => e.text.startsWith('Partner route'));
  assert.ok(partner, 'the partner route is in the evidence');
  assert.match(partner!.text, /maintained by YC Software \(a GitHub organisation "yc-software"\)/);
  assert.match(partner!.text, /https:\/\/labs.ycombinator.com\//);
  assert.match(partner!.text, /Pivot contacts nobody/);
  assert.ok(ev.every((e) => e.url), 'every piece of evidence names its source');
  assert.deepEqual(calls.owners, ['yc-software'], 'the owner profile is read only for a candidate');
  const qmCard = JSON.parse((await one<{ card_json: string }>("SELECT card_json FROM capability_cards c JOIN repos r ON r.id = c.repo_id WHERE r.full_name = 'yc-software/qm'"))!.card_json);
  assert.equal(qmCard.maintainers.website, 'https://labs.ycombinator.com/');
  assert.equal((await getRepo('yc-software/qm'))!.status, 'candidate');

  // And the index can now be searched by need.
  const found = await searchCapabilities('durable workflows for engineering teams', {}, { embedder });
  assert.ok(found.hits.length >= 1);
  assert.ok(found.hits.every((h) => !['sindresorhus/awesome', 'solo/tool'].includes(h.fullName)));
});

test('a second run repeats nothing: no reads, no model calls, no embeddings for what is done', async () => {
  const list = [gh('acme/engine', { licenseSpdx: 'MIT' })];
  await indexRepos({ ...base, github: fakeGithub([list]).client, generateJson: fakeModel().generateJson, embedder: fakeEmbedder() });
  const { client, calls } = fakeGithub([list]);
  const model = fakeModel();
  const embedder = fakeEmbedder();
  const r = await indexRepos({ ...base, github: client, generateJson: model.generateJson, embedder });
  assert.equal(r.stored, 1, 'the project is refreshed (stars, snapshot)');
  assert.equal(calls.rawReadmes.length + calls.contributors.length + calls.stars.length, 0);
  assert.equal(model.asked.length, 0);
  assert.equal(embedder.texts.length, 0);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM idea_candidates'), 1);
});

test('a project scored before it had a card (an earlier index) is gated, carded and scored again on the card', async () => {
  const repo = await upsertRepo(gh('old/scored', { licenseSpdx: 'MIT' }));
  await run("UPDATE repos SET gtm_gap_score = 52, status = 'scored' WHERE id = ?", repo.id);
  const model = fakeModel({}, { 'old/scored': { gap_score: 40 } });
  await indexRepos({ ...base, skipDiscovery: true, github: fakeGithub([]).client, generateJson: model.generateJson, embedder: fakeEmbedder() });
  assert.deepEqual(model.asked.map((x) => x.playbook), ['capability-card', 'repo-gap']);
  const after = (await gated('old/scored'))!;
  assert.equal(after.gate_status, 'admitted');
  assert.equal(after.gtm_gap_score, 40);
  assert.ok(after.gap_card_hash);
});

test('with a token and allowance to spare, READMEs come from the API; contributors and growth only while the hourly allowance lasts', async () => {
  const list = [gh('a/one', { createdAt: '2020-01-01T00:00:00Z' }), gh('b/two', { createdAt: '2020-01-01T00:00:00Z' }), gh('c/three', { createdAt: '2020-01-01T00:00:00Z' })];
  // 5 are kept back; 4 are spent: README (1) + contributors (1) + stars (2) for the first project only.
  const { client, calls } = fakeGithub([list], { authenticated: true, core: 9 });
  await indexRepos({ ...base, github: client, generateJson: fakeModel().generateJson, embedder: fakeEmbedder(), concurrency: 1 });
  assert.equal(calls.apiReadmes.length, 1);
  assert.equal(calls.rawReadmes.length, 2, 'then the raw files');
  assert.equal(calls.contributors.length, 1);
  assert.equal(calls.stars.length, 1);
  const one_ = (await gated(calls.stars[0]))!;
  assert.equal(one_.growth_source, 'stargazers');
  assert.equal(one_.stars_per_day, 12);
  // The others are admitted with the team and growth unknown: unknown never refuses.
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM repos WHERE gate_status = 'admitted'"), 3);
});

test('a refused API read ends contributor and growth reads for the run, and gating goes on without them', async () => {
  const { client, calls } = fakeGithub([[gh('a/one'), gh('b/two')]], {}, { countContributors: async () => { throw new GithubRateLimitError('2026-11-29T13:00:00Z', false); } });
  const r = await indexRepos({ ...base, github: client, generateJson: fakeModel().generateJson, embedder: fakeEmbedder(), concurrency: 1 });
  assert.ok(r.stopped.some((s) => /hourly API allowance is used/.test(s)));
  assert.equal(calls.stars.length, 0);
  assert.equal(r.admitted, 2);
});

test('when the minute\'s searches are used, the run waits for them to reset instead of stopping', async () => {
  pauses.length = 0;
  const { client, calls } = fakeGithub([[gh('a/one')], [gh('b/two')]], { search: 1 });
  const r = await indexRepos({ ...base, searches: [{ name: 's1', q: 'q1', sort: 'stars', pages: 1 }, { name: 's2', q: 'q2', sort: 'stars', pages: 1 }], github: client, generateJson: fakeModel().generateJson, embedder: fakeEmbedder() });
  assert.equal(calls.searches.length, 2);
  assert.equal(r.searches, 2);
  assert.ok(pauses.some((p) => p > 25_000 && p <= 65_000), `waited for the reset: ${pauses.join(', ')}`);
  assert.ok(pauses.includes(6500), 'unauthenticated searches are spaced out');
});

test('a refused search with no near reset ends the searching; what was found is still gated and kept', async () => {
  let n = 0;
  const { client } = fakeGithub([], {}, { searchRepos: async () => (n++ === 0 ? [gh('a/one')] : Promise.reject(new GithubRateLimitError(null, false))) });
  const r = await indexRepos({ ...base, searches: [{ name: 's1', q: 'q1', sort: 'stars', pages: 1 }, { name: 's2', q: 'q2', sort: 'stars', pages: 1 }, { name: 's3', q: 'q3', sort: 'stars', pages: 1 }], github: client, generateJson: fakeModel().generateJson, embedder: fakeEmbedder() });
  assert.equal(n, 2);
  assert.ok(r.stopped.some((s) => /^Searching stopped/.test(s)));
  assert.equal(r.admitted, 1);
});

test('the run is bounded: projects stored, cards, scores and model spend', async () => {
  const list = Array.from({ length: 8 }, (_, i) => gh(`p/p${i}`, { stars: 9000 - i }));
  const model = fakeModel({}, {}, 0.5);
  const r = await indexRepos({ ...base, github: fakeGithub([list]).client, generateJson: model.generateJson, embedder: fakeEmbedder(), maxRepos: 6, maxSpendUsd: 2, concurrency: 1 });
  assert.equal(r.stored, 6);
  assert.ok(r.spentUsd <= 2, `spent ${r.spentUsd}`);
  assert.ok(model.asked.length <= 4);
  assert.ok(r.stopped.some((s) => /model budget/.test(s)));
});

test('the embedding spend is capped on its own', async () => {
  const r = await indexRepos({ ...base, github: fakeGithub([[gh('a/one')]]).client, generateJson: fakeModel().generateJson, embedder: fakeEmbedder(), maxEmbedUsd: 0 });
  assert.equal(r.embedded, 0);
  assert.ok(r.stopped.some((s) => /embedding budget/.test(s)));
  assert.equal(r.scored, 1, 'scoring does not wait for embeddings');
});

test('one project the model cannot handle does not end the run, and waits for the next', async () => {
  const model = fakeModel({ 'a/bad': new Error('invalid output twice') });
  const r = await indexRepos({ ...base, github: fakeGithub([[gh('a/bad'), gh('b/good')]]).client, generateJson: model.generateJson, embedder: fakeEmbedder() });
  assert.equal(r.carded, 1);
  assert.equal(r.scored, 1);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM capability_cards c JOIN repos r ON r.id = c.repo_id WHERE r.full_name = 'a/bad'"), 0);
});

test('a dismissed project is not gated, carded or scored', async () => {
  const r0 = await upsertRepo(gh('dis/missed'));
  await run("UPDATE repos SET status = 'dismissed' WHERE id = ?", r0.id);
  const model = fakeModel();
  await indexRepos({ ...base, skipDiscovery: true, github: fakeGithub([]).client, generateJson: model.generateJson, embedder: fakeEmbedder() });
  assert.equal(model.asked.length, 0);
  assert.equal((await gated('dis/missed'))!.gate_status, null);
});

test('the final score: capped when already sold, low when the card says it is not a product', () => {
  assert.equal(finalGapScore(judge({ gap_score: 88 }), { is_product: true }), 88);
  assert.equal(finalGapScore(judge({ gap_score: 88, has_commercial_offering: true }), null), COMMERCIAL_SCORE_CAP);
  assert.equal(finalGapScore(judge({ gap_score: 88 }), { is_product: false }), 20);
  assert.ok(GAP_CANDIDATE_THRESHOLD > COMMERCIAL_SCORE_CAP);
});

test('operatedHint puts team and infrastructure software ahead of personal tools', () => {
  assert.equal(operatedHint({ description: 'Multiplayer agent harness for teams', topics_json: '[]' }), 2);
  assert.equal(operatedHint({ description: 'A macOS menu bar app', topics_json: '[]' }), 0);
  assert.equal(operatedHint({ description: 'Something', topics_json: '["misc"]' }), 1);
});

test('the model spend of a run is recorded in llm_calls with no test id, cards on the fast model', async () => {
  const repo = await upsertRepo(gh('real/call', { licenseSpdx: 'MIT' }), { readmeExcerpt: README('real/call') });
  await run("UPDATE repos SET gate_status = 'admitted' WHERE id = ?", repo.id);
  const seen: any[] = [];
  setClientForTests({
    beta: { messages: { create: async (p: any) => {
      seen.push(p);
      const isCard = /^# Capability card/.test(p.system[0].text);
      return { model: p.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(isCard ? card() : judge({ gap_score: 55 })) }], usage: { input_tokens: 2000, output_tokens: 300 } } as any;
    } } },
  });
  try {
    const r = await indexRepos({ ...base, skipDiscovery: true, github: fakeGithub([]).client, embedder: fakeEmbedder() });
    assert.equal(r.carded, 1);
    assert.equal(r.scored, 1);
    assert.ok(r.spentUsd > 0);
    assert.match(seen[0].system[0].text, /^# Capability card/);
    assert.match(seen[1].system[0].text, /^# Go-to-market gap/);
    assert.match(seen[1].messages[0].content, /"summary": "Runs durable workflows/);
    const calls = await all<any>("SELECT * FROM llm_calls WHERE playbook IN ('capability-card', 'repo-gap')");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.test_id === null && c.run_id === null));
    assert.ok(Math.abs(calls.reduce((s, c) => s + c.cost_usd, 0) - r.spentUsd) < 1e-9);
    assert.equal((await getRepo('real/call'))!.gtm_gap_score, 55);
  } finally {
    setClientForTests(null);
  }
});

// --- The job

async function claimIndexJob(maxAttempts = 3): Promise<Job> {
  await enqueue({ kind: 'system.repo_index', payload: { maxRepos: 0, maxScore: 0, maxCards: 0, maxEmbedUsd: 0 }, priority: 1_000_000, maxAttempts });
  const job = (await claim('w1'))!;
  assert.equal(job.kind, 'system.repo_index');
  return job;
}
const indexJobs = () => all<Job>("SELECT * FROM jobs WHERE kind = 'system.repo_index' ORDER BY created_at, run_at");

test('the job completes and does not queue itself again unless PIVOT_REPO_INDEX is on', async () => {
  await runRepoIndexJob(await claimIndexJob(), 'w1');
  assert.deepEqual((await indexJobs()).map((j) => j.status), ['done']);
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
