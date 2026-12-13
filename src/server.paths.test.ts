// The API for the ways into Company in a Box beyond "I have an idea": desk checks and
// their report, the synthetic panel, idea candidates, open-source projects
// and the sender profile. Everything other modules provide is a fake here.
import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from './core/config';
import { all, closeDb, count, insert, newId, now, one, run } from './core/db';
import { fileCandidate } from './portfolio/ideas';
import { ApiError, cleanSenderProfile, deps, deskReportView, parseRepoRef, type RepoQuery } from './server';
import { call, code, post, REMOTE, tokenFor, wipe } from './server/testkit';
import type { SenderProfile } from './sending/sender';
import type { IdeaCandidate, Repo, Test } from './core/types';

assert.equal(config.isTest, true, 'run with PIVOT_ENV=test');

// ---------- fakes for what other modules provide ----------

let deskReport: (testId: string) => Promise<unknown>;
deps.deskReport = (id) => deskReport(id);

const repoCalls: { list: RepoQuery[]; add: string[]; dismiss: string[] } = { list: [], add: [], dismiss: [] };
const ORDER = { growth: 'stars_per_day', gap: 'gtm_gap_score', stars: 'stars' } as const;
deps.listRepos = async (q) => {
  repoCalls.list.push(q);
  return all<Repo>(`SELECT * FROM repos WHERE (?::text IS NULL OR license_class = ?) AND stars >= ? ORDER BY ${ORDER[q.sort ?? 'gap']} DESC NULLS LAST LIMIT ? OFFSET ?`, q.licenseClass ?? null, q.licenseClass ?? null, q.minStars ?? 0, q.limit ?? 100, q.offset ?? 0);
};
deps.getRepo = (ref) => one<Repo>('SELECT * FROM repos WHERE id = ? OR full_name = ?', ref, ref);
deps.addRepo = async (fullName) => {
  repoCalls.add.push(fullName);
  return repo(fullName, { stars: 10 });
};
deps.dismissRepo = async (id) => {
  repoCalls.dismiss.push(id);
  await run("UPDATE repos SET status = 'dismissed' WHERE id = ?", id);
};

const senders = new Map<string, SenderProfile>();
deps.getSenderProfile = async (ws) => senders.get(ws) ?? null;
deps.setSenderProfile = async (p, ws) => void senders.set(ws, p);

// ---------- rows ----------

const TABLES = ['test_senders', 'sender_releases', 'sending_identities', 'panel_responses', 'test_repos', 'idea_candidates', 'repo_snapshots', 'approvals', 'effects', 'runs', 'jobs', 'research_notes', 'hypotheses', 'tests', 'repos', 'api_tokens'];

beforeEach(async () => {
  await wipe(TABLES);
  deskReport = async () => ({ verdict: 'promising', reasons: ['A clear buyer.'] });
  repoCalls.list.length = repoCalls.add.length = repoCalls.dismiss.length = 0;
  senders.clear();
});
after(closeDb);

async function mkTest(slug: string, over: Record<string, unknown> = {}): Promise<Test> {
  const t = now();
  await insert('tests', { id: newId('t'), workspace_id: 'ws_default', slug, idea: `Idea ${slug}`, status: 'active', stage: 'research', budget_usd: 5, created_at: t, updated_at: t, ...over });
  return (await one<Test>('SELECT * FROM tests WHERE slug = ?', slug))!;
}

async function hypothesis(testId: string): Promise<string> {
  const id = newId('h');
  const icp = { summary: 'Heads of operations at US freight brokers', titles: ['Head of Operations'], industries: ['logistics'], companySizes: ['51,200'] };
  await insert('hypotheses', {
    ...{ id, test_id: testId, version: 1, status: 'active', icp_json: JSON.stringify(icp), pain: 'Carrier paperwork is retyped by hand' },
    ...{ offer: 'An agent that reads the paperwork', angles_json: JSON.stringify([{ name: 'time', pitch: 'Save ten hours a week.' }]) },
    ...{ success_criteria: '3 positive replies in 30 sends', kill_criteria: '0 positive replies in 30 sends', rationale: 'First guess.', created_at: now() },
  });
  return id;
}

async function seat(testId: string, hypothesisId: string, n: number, over: Record<string, unknown> = {}) {
  const persona = { name: `Persona${n}`, title: 'Head of Operations', company: 'a 120-person freight broker', context: 'Runs the floor.' };
  await insert('panel_responses', {
    ...{ id: newId('pr'), test_id: testId, hypothesis_id: hypothesisId, seat: n, persona_json: JSON.stringify(persona), has_pain: 'yes' },
    ...{ current_solution: 'A spreadsheet', would_reply: 'maybe', best_angle: 'time', objection: 'We tried a tool like this.', quote: `Quote from seat ${n}.` },
    ...{ created_at: now(), ...over },
  });
}

async function repo(fullName: string, over: Record<string, unknown> = {}): Promise<Repo> {
  const t = now();
  await insert('repos', {
    ...{ id: newId('rp'), full_name: fullName, url: `https://github.com/${fullName}`, description: `About ${fullName}`, stars: 1000, forks: 50 },
    ...{ license_spdx: 'MIT', license_class: 'permissive', status: 'scored', topics_json: '["cli","agents"]', first_seen_at: t, fetched_at: t, ...over },
  });
  return (await one<Repo>('SELECT * FROM repos WHERE full_name = ?', fullName))!;
}

const n = (sql: string, ...params: string[]) => count(`SELECT COUNT(*)::int AS n FROM ${sql}`, ...params);

// ---------- tests ----------

describe('starting a test, whichever way', () => {
  test('a desk check is an idea test that stops at the desk', async () => {
    const r = await post('/api/tests', { idea: 'Chase overdue invoices for agencies', deskOnly: true });
    assert.deepEqual([r.status, r.json.test.kind, r.json.test.desk_only], [201, 'idea', 1]);
    assert.equal(await n("jobs WHERE kind = 'stage' AND test_id = ?", r.json.test.id), 1, 'its first stage is queued');
  });

  test('a discovery test holds who to ask; it has no desk check', async () => {
    const r = await post('/api/tests', { idea: 'Heads of operations at US freight brokers', kind: 'discovery' });
    assert.deepEqual([r.status, r.json.test.kind], [201, 'discovery']);
    assert.equal((await post('/api/tests', { idea: 'Anyone', kind: 'discovery', deskOnly: true })).status, 400);
    assert.match((await post('/api/tests', { kind: 'discovery' })).json.error, /who to ask/);
  });

  test('bad input is refused with a reason', async () => {
    const cases: [Record<string, unknown>, number][] = [
      [{ idea: 'x', kind: 'survey' }, 400],
      [{ idea: 'x', deskOnly: 'yes' }, 400],
      [{ kind: 'repo' }, 400],
      [{ kind: 'repo', repo: 'nobody/nothing' }, 404],
    ];
    for (const [body, status] of cases) assert.equal((await post('/api/tests', body)).status, status, JSON.stringify(body));
    assert.equal(await n('tests'), 0);
  });

  test('a repo test can be started from the tests route, and many ideas can be desk checks', async () => {
    await repo('acme/tool');
    const r = await post('/api/tests', { kind: 'repo', repo: 'acme/tool' });
    assert.deepEqual([r.status, r.json.test.kind], [201, 'repo']);
    assert.equal((await post('/api/tests/bulk', { ideas: ['One idea', 'Another idea'], deskOnly: true })).json.created, 2);
    assert.equal(await n("tests WHERE desk_only = 1 AND kind = 'idea'"), 2);
  });

  test('the board filters by kind', async () => {
    await mkTest('a-discovery', { kind: 'discovery' });
    await mkTest('an-idea');
    const r = await call('/api/tests?kind=discovery');
    assert.deepEqual(r.json.tests.map((t: Test) => t.slug), ['a-discovery']);
    assert.equal(r.json.totals.byKind.discovery, 1);
    assert.equal(await code('/api/tests?kind=nope'), 400);
  });
});

describe('a finished desk check', () => {
  test('waits on the person, and only it can be promoted', async () => {
    const done = await mkTest('checked', { stage: 'desk_done', desk_only: 1, desk_score: 70, panel_score: 60 });
    const running = await mkTest('checking', { stage: 'panel', desk_only: 1 });

    const detail = (await call(`/api/tests/${done.slug}`)).json;
    assert.deepEqual([detail.test.needsMe, detail.test.needsReason, detail.origin.deskOnly], [true, 'desk_done', true]);
    assert.match(detail.waiting, /desk check is finished/);

    const { deskDone } = (await call('/api/attention')).json;
    assert.deepEqual([deskDone.count, deskDone.items[0].slug, deskDone.items[0].panelScore], [1, 'checked', 60]);

    const early = await post(`/api/tests/${running.slug}/promote`);
    assert.equal(early.status, 409);
    assert.match(early.json.error, /Only a finished desk check/);

    const ok = await post(`/api/tests/${done.slug}/promote`);
    assert.deepEqual([ok.status, ok.json.test.stage, ok.json.test.desk_only, ok.json.test.needsMe], [200, 'awaiting_capacity', 0, false]);
    assert.equal(await n("jobs WHERE kind = 'system.allocate' AND status = 'queued'"), 1);
    assert.equal((await post(`/api/tests/${done.slug}/promote`)).status, 409, 'promoting twice is refused');
  });

  test("another workspace's desk check does not exist", async () => {
    const a = await tokenFor('ws_acme', 'acme');
    const done = await mkTest('checked', { stage: 'desk_done', desk_only: 1 });
    assert.equal((await post(`/api/tests/${done.id}/promote`, {}, a, REMOTE)).status, 404);
    for (const sub of ['desk', 'panel']) assert.equal(await code(`/api/tests/${done.id}/${sub}`, { headers: a }, REMOTE), 404, sub);
    assert.equal((await one<Test>('SELECT * FROM tests WHERE id = ?', done.id))!.stage, 'desk_done');
  });
});

describe('the synthetic panel and the desk report', () => {
  test('the panel is tallied for the active hypothesis and always says it is synthetic', async () => {
    const t = await mkTest('checked', { stage: 'desk_done', panel_score: 58, panel_summary: 'Half would reply.' });
    const h = await hypothesis(t.id);
    await seat(t.id, h, 0, { has_pain: 'yes', would_reply: 'yes', best_angle: 'time' });
    await seat(t.id, h, 1, { has_pain: 'somewhat', would_reply: 'maybe', best_angle: 'time', objection: null });
    await seat(t.id, h, 2, { has_pain: 'no', would_reply: 'no', best_angle: 'cost', persona_json: 'not json' });

    const p = (await call(`/api/tests/${t.slug}/panel`)).json.panel;
    assert.equal(p.synthetic, true);
    assert.match(p.note, /never market evidence/);
    assert.deepEqual([p.size, p.score, p.objections.length], [3, 58, 2]);
    assert.deepEqual(p.hasPain, { yes: 1, somewhat: 1, no: 1 });
    assert.deepEqual(p.wouldReply, { yes: 1, maybe: 1, no: 1 });
    assert.deepEqual(p.angles, [{ name: 'time', count: 2 }, { name: 'cost', count: 1 }]);
    assert.equal(p.responses[0].persona.name, 'Persona0');
    assert.equal(p.responses[2].persona.name, 'Seat 3', 'a persona that cannot be read still gets a label');

    assert.equal((await call(`/api/tests/${t.slug}`)).json.panel.size, 3, 'the test detail carries it too');
    assert.equal((await call(`/api/tests/${(await mkTest('fresh')).slug}/panel`)).json.panel, null);
  });

  test('the report is read defensively and filled from the rows', async () => {
    const t = await mkTest('checked', { stage: 'desk_done', desk_score: 71, desk_score_reason: 'Clear buyer.', panel_score: 58 });
    await seat(t.id, await hypothesis(t.id), 0);
    const rival = { claim: 'Rival does the same for $59 a month.', charges: '$59 a month', source_url: 'https://rival.example/pricing', source_title: 'Pricing', guess: false };
    const quote = { synthetic: true, seat: 0, name: 'Dana', title: 'COO', company: 'a 90-person broker', has_pain: 'yes', would_reply: 'maybe', quote: 'I would read that.' };
    deskReport = async (id) => {
      assert.equal(id, t.id);
      return {
        verdict: 'shoot_down',
        reasons: ['Two funded competitors.', 'The buyer already has a tool.', 7, '', { not: 'a sentence' }],
        desk: { score: 31, summary: 'Thin evidence.', factors: [{ factor: 'buyer', rating: 2, max: 5, reason: 'Hard to name.' }, { rating: 3 }], forActiveHypothesis: false },
        hypothesis: { version: 1, pain: 'Retyping', offer: 'An agent' },
        buyer: { summary: 'Ops leads at mid-size brokers', icp: { titles: ['COO', 9] }, notes: [{ claim: 'They buy tools themselves.', source_url: 'https://example.com/a', source_title: 'A', guess: false }] },
        competitors: [
          rival,
          { claim: 'Sketchy exists.', source_url: 'javascript:alert(1)', source_title: 'x', guess: false },
          { claim: 'A third one.', source_url: 'https://third.example', guess: true },
          'A fourth, by name only',
          { charges: 'free' },
        ],
        panel: {
          ...{ synthetic: true, label: 'Synthetic.', score: 44, summary: 'Synthetic panel: half would reply.' },
          tallies: { seats: 8, hasPain: { yes: 4, somewhat: 3, no: 1 }, wouldReply: { yes: 1, maybe: 4, no: 3 }, angles: [{ angle: 'time', count: 5 }] },
          topObjections: [{ label: 'No budget', count: 3, example: 'Not this year.' }],
          quotes: [quote, { quote: '' }],
        },
        marketTest: { success_criteria: '4 positive replies in 40 sends', kill_criteria: 'None in 40', note: 'Only real people count.' },
      };
    };
    const r = (await call(`/api/tests/${t.slug}/desk`)).json.report;
    assert.deepEqual([r.available, r.verdict, r.verdictName, r.finished], [true, 'shoot_down', 'Shoot it down', true]);
    assert.deepEqual(r.reasons, ['Two funded competitors.', 'The buyer already has a tool.']);
    assert.deepEqual(r.desk, { score: 31, summary: 'Thin evidence.', factors: [{ factor: 'buyer', rating: 2, max: 5, reason: 'Hard to name.' }], forActiveHypothesis: false });
    assert.deepEqual(r.competitors[0], { claim: rival.claim, url: rival.source_url, sourceTitle: 'Pricing', guess: false, charges: '$59 a month' });
    const sketchy = { claim: 'Sketchy exists.', url: null, sourceTitle: null, guess: true, charges: null };
    assert.deepEqual(r.competitors[1], sketchy, 'only http links survive; without one it is a guess');
    assert.deepEqual([r.competitors[2].guess, r.competitors[2].url], [true, null], 'a guess carries no source link');
    assert.equal(r.competitors[3].claim, 'A fourth, by name only');
    assert.equal(r.competitors.length, 4);
    assert.deepEqual([r.buyer.summary, r.buyer.titles, r.buyer.pain, r.buyer.notes[0].url], ['Ops leads at mid-size brokers', ['COO'], 'Retyping', 'https://example.com/a']);
    assert.deepEqual(r.buyer.industries, ['logistics'], 'what the report leaves out comes from the hypothesis');
    assert.deepEqual([r.panel.synthetic, r.panel.size, r.panel.score], [true, 8, 44]);
    assert.deepEqual(r.panel.hasPain, { yes: 4, somewhat: 3, no: 1 });
    assert.deepEqual(r.panel.angles, [{ angle: 'time', count: 5 }]);
    assert.deepEqual(r.panel.objections, [{ label: 'No budget', count: 3, example: 'Not this year.' }]);
    assert.deepEqual(r.panel.quotes, [{ text: 'I would read that.', name: 'Dana', title: 'COO', company: 'a 90-person broker', hasPain: 'yes', wouldReply: 'maybe' }]);
    assert.deepEqual(r.marketTest, { successCriteria: '4 positive replies in 40 sends', killCriteria: 'None in 40', note: 'Only real people count.' });
  });

  test('without the report module it says so and shows what the rows hold', async () => {
    const t = await mkTest('checked', { stage: 'screen', desk_score: 40, desk_score_reason: 'A middling space.', panel_score: 60 });
    await seat(t.id, await hypothesis(t.id), 0, { would_reply: 'yes' });
    const note = { test_id: t.id, kind: 'competitor' };
    await insert('research_notes', { ...note, id: newId('n'), claim: 'Rival sells this for $99.', source_url: 'https://rival.example', source_title: 'Rival', confidence: 'sourced', created_at: now() });
    const laterAt = new Date(Date.now() + 1000).toISOString();
    await insert('research_notes', { ...note, id: newId('n'), claim: 'Probably others.', source_url: null, source_title: null, confidence: 'guess', created_at: laterAt });
    deskReport = async () => {
      throw new ApiError(501, 'This part of Company in a Box is not built yet (src/market/deskreport.ts is missing).');
    };
    const res = await call(`/api/tests/${t.slug}/desk`);
    assert.equal(res.status, 200);
    const r = res.json.report;
    assert.deepEqual([r.available, r.finished, r.reasons], [false, false, []]);
    assert.match(r.unavailableReason, /not built yet/);
    assert.equal(r.verdict, null, 'no verdict is invented');
    assert.deepEqual(r.desk, { score: 40, summary: 'A middling space.', factors: [], forActiveHypothesis: true });
    assert.deepEqual(r.competitors.map((c: { url: string | null; guess: boolean }) => [c.url, c.guess]), [['https://rival.example/', false], [null, true]]);
    assert.deepEqual([r.panel.size, r.panel.score, r.panel.quotes[0].text], [1, 60, 'Quote from seat 0.']);
    assert.deepEqual(r.panel.wouldReply, { yes: 1, maybe: 0, no: 0 });
    assert.equal(r.buyer.summary, 'Heads of operations at US freight brokers');
    assert.equal(r.marketTest.successCriteria, '3 positive replies in 30 sends');
    assert.match(r.marketTest.note, /Only replies and sign-ups from real people/);

    deskReport = async () => {
      throw new Error('boom');
    };
    assert.match((await call(`/api/tests/${t.slug}/desk`)).json.report.unavailableReason, /could not be built: boom/);
  });

  test('a report of the wrong shape yields nothing rather than something made up', () => {
    const t = { stage: 'desk_done', desk_score: null, desk_score_reason: null, panel_score: null, panel_summary: null } as Test;
    for (const raw of [null, 'promising', [], 42, { verdict: 'great', reasons: 'One reason.', competitors: 'none', panel: [], buyer: 3, desk: 'high', marketTest: 'soon' }]) {
      const v = deskReportView(raw, { test: t, panel: null, hypothesis: undefined, notes: [] });
      assert.deepEqual([v.verdict, v.panel, v.competitors, v.reasons, v.buyer, v.marketTest, v.desk.score], [null, null, [], [], null, null, null], JSON.stringify(raw));
    }
  });
});

describe('idea candidates', () => {
  async function two() {
    const source = await mkTest('ask-brokers', { kind: 'discovery', stage: 'learn' });
    const r = await repo('acme/tool');
    const reply = { kind: 'reply' as const, text: 'We retype every rate confirmation.', messageId: 'm_1' };
    const idea = 'An agent that reads carrier paperwork for freight brokers';
    const a = await fileCandidate({ source: 'discovery', sourceTestId: source.id, dedupeKey: 'retyping', title: 'Retyping carrier paperwork', idea, evidence: [reply], score: 80 });
    const evidence = [{ kind: 'repo' as const, text: '1,000 stars', url: 'https://github.com/acme/tool' }, { kind: 'repo' as const, text: 'bad link', url: 'javascript:1' }];
    const b = await fileCandidate({ source: 'repo', repoId: r.id, dedupeKey: r.full_name, title: 'acme/tool', idea: 'Sell acme/tool', evidence, score: 55 });
    return { source, r, a, b };
  }
  const titles = async (path: string) => (await call(path)).json.ideas.map((i: IdeaCandidate) => i.title);

  test('the inbox lists new candidates with their evidence and what they link to', async () => {
    const { source, a } = await two();
    const list = await call('/api/ideas');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.ideas.map((i: IdeaCandidate) => i.title), ['Retyping carrier paperwork', 'acme/tool']);
    assert.deepEqual(list.json.totals, { new: 2, started: 0, dismissed: 0, bySource: { discovery: 1, repo: 1 } });
    const [first, second] = list.json.ideas;
    assert.deepEqual(first.evidence, [{ kind: 'reply', text: 'We retype every rate confirmation.', url: null }]);
    assert.deepEqual([first.sourceTest.slug, first.evidence_json], [source.slug, undefined]);
    assert.equal(second.repo.full_name, 'acme/tool');
    assert.match(second.repo.licenseMeaning, /Permissive/);
    assert.equal(second.evidence[1].url, null, 'only http links survive');

    assert.deepEqual(await titles('/api/ideas?source=repo'), ['acme/tool']);
    assert.equal((await titles('/api/ideas?status=started')).length, 0);
    assert.equal((await titles('/api/ideas?status=all')).length, 2);
    for (const q of ['source=email', 'status=old']) assert.equal(await code(`/api/ideas?${q}`), 400, q);
    assert.equal((await call(`/api/ideas/${a.id}`)).json.idea.title, 'Retyping carrier paperwork');
    assert.equal(await code('/api/ideas/c_nope'), 404);
    assert.equal((await call('/api/status')).json.newIdeas, 2);
  });

  test('starting one makes a test linked to where it came from; starting again returns it', async () => {
    const { source, a, b } = await two();
    const started = await post(`/api/ideas/${a.id}/start`, { deskOnly: true });
    assert.deepEqual([started.status, started.json.already], [201, false]);
    const t = started.json.test;
    assert.deepEqual([t.kind, t.desk_only, t.parent_test_id, t.candidate_id], ['idea', 1, source.id, a.id]);

    const again = await post(`/api/ideas/${a.id}/start`);
    assert.deepEqual([again.status, again.json.already, again.json.test.id], [200, true, t.id]);
    assert.equal(await n('tests WHERE candidate_id = ?', a.id), 1);

    const detail = (await call(`/api/tests/${t.id}`)).json;
    assert.deepEqual([detail.origin.parent.slug, detail.origin.candidate.title], [source.slug, 'Retyping carrier paperwork']);
    const parent = (await call(`/api/tests/${source.slug}`)).json;
    assert.deepEqual([parent.candidates.length, parent.candidates[0].test.id, parent.children[0].id], [1, t.id, t.id]);

    const repoTest = (await post(`/api/ideas/${b.id}/start`)).json.test;
    assert.equal(repoTest.kind, 'repo');
    assert.equal((await call(`/api/tests/${repoTest.id}`)).json.origin.repo.full_name, 'acme/tool');
  });

  test('dismissing takes a new one out of the inbox; a started one cannot be dismissed', async () => {
    const { a, b } = await two();
    const gone = await post(`/api/ideas/${b.id}/dismiss`);
    assert.deepEqual([gone.status, gone.json.idea.status], [200, 'dismissed']);
    assert.equal((await post(`/api/ideas/${b.id}/dismiss`)).status, 409);
    await post(`/api/ideas/${a.id}/start`);
    assert.equal((await post(`/api/ideas/${a.id}/dismiss`)).status, 409);
    assert.equal((await titles('/api/ideas')).length, 0);
  });

  test('candidates belong to a workspace', async () => {
    const { a } = await two();
    const h = await tokenFor('ws_acme', 'acme');
    assert.equal((await call('/api/ideas', { headers: h }, REMOTE)).json.ideas.length, 0);
    assert.equal(await code(`/api/ideas/${a.id}`, { headers: h }, REMOTE), 404);
    for (const action of ['start', 'dismiss']) assert.equal((await post(`/api/ideas/${a.id}/${action}`, {}, h, REMOTE)).status, 404, action);
    assert.equal(await n('tests WHERE candidate_id = ?', a.id), 0);
  });
});

describe('open-source projects', () => {
  const names = async (path: string) => (await call(path)).json.repos.map((x: Repo) => x.full_name);

  test('project names are cleaned before they go anywhere', () => {
    const good: [string, string][] = [
      ['Acme/Tool', 'acme/tool'],
      [' https://github.com/Acme/Tool.git ', 'acme/tool'],
      ['https://www.github.com/acme/tool/tree/main/docs?x=1#readme', 'acme/tool'],
      ['github.com/acme/tool.js', 'acme/tool.js'],
      ['git@github.com:acme/tool.git', 'acme/tool'],
    ];
    for (const [raw, clean] of good) assert.equal(parseRepoRef(raw), clean, raw);
    for (const bad of ['', 'tool', 'acme/', 'a/b/c', 'https://gitlab.com/acme/tool', 'acme/to ol', '../etc', 'acme/..', '-acme/tool', 42, null, 'x'.repeat(400)]) {
      assert.throws(() => parseRepoRef(bad), ApiError, String(bad));
    }
  });

  test('the index is listed with what each licence means and what this workspace did with each project', async () => {
    const gap = await repo('acme/gap', { gtm_gap_score: 90, gtm_gap_reason: 'Loved, no pricing page.', stars_per_day: 3, stars: 500, has_commercial_offering: 0 });
    await repo('acme/stars', { gtm_gap_score: 20, stars_per_day: 40, stars: 90_000, license_spdx: 'AGPL-3.0', license_class: 'restricted', has_commercial_offering: 1 });
    await repo('acme/bare', { license_spdx: null, license_class: 'none', stars: 2000 });
    await repo('acme/gone', { status: 'dismissed', gtm_gap_score: 99 });
    await fileCandidate({ source: 'repo', repoId: gap.id, dedupeKey: gap.full_name, title: gap.full_name, idea: 'Sell it', evidence: [] });

    const r = await call('/api/repos');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.repos.map((x: Repo) => x.full_name), ['acme/gap', 'acme/stars', 'acme/bare'], 'by gap, dismissed left out');
    assert.equal(r.json.sort, 'gap');
    assert.deepEqual(r.json.totals, { indexed: 3, byLicense: { permissive: 1, restricted: 1, none: 1 } });
    const [first, second, third] = r.json.repos;
    assert.deepEqual([first.topics, first.candidate.status, first.canStart, third.canStart], [['cli', 'agents'], 'new', true, false]);
    assert.match(second.licenseMeaning, /Copyleft or source-available/);
    assert.match(third.licenseMeaning, /No licence/);
    assert.equal(r.json.index.queued, false);

    assert.deepEqual(await names('/api/repos?sort=stars&minStars=1000&license=restricted&limit=5'), ['acme/stars']);
    assert.deepEqual(repoCalls.list.at(-1), { sort: 'stars', licenseClass: 'restricted', minStars: 1000, limit: 5, offset: 0 });
    for (const q of ['sort=forks', 'license=gpl', 'minStars=-1']) assert.equal(await code(`/api/repos?${q}`), 400, q);

    assert.equal((await call('/api/repos/acme/gap')).json.repo.id, gap.id);
    assert.equal((await call(`/api/repos/${gap.id}`)).json.repo.full_name, 'acme/gap');
    assert.equal(await code('/api/repos/acme/missing'), 404);
  });

  test('adding takes a name or a URL; junk never reaches the store', async () => {
    const r = await post('/api/repos', { repo: 'https://github.com/Acme/New-Tool' });
    assert.deepEqual([r.status, r.json.repo.full_name], [201, 'acme/new-tool']);
    assert.deepEqual(repoCalls.add, ['acme/new-tool']);
    assert.equal((await post('/api/repos', { repo: 'https://evil.example/acme/tool' })).status, 400);
    assert.equal((await post('/api/repos', {})).status, 400);
    assert.equal(repoCalls.add.length, 1);
  });

  test('starting files the project as a candidate once and starts one repo test', async () => {
    const r = await repo('acme/tool', { gtm_gap_score: 77, gtm_gap_reason: 'No commercial offering.', stars_per_day: 12.34 });
    const started = await post('/api/repos/acme/tool/start', { deskOnly: true });
    assert.equal(started.status, 201);
    const t = started.json.test;
    assert.deepEqual([t.kind, t.repo_id, t.desk_only], ['repo', r.id, 1]);
    assert.match(t.idea, /acme\/tool/);
    const c = (await one<IdeaCandidate>("SELECT * FROM idea_candidates WHERE source = 'repo'"))!;
    assert.deepEqual([c.status, c.test_id, c.score], ['started', t.id, 77]);
    assert.match(c.evidence_json, /1,000 stars.*12\.3 new stars a day/);
    assert.equal((await one<Repo>('SELECT * FROM repos WHERE id = ?', r.id))!.status, 'candidate');

    const again = await post(`/api/repos/${r.id}/start`);
    assert.deepEqual([again.status, again.json.already, again.json.test.id], [200, true, t.id]);
    assert.deepEqual([await n('tests'), await n('idea_candidates')], [1, 1]);
  });

  test('licence classes are enforced: none never starts, restricted needs a person to have read it', async () => {
    await repo('acme/bare', { license_spdx: null, license_class: 'none' });
    await repo('acme/agpl', { license_spdx: 'AGPL-3.0', license_class: 'restricted' });
    const bare = await post('/api/repos/acme/bare/start', { licenseReviewed: true });
    assert.equal(bare.status, 409);
    assert.match(bare.json.error, /no licence/);
    const agpl = await post('/api/repos/acme/agpl/start');
    assert.equal(agpl.status, 409);
    assert.match(agpl.json.error, /AGPL-3.0.*Read the licence/);
    assert.equal(await n('tests'), 0);
    assert.equal(await n('idea_candidates'), 0, 'a refused start files nothing');
    assert.equal((await post('/api/repos/acme/agpl/start', { licenseReviewed: true })).status, 201);

    // The same rule holds when the candidate was filed by the index.
    const other = await repo('acme/sspl', { license_spdx: 'SSPL-1.0', license_class: 'restricted' });
    const c = await fileCandidate({ source: 'repo', repoId: other.id, dedupeKey: other.full_name, title: other.full_name, idea: 'Sell it', evidence: [] });
    assert.equal((await post(`/api/ideas/${c.id}/start`)).status, 409);
    assert.equal((await post(`/api/ideas/${c.id}/start`, { licenseReviewed: true })).status, 201);
  });

  test('the index is shared: only the operator dismisses a project or queues a run', async () => {
    const r = await repo('acme/tool');
    const h = await tokenFor('ws_acme', 'acme');
    assert.equal((await post('/api/repos/acme/tool/dismiss', {}, h, REMOTE)).status, 403);
    assert.equal((await post('/api/repos/index', {}, h, REMOTE)).status, 403);
    assert.equal((await call('/api/repos', { headers: h }, REMOTE)).json.repos.length, 1, 'anyone may read it');
    const mine = await post('/api/repos/acme/tool/start', {}, h, REMOTE);
    assert.deepEqual([mine.status, mine.json.test.workspace_id], [201, 'ws_acme']);
    assert.equal((await call('/api/repos')).json.repos[0].candidate, null, "another workspace's test is not shown");

    const first = await post('/api/repos/index');
    assert.deepEqual([first.status, first.json.queued], [202, true]);
    assert.equal((await post('/api/repos/index')).json.queued, false);
    assert.equal(await n("jobs WHERE kind = 'system.repo_index'"), 1);
    assert.equal((await call('/api/repos')).json.index.queued, true);

    assert.equal((await post('/api/repos/acme/tool/dismiss')).status, 200);
    assert.deepEqual(repoCalls.dismiss, [r.id]);
    assert.equal((await names('/api/repos')).length, 0);
    assert.equal((await names('/api/repos?dismissed=1')).length, 1);
  });
});

describe('the sender profile', () => {
  const good = { name: ' Jo Park ', role: 'Founder', company: 'Company in a Box Labs', facts: ['Ran operations at a freight broker for six years.', '  ', 'Lives in Austin.'] };
  const put = (body: unknown) => call('/api/sender', { method: 'PUT', body });

  test('is empty until set and kept per workspace', async () => {
    const empty = (await call('/api/sender')).json;
    assert.equal(empty.profile, null);
    assert.ok(empty.limits.maxFacts > 0 && empty.limits.maxFactChars > 0);
    const saved = await put(good);
    assert.equal(saved.status, 200);
    const facts = ['Ran operations at a freight broker for six years.', 'Lives in Austin.'];
    assert.deepEqual(saved.json.profile, { name: 'Jo Park', role: 'Founder', company: 'Company in a Box Labs', facts });
    assert.equal((await call('/api/sender')).json.profile.facts.length, 2);
    assert.equal((await call('/api/sender', { headers: await tokenFor('ws_acme', 'acme') }, REMOTE)).json.profile, null);
    // A company is optional: a founder may not have named one yet.
    assert.equal((await put({ name: 'Jo', role: 'Founder', facts: [] })).status, 200);
  });

  test('what is wrong is said plainly, and nothing is saved', async () => {
    for (const [body, what] of [
      [{ ...good, name: '' }, /name is required/],
      [{ ...good, role: 7 }, /role must be text/],
      [{ ...good, role: ' ' }, /role is required/],
      [{ ...good, facts: 'one fact' }, /list of sentences/],
      [{ ...good, facts: [7] }, /list of sentences/],
    ] as const) {
      const r = await put(body);
      assert.equal(r.status, 400);
      assert.match(r.json.error, what);
    }
    assert.equal(senders.size, 0);
    assert.throws(() => cleanSenderProfile([]), ApiError);
  });

  test("the limits are the sender module's: its refusal is passed on as it is written", async () => {
    const fake = deps.setSenderProfile;
    try {
      deps.setSenderProfile = async () => {
        throw new Error('The sender profile was not saved: At most 8 facts');
      };
      const r = await put(good);
      assert.deepEqual([r.status, r.json.error], [400, 'The sender profile was not saved: At most 8 facts']);
      deps.setSenderProfile = async () => {
        throw new Error('not built');
      };
      assert.equal((await put(good)).status, 501);
    } finally {
      deps.setSenderProfile = fake;
    }
  });
});
