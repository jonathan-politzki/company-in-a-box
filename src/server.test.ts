import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureWorkspace } from './access/auth';
import { config } from './core/config';
import { sendingStopped } from './core/control';
import { all, closeDb, count, insert, newId, now, one, run } from './core/db';
import { requestApproval } from './core/gate';
import { savePlaybookVersion } from './model/playbooks';
import { cleanHostname, createApp, createPublicEdgeApp, deps, explainSignal, MAX_BULK_IDEAS } from './server';
import { app, BROWSER, call, code, fields, from, post, REMOTE, tokenFor, wipe } from './server/testkit';
import type { Message } from './core/types';

assert.equal(config.isTest, true, 'run with PIVOT_ENV=test');

const TABLES = ['test_senders', 'sender_releases', 'sending_identities', 'playbook_versions', 'events', 'messages', 'approvals', 'learnings', 'effects', 'llm_calls'];
TABLES.push('runs', 'jobs', 'variants', 'pages', 'domains', 'prospects', 'research_notes', 'hypotheses', 'tests', 'suppression', 'api_tokens', 'provider_state', 'settings');

const OWNER = 'correct-horse-battery';
const OWNER_AUTH = { authorization: `Bearer ${OWNER}` };
/** Run fn with PIVOT_DASHBOARD_TOKEN set, and unset it after. */
async function withOwnerToken(fn: () => Promise<void>, token = OWNER) {
  process.env.PIVOT_DASHBOARD_TOKEN = token;
  try {
    await fn();
  } finally {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
  }
}

const outMessage = (testId: string, over: Record<string, unknown> = {}) =>
  insert('messages', {
    ...{ id: newId('m'), test_id: testId, variant_id: null, prospect_id: null, direction: 'out', channel: 'email', subject: 's', body: 'b', status: 'sent' },
    ...{ classification: null, external_id: null, error: null, sent_at: now(), created_at: now(), ...over },
  });
const statusOf = async (table: string, id: string) => (await one<{ status: string }>(`SELECT status FROM ${table} WHERE id = ?`, id))!.status;
const later = () => new Date(Date.now() + 3600_000).toISOString();
const openBreaker = (provider: string) =>
  insert('provider_state', { provider, failures: 0, window_started_at: null, open_until: new Date(Date.now() + 60_000).toISOString(), updated_at: now() });

/** One test, mid-flight: a hypothesis, a page, two variants, three prospects, a held batch waiting for approval. */
async function seed(opts: { workspaceId?: string; slug?: string; idea?: string } = {}) {
  const t = now();
  const { workspaceId = 'ws_default', slug = 'invoice-chaser', idea = 'Chase overdue invoices for small agencies' } = opts;
  const testRow = await insert('tests', {
    ...{ id: newId('t'), workspace_id: workspaceId, slug, idea, status: 'active', stage: 'awaiting_approval', cycle: 0, budget_usd: 5, spent_usd: 1.25 },
    ...{ desk_score: 72, desk_score_reason: 'Clear buyer, crowded space.', created_at: t, updated_at: t },
  });
  const hypId = newId('h');
  const icp = { summary: 'Owners of 5-30 person agencies', titles: ['Founder'], seniorities: ['founder'], industries: ['marketing'], companySizes: ['5,30'] };
  await insert('hypotheses', {
    ...{ id: hypId, test_id: testRow.id, parent_id: null, version: 1, status: 'active', icp_json: JSON.stringify({ ...icp, locations: ['United States'], keywords: [] }) },
    ...{ pain: 'Invoices go unpaid for 60 days', offer: 'An agent that chases them', angles_json: JSON.stringify([{ name: 'cash', pitch: 'Get paid 20 days sooner.' }]) },
    ...{ success_criteria: '3 positive replies in 30 sends', kill_criteria: '0 positive replies in 30 sends', rationale: 'First guess.', created_at: t },
  });
  const note = { test_id: testRow.id, hypothesis_id: null, created_at: t };
  await insert('research_notes', { ...note, id: newId('n'), kind: 'pain', claim: 'Agencies wait 45 days on average', source_url: 'https://example.com/report', source_title: 'Report', confidence: 'sourced' });
  await insert('research_notes', { ...note, id: newId('n'), kind: 'buyer', claim: 'Founders do the chasing themselves', source_url: null, source_title: null, confidence: 'guess' });
  const pageId = newId('pg');
  const pageSlug = `${slug}-${workspaceId.replace(/_/g, '-')}`;
  await insert('pages', { id: pageId, test_id: testRow.id, hypothesis_id: hypId, slug: pageSlug, title: 'Get paid sooner', html: '<!doctype html><h1>Get paid sooner</h1>', status: 'live', created_at: t });

  const variantIds: string[] = [];
  for (const label of ['A', 'B']) {
    const id = newId('v');
    await insert('variants', { id, test_id: testRow.id, hypothesis_id: hypId, label, angle: `angle ${label}`, subject: `Subject ${label}`, body: 'Hi {{first_name}}', status: 'draft', created_at: t });
    variantIds.push(id);
  }
  const messageIds: string[] = [];
  for (const [i, name] of ['Ada Park', 'Ben Cruz', 'Cy Diaz'].entries()) {
    const first = name.split(' ')[0];
    const pid = newId('p');
    await insert('prospects', {
      ...{ id: pid, test_id: testRow.id, hypothesis_id: hypId, name, first_name: first, title: 'Founder', company: `Studio ${i}`, domain: `studio${i}.example` },
      ...{ email: `${first.toLowerCase()}@studio${i}.example`, linkedin_url: null, country: 'United States', source: 'manual', source_id: String(i) },
      ...{ status: 'queued', raw_json: '{"secret":"raw"}', created_at: t },
    });
    const mid = newId('m');
    const body = `Hi ${first},\n\nFull body ${i}.`;
    await outMessage(testRow.id, { id: mid, variant_id: variantIds[i % 2], prospect_id: pid, subject: `Subject ${i}`, body, status: 'held', sent_at: null, created_at: `${t.slice(0, -1)}${i}Z` });
    messageIds.push(mid);
  }
  const approval = await requestApproval({ testId: testRow.id, kind: 'send_batch', summary: 'Send 3 emails across 2 variants', payload: { messageIds, variantIds, pageId } });
  return { test: testRow as { id: string; slug: string }, approval, messageIds, variantIds, pageId };
}

const uncertainEffect = (testId: string | null, key = `instantly.campaign.create:${testId}:A`) =>
  insert('effects', {
    ...{ id: newId('e'), idempotency_key: key, kind: 'instantly.campaign.create', provider: 'instantly', test_id: testId, run_id: null, status: 'uncertain' },
    ...{ request_json: '{"name":"Campaign A"}', response_json: null, error: 'timed out', cost_usd: 0, created_at: now(), finished_at: now() },
  });

// Nothing in these tests reaches a sending provider: pausing campaigns is a fake that records it was asked.
const pauses: number[] = [];
let pauseResult: { paused: number; failed: string[] } | Error = { paused: 0, failed: [] };
deps.pauseActiveCampaigns = async () => {
  pauses.push(Date.now());
  if (pauseResult instanceof Error) throw pauseResult;
  return pauseResult;
};

beforeEach(async () => {
  await wipe(TABLES);
  pauses.length = 0;
  pauseResult = { paused: 0, failed: [] };
});
after(closeDb);

describe('tests: create, list, detail', () => {
  test('creates a test from an idea with an optional budget, queues its first stage, then lists it', async () => {
    const made = await post('/api/tests', { idea: '  A CRM for dog walkers  ', budgetUsd: 12 });
    assert.equal(made.status, 201);
    const fresh = { idea: 'A CRM for dog walkers', budget_usd: 12, stage: 'research', workspace_id: 'ws_default' };
    assert.deepEqual(fields(made.json.test, 'idea', 'budget_usd', 'stage', 'workspace_id'), fresh);
    assert.ok(made.json.test.nextRunAt, 'the open job says when it runs next');
    assert.equal((await post('/api/tests', { idea: 'Second idea' })).json.test.budget_usd, config.testBudgetUsd);

    const list = await call('/api/tests');
    assert.equal(list.status, 200);
    assert.deepEqual([list.json.tests.length, list.json.total, list.json.totals.ideas], [2, 2, 2]);
    const row = list.json.tests.find((t: any) => t.id === made.json.test.id);
    assert.deepEqual([row.metrics.sent, row.waitingOnYou, row.metrics.byVariant], [0, false, undefined]);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE kind = 'stage' AND status = 'queued'"), 2);
  });

  test('refuses an empty idea, a bad budget and a body that is not JSON', async () => {
    for (const body of [{ idea: '   ' }, { idea: 'x', budgetUsd: -3 }, { idea: 'x', budgetUsd: 'lots' }]) assert.equal((await post('/api/tests', body)).status, 400);
    const raw = await app.request('http://localhost:4747/api/tests', { method: 'POST', headers: { host: 'localhost:4747' }, body: '{nope' }, from('127.0.0.1'));
    assert.equal(raw.status, 400);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 0);
  });

  test('bulk create starts one test per idea, skips blanks and repeats, and caps the count', async () => {
    const res = await post('/api/tests/bulk', { ideas: ['Idea one', '  ', 'Idea two', 'idea ONE', 'Idea three'], budgetUsd: 3 });
    assert.deepEqual([res.status, res.json.created, res.json.skipped], [201, 3, 2]);
    assert.deepEqual(res.json.tests.map((t: any) => t.idea), ['Idea one', 'Idea two', 'Idea three']);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests WHERE budget_usd = 3'), 3);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE kind = 'stage'"), 3);

    const tooMany = await post('/api/tests/bulk', { ideas: Array.from({ length: MAX_BULK_IDEAS + 1 }, (_, i) => `Idea number ${i}`) });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.json.error, new RegExp(`at most ${MAX_BULK_IDEAS}`));
    for (const ideas of ['one idea', ['ok', 7], ['', ' '], ['x'.repeat(4001)]]) assert.equal((await post('/api/tests/bulk', { ideas })).status, 400);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 3, 'a refused list starts nothing');
  });

  test('lists headline metrics and whether the test is waiting on the person', async () => {
    const s = await seed();
    await outMessage(s.test.id, { variant_id: s.variantIds[0] });
    const signup = { id: newId('e'), test_id: s.test.id, kind: 'signup', page_id: s.pageId, variant_id: null, prospect_id: null, message_id: null };
    await insert('events', { ...signup, data_json: '{"email":"x@y.example"}', created_at: now() });
    const { json } = await call('/api/tests');
    const row = json.tests[0];
    assert.deepEqual([row.metrics.sent, row.metrics.signups, row.metrics.prospects], [1, 1, 3]);
    assert.deepEqual(fields(row, 'waitingOnYou', 'needsMe', 'needsReason', 'pendingApprovals', 'icpSummary'), {
      ...{ waitingOnYou: true, needsMe: true, needsReason: 'approval', pendingApprovals: 1, icpSummary: 'Owners of 5-30 person agencies' },
    });
    assert.equal(json.totals.needsMe, 1);
    assert.equal(await code('/api/tests?status=nope'), 400);
    assert.equal(await code('/api/tests?sort=nope'), 400);
  });

  test('returns one test in full, by id or slug, with its scores, its job and why it is waiting', async () => {
    const s = await seed();
    for (let i = 0; i < 25; i++) await outMessage(s.test.id, { variant_id: s.variantIds[0] });
    for (let i = 0; i < 6; i++) await outMessage(s.test.id, { direction: 'in', status: 'received', classification: 'positive', sent_at: null, external_id: `r${i}` });
    const byId = await call(`/api/tests/${s.test.id}`);
    assert.equal(byId.status, 200);
    assert.equal((await call('/api/tests/invoice-chaser')).json.test.id, s.test.id);
    const d = byId.json;
    assert.equal(d.hypotheses.length, 1);
    assert.equal(d.hypotheses[0].icp.summary, 'Owners of 5-30 person agencies');
    assert.equal(d.hypotheses[0].angles[0].name, 'cash');
    assert.deepEqual(d.notes.map((n: any) => n.confidence).sort(), ['guess', 'sourced']);
    assert.equal(d.page.url, `${config.publicBaseUrl}/p/invoice-chaser-ws-default`);
    assert.equal(d.page.html, undefined, 'page HTML is not part of the polled detail');
    assert.deepEqual([d.prospects.length, d.prospects[0].raw_json, d.variants.length], [3, undefined, 2]);
    assert.equal(d.variants[0].metrics.variantId, d.variants[0].id);
    assert.equal(d.messages.filter((m: any) => m.status === 'held').length, 3);
    assert.equal(d.messages.find((m: any) => m.status === 'held').prospect.company.startsWith('Studio'), true);
    assert.equal(d.events.signups, 0);
    assert.deepEqual(d.runs, []);
    assert.deepEqual([d.approvals.length, d.approvals[0].messageCount, d.test.waitingOnYou], [1, 3, true]);
    assert.ok(!byId.text.includes('"secret"'));

    assert.deepEqual(fields(d.portfolio, 'deskScore', 'deskScoreReason', 'takeoffAt'), { deskScore: 72, deskScoreReason: 'Clear buyer, crowded space.', takeoffAt: null });
    assert.equal(d.portfolio.signal.text, '6 positive responses out of 25 sent; cautiously at least 11%.');
    assert.equal(d.job, null, 'nothing is queued while it waits for approval');
    assert.match(d.waiting, /your decision/);
    assert.deepEqual([d.effects, d.domains], [[], []]);

    assert.match((await call(`/api/tests/${s.test.id}/page`)).json.html, /Get paid sooner/);
    assert.equal(await code('/api/tests/nope'), 404);
  });

  test('the detail shows the open job: when it runs next and which attempt', async () => {
    const made = (await post('/api/tests', { idea: 'Queued idea' })).json.test;
    const at = later();
    await run("UPDATE jobs SET run_at = ?, attempts = 1, last_error = 'exa GET /search: 503' WHERE test_id = ?", at, made.id);
    const d = (await call(`/api/tests/${made.id}`)).json;
    assert.deepEqual(fields(d.job, 'status', 'runAt', 'attempts'), { status: 'queued', runAt: at, attempts: 1 });
    assert.match(d.waiting, /last attempt failed .*503/);
    assert.equal(d.test.nextRunAt, at);
  });

  test('pause, resume with more budget, add budget, conclude', async () => {
    const s = await seed();
    const path = (action: string) => `/api/tests/${s.test.id}/${action}`;
    const paused = (await post(path('pause'), { reason: 'Thinking' })).json.test;
    assert.deepEqual([paused.status, paused.pause_reason], ['paused', 'Thinking']);
    const resumed = (await post(path('resume'), { addBudgetUsd: 2.5 })).json.test;
    assert.deepEqual([resumed.status, resumed.budget_usd], ['active', 7.5]);
    const more = (await post(path('budget'), { addBudgetUsd: 1 })).json.test;
    assert.deepEqual([more.status, more.budget_usd], ['active', 8.5]);

    assert.equal((await post(path('conclude'), { verdict: 'maybe', reason: 'x' })).status, 400);
    assert.equal((await post(path('conclude'), { verdict: 'no_pull' })).status, 400);
    const done = (await post(path('conclude'), { verdict: 'no_pull', reason: 'Nobody cared' })).json.test;
    assert.deepEqual(fields(done, 'status', 'verdict', 'verdict_reason'), { status: 'concluded', verdict: 'no_pull', verdict_reason: 'Nobody cared' });

    // Concluding leaves nothing waiting to be sent.
    assert.equal(done.waitingOnYou, false);
    for (const id of s.messageIds) assert.equal(await statusOf('messages', id), 'cancelled');
    assert.equal(await code(path('pause'), { method: 'POST' }), 409);
    assert.equal(await code(path('resume'), { method: 'POST' }), 409);
  });

  test('run now queues the job for a worker and runs nothing itself; it refuses while approval is pending', async () => {
    const s = await seed();
    const waiting = await post(`/api/tests/${s.test.id}/run`);
    assert.equal(waiting.status, 409);
    assert.match(waiting.json.error, /approval/);

    const made = (await post('/api/tests', { idea: 'Run me now' })).json.test;
    const at = later();
    await run('UPDATE jobs SET run_at = ? WHERE test_id = ?', at, made.id);
    const res = await post(`/api/tests/${made.id}/run`);
    assert.deepEqual([res.status, res.json.queued], [202, true]);
    assert.match(res.json.message, /worker/);
    const job = (await one<{ run_at: string; status: string }>("SELECT run_at, status FROM jobs WHERE test_id = ? AND kind = 'stage'", made.id))!;
    assert.equal(job.status, 'queued');
    assert.ok(job.run_at < at, 'the wait was dropped');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM runs'), 0, 'the API process ran no stage');
    assert.equal(await code('/api/tests/nope/run', { method: 'POST' }), 404);
  });
});

describe('approvals', () => {
  test('lists a pending batch with every email in full', async () => {
    const s = await seed();
    const { json, status } = await call('/api/approvals');
    assert.deepEqual([status, json.sendMode, json.live, json.approvals.length], [200, 'dry_run', false, 1]);
    const a = json.approvals[0];
    assert.deepEqual([a.id, a.kind, a.test.slug, a.batch.messages.length, a.batch.heldCount], [s.approval.id, 'send_batch', 'invoice-chaser', 3, 3]);
    const m = a.batch.messages[0];
    assert.deepEqual(fields(m.recipient, 'name', 'title', 'company'), { name: 'Ada Park', title: 'Founder', company: 'Studio 0' });
    assert.deepEqual([m.subject, m.body, m.variant.label], ['Subject 0', 'Hi Ada,\n\nFull body 0.', 'A']);
    assert.equal(a.batch.variants.length, 2);
    assert.equal(a.batch.page.url, `${config.publicBaseUrl}/p/invoice-chaser-ws-default`);
    assert.equal(a.payload_json, undefined);
  });

  test('approving keeps the messages held for the send stage, queues it, and records the note', async () => {
    const s = await seed();
    const res = await post(`/api/approvals/${s.approval.id}/approve`, { note: 'Looks good' });
    assert.equal(res.status, 200);
    assert.deepEqual(fields(res.json.approval, 'status', 'note', 'decided_by'), { status: 'approved', note: 'Looks good', decided_by: 'person' });
    assert.ok(res.json.approval.decided_at);
    for (const id of s.messageIds) assert.equal(await statusOf('messages', id), 'held');
    assert.equal((await call('/api/approvals')).json.approvals.length, 0);
    assert.equal((await one<{ stage: string }>('SELECT stage FROM tests WHERE id = ?', s.test.id))!.stage, 'send');
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status = 'queued'", s.test.id), 1);

    // A decision is final.
    for (const action of ['reject', 'approve']) assert.equal(await code(`/api/approvals/${s.approval.id}/${action}`, { method: 'POST' }), 409);
  });

  test('rejecting a batch cancels its held messages', async () => {
    const s = await seed();
    const res = await post(`/api/approvals/${s.approval.id}/reject`, { note: 'Too pushy' });
    assert.deepEqual([res.status, res.json.approval.status, res.json.approval.note, res.json.approval.batch.heldCount], [200, 'rejected', 'Too pushy', 0]);
    for (const id of s.messageIds) assert.equal(await statusOf('messages', id), 'cancelled');
    assert.equal((await call('/api/approvals')).json.approvals.length, 0);
    assert.equal((await call('/api/approvals?status=all')).json.approvals.length, 1);
  });

  test('a playbook change shows its reason and the before and after; rejecting it writes nothing', async () => {
    const payload = { playbook: 'no-such-playbook-for-tests', reason: 'Short subjects got 3x the replies', newContent: '# Outreach\nKeep subjects under 5 words.\n' };
    const a = await requestApproval({ testId: null, kind: 'playbook_change', summary: 'Shorter subject lines', payload });
    const { approval } = (await call(`/api/approvals/${a.id}`)).json;
    assert.deepEqual([approval.kind, approval.test, approval.playbookChange.reason, approval.playbookChange.before], ['playbook_change', null, payload.reason, '']);
    assert.match(approval.playbookChange.after, /under 5 words/);

    const res = await post(`/api/approvals/${a.id}/reject`);
    assert.deepEqual([res.json.approval.status, res.json.approval.note], ['rejected', null]);
    assert.equal(existsSync(join(config.playbooksDir, 'no-such-playbook-for-tests.md')), false);
  });

  test('unknown approvals are 404 and a note must be text', async () => {
    const s = await seed();
    assert.equal(await code('/api/approvals/a_missing/approve', { method: 'POST' }), 404);
    assert.equal((await post(`/api/approvals/${s.approval.id}/approve`, { note: 7 })).status, 400);
    assert.equal(await statusOf('approvals', s.approval.id), 'pending');
  });
});

describe('learnings', () => {
  test('lists learnings with their evidence and the test they came from', async () => {
    const s = await seed();
    const l = { workspace_id: 'ws_default', created_at: now() };
    await insert('learnings', { ...l, id: newId('l'), scope: 'global', test_id: null, topic: 'messaging', text: 'Questions beat claims in subject lines', evidence: '4/20 vs 1/20 replies' });
    await insert('learnings', { ...l, id: newId('l'), scope: 'test', test_id: s.test.id, topic: 'icp', text: 'Founders reply, finance leads do not', evidence: null });
    const { learnings } = (await call('/api/learnings')).json;
    assert.equal(learnings.length, 2);
    assert.equal(learnings.find((x: any) => x.scope === 'test').test_slug, 'invoice-chaser');
    assert.equal(learnings.find((x: any) => x.scope === 'global').evidence, '4/20 vs 1/20 replies');
  });
});

describe('who may call /api', () => {
  after(() => {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
  });

  test('without a token, only loopback sockets are answered', async () => {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
    for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(await code('/api/status', {}, from(addr)), 200, addr);
    for (const addr of ['203.0.113.9', '192.168.1.20', '::ffff:10.0.0.4', '2001:db8::1']) {
      const res = await call('/api/status', {}, from(addr));
      assert.equal(res.status, 403, addr);
      assert.ok(res.json.error);
    }
    // No socket information at all: refuse.
    assert.equal(await code('/api/status', {}, {}), 403);
    assert.equal((await post('/api/tests', { idea: 'x' }, undefined, REMOTE)).status, 403);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 0);
  });

  test('without a token, a request relayed by a local proxy or sent to another host name is refused', async () => {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
    const refused: Record<string, string>[] = [{ 'x-forwarded-for': '203.0.113.9' }, { forwarded: 'for=203.0.113.9' }, { host: 'pivot.example.com' }, { host: 'evil.example:4747' }];
    for (const headers of refused) assert.equal(await code('/api/status', { headers }), 403, JSON.stringify(headers));
    assert.equal(await code('/api/status', { headers: { host: '127.0.0.1:4747' } }), 200);
  });

  test('with a token set, every /api request must carry it, from anywhere', () =>
    withOwnerToken(async () => {
      for (const authorization of [undefined, 'Bearer wrong', OWNER]) {
        assert.equal(await code('/api/status', { headers: authorization ? { authorization } : {} }), 401, authorization);
      }
      assert.equal((await post('/api/tests', { idea: 'x' })).status, 401);
      assert.equal(await code('/api/approvals'), 401);
      assert.equal(await code('/metrics'), 401);

      assert.equal(await code('/api/status', { headers: OWNER_AUTH }), 200);
      const remote = await call('/api/status', { headers: { ...OWNER_AUTH, host: 'pivot.example.com', 'x-forwarded-for': '203.0.113.9' } }, REMOTE);
      assert.equal(remote.status, 200);
      assert.deepEqual(fields(remote.json, 'auth', 'operator', 'workspace'), { auth: 'token', operator: true, workspace: 'ws_default' });
    }));

  test('cross-origin state-changing requests are refused; same-origin ones pass', async () => {
    const s = await seed();
    const path = `/api/approvals/${s.approval.id}/approve`;
    const crossOrigin: Record<string, string>[] = [{ origin: 'https://evil.example' }, { origin: 'http://localhost:9999' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }];
    for (const headers of crossOrigin) assert.equal((await post(path, {}, headers)).status, 403, JSON.stringify(headers));
    assert.equal(await code('/api/tests', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), 403);
    assert.equal(await statusOf('approvals', s.approval.id), 'pending');

    // Reading is not state-changing; the browser's same-origin policy covers it.
    assert.equal((await call('/api/status', { headers: { origin: 'https://evil.example' } })).headers.get('access-control-allow-origin'), null);
    assert.equal((await post(path, {}, { origin: 'http://localhost:4747', 'sec-fetch-site': 'same-origin' })).status, 200);
  });

  test('the token does not excuse a cross-origin request', () =>
    withOwnerToken(async () => {
      assert.equal((await post('/api/tests', { idea: 'x' }, { ...OWNER_AUTH, origin: 'https://evil.example' })).status, 403);
    }));
});

describe('tenancy: a workspace token sees and changes only its own workspace', () => {
  async function two() {
    const a = await tokenFor('ws_acme', 'acme laptop');
    const b = await tokenFor('ws_bolt', 'bolt laptop');
    const acme = await seed({ workspaceId: 'ws_acme', slug: 'acme-idea', idea: 'Acme secret idea' });
    const bolt = await seed({ workspaceId: 'ws_bolt', slug: 'bolt-idea', idea: 'Bolt secret idea' });
    const l = { id: newId('l'), topic: 'icp', created_at: now() };
    await insert('learnings', { ...l, workspace_id: 'ws_acme', scope: 'global', test_id: null, text: 'Acme learned this', evidence: 'x' });
    await insert('learnings', { ...l, id: newId('l'), workspace_id: 'ws_bolt', scope: 'test', test_id: bolt.test.id, text: 'Bolt learned this', evidence: 'y' });
    await uncertainEffect(acme.test.id, 'k:acme');
    await uncertainEffect(bolt.test.id, 'k:bolt');
    return { acme, bolt, a, b };
  }
  /** A request from somewhere else, with a workspace token. */
  const as = (headers: Record<string, string>, path: string, method = 'GET', body?: unknown) => call(path, { headers, method, body }, REMOTE);

  test('lists, details, approvals, learnings and effects are scoped; the other workspace is a 404', async () => {
    const { acme, bolt, a, b } = await two();

    // A token works from anywhere, with or without a dashboard token configured.
    const listA = await as(a, '/api/tests');
    assert.equal(listA.status, 200);
    assert.deepEqual(listA.json.tests.map((t: any) => t.idea), ['Acme secret idea']);
    assert.equal(listA.json.totals.ideas, 1);
    assert.deepEqual((await as(b, '/api/tests')).json.tests.map((t: any) => t.idea), ['Bolt secret idea']);
    assert.ok(!listA.text.includes('Bolt'));

    assert.equal((await as(a, `/api/tests/${acme.test.id}`)).status, 200);
    // By id and by slug, for every route that names a test.
    const body = { reason: 'x', verdict: 'pull', addBudgetUsd: 5, hostname: 'www.acme-co.com' };
    for (const ref of [bolt.test.id, 'bolt-idea']) {
      for (const sub of ['', '/page', '/effects', '/domains']) assert.equal((await as(a, `/api/tests/${ref}${sub}`)).status, 404, `${ref}${sub}`);
      for (const action of ['pause', 'resume', 'budget', 'conclude', 'run', 'graduate', 'domains']) {
        assert.equal((await as(a, `/api/tests/${ref}/${action}`, 'POST', body)).status, 404, `${action} ${ref}`);
      }
    }
    assert.deepEqual(await one('SELECT status, budget_usd FROM tests WHERE id = ?', bolt.test.id), { status: 'active', budget_usd: 5 });
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM domains'), 0);

    assert.deepEqual((await as(a, '/api/approvals')).json.approvals.map((x: any) => x.id), [acme.approval.id]);
    assert.equal((await as(a, `/api/approvals/${bolt.approval.id}`)).status, 404);
    for (const action of ['approve', 'reject']) assert.equal((await as(a, `/api/approvals/${bolt.approval.id}/${action}`, 'POST', {})).status, 404);
    assert.equal(await statusOf('approvals', bolt.approval.id), 'pending');
    assert.equal((await as(a, '/api/status')).json.pendingApprovals, 1);

    assert.deepEqual((await as(a, '/api/learnings')).json.learnings.map((l: any) => l.text), ['Acme learned this']);
    assert.deepEqual((await as(b, '/api/learnings')).json.learnings.map((l: any) => l.text), ['Bolt learned this']);

    assert.deepEqual((await as(a, '/api/effects')).json.effects.map((e: any) => e.key), ['k:acme']);
    const attention = await as(a, '/api/attention');
    assert.deepEqual(attention.json.uncertain.items.map((e: any) => e.key), ['k:acme']);
    assert.equal(attention.json.approvals.count, 1);
    assert.ok(!attention.text.includes('Bolt'));
    assert.equal((await as(a, '/api/effects/resolve', 'POST', { key: 'k:bolt', outcome: 'failed' })).status, 404);
    assert.equal((await one<{ status: string }>("SELECT status FROM effects WHERE idempotency_key = 'k:bolt'"))!.status, 'uncertain');
    assert.equal((await as(a, '/api/effects/resolve', 'POST', { key: 'k:acme', outcome: 'failed' })).status, 200);

    // The owner (loopback, default workspace) sees neither tenant.
    assert.equal((await call('/api/tests')).json.tests.length, 0);
    assert.equal(await code(`/api/tests/${acme.test.id}`), 404);
  });

  test('a test created with a token lands in that workspace, and the same slug may exist in both', async () => {
    const { a, b } = await two();
    const inA = (await as(a, '/api/tests', 'POST', { idea: 'Same words' })).json.test;
    const inB = (await as(b, '/api/tests', 'POST', { idea: 'Same words' })).json.test;
    assert.deepEqual([inA.workspace_id, inB.workspace_id], ['ws_acme', 'ws_bolt']);
    assert.equal(inA.slug, inB.slug);
    assert.equal((await as(b, `/api/tests/${inA.slug}`)).json.test.id, inB.id);
    assert.equal((await as(b, '/api/tests/bulk', 'POST', { ideas: ['Bulk one', 'Bulk two'] })).json.created, 2);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = 'ws_bolt' AND idea LIKE 'Bulk%'"), 2);
  });

  test('a workspace token cannot touch what every workspace shares; a revoked or made-up token is refused', async () => {
    const { a } = await two();
    await openBreaker('exa');
    const shared = ['GET /metrics', 'GET /api/system/queue', 'GET /api/system/jobs/dead', 'GET /api/system/breakers'];
    shared.push('POST /api/system/breakers/exa/reset', 'POST /api/system/sending/stop', 'POST /api/system/sending/allow');
    for (const [method, path] of shared.map((s) => s.split(' '))) {
      assert.equal((await as(a, path, method, method === 'POST' ? {} : undefined)).status, 403, path);
    }
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM provider_state'), 1);
    assert.equal(await sendingStopped(), null);
    const sys = await as(a, '/api/system');
    assert.deepEqual([sys.status, sys.json.queue, sys.json.breakers, sys.json.uncertain.length], [200, null, null, 1]);

    // A playbook is shared: a tenant may not approve a change to it.
    const payload = { playbook: 'no-such-playbook-for-tests', reason: 'r', newContent: 'c' };
    const change = await requestApproval({ testId: null, workspaceId: 'ws_acme', kind: 'playbook_change', summary: 'x', payload });
    assert.equal((await as(a, `/api/approvals/${change.id}/approve`, 'POST', {})).status, 403);

    const madeUp = { authorization: 'Bearer pvt_made-up' };
    assert.equal((await as(madeUp, '/api/tests')).status, 401);
    // A wrong token is refused even from this machine, where no token at all would be let in.
    assert.equal(await code('/api/tests', { headers: madeUp }), 401);
    await run('UPDATE api_tokens SET revoked_at = ?', now());
    assert.equal((await as(a, '/api/tests')).status, 401);
  });
});

describe('status', () => {
  const secrets = {
    anthropicApiKey: 'sk-ant-SECRET-anthropic-0001',
    exaApiKey: 'exa-SECRET-0002',
    apolloApiKey: 'apollo-SECRET-0003',
    instantlyApiKey: 'instantly-SECRET-0004',
    instantlySendingAccount: 'founder@secret-sender.example',
    postalAddress: '1 Secret Street, Hidden City',
    senderName: 'Secret Sender',
  };
  const saved: Record<string, unknown> = {};
  const cfg = config as unknown as Record<string, unknown>;

  before(() => {
    for (const k of Object.keys(secrets)) saved[k] = cfg[k];
  });
  after(() => {
    Object.assign(cfg, saved);
    delete process.env.PIVOT_DASHBOARD_TOKEN;
  });

  test('reports mode, limits and sends today', async () => {
    const s = await seed();
    await outMessage(s.test.id);
    const { json } = await call('/api/status');
    assert.deepEqual(fields(json, 'sendMode', 'live', 'sendingStopped', 'sentToday', 'pendingApprovals', 'auth', 'operator'), {
      ...{ sendMode: 'dry_run', live: false, sendingStopped: null, sentToday: 1, pendingApprovals: 1, auth: 'loopback', operator: true },
    });
    const { dailySendCap, batchSize, maxInMarket } = config;
    assert.deepEqual(fields(json.limits, 'dailySendCap', 'batchSize', 'maxInMarket'), { dailySendCap, batchSize, maxInMarket });
  });

  test('says which keys are present as booleans and never leaks a value', async () => {
    for (const k of Object.keys(secrets)) cfg[k] = '';
    const empty = (await call('/api/status')).json;
    assert.deepEqual(empty.keys, { anthropic: false, exa: false, apollo: false, instantly: false });
    // Each test sends from its own mailbox, so the shared one is not missing unless it is allowed.
    assert.deepEqual(empty.sending.missing, ['INSTANTLY_API_KEY', 'OUTBOUND_POSTAL_ADDRESS', 'SENDER_NAME']);
    cfg.sharedSender = 'allow';
    assert.deepEqual((await call('/api/status')).json.sending.missing, ['INSTANTLY_API_KEY', 'INSTANTLY_SENDING_ACCOUNT', 'OUTBOUND_POSTAL_ADDRESS', 'SENDER_NAME']);
    cfg.sharedSender = 'refuse';

    Object.assign(cfg, secrets);
    await withOwnerToken(async () => {
      const auth = { authorization: 'Bearer dashboard-SECRET-0005' };
      const res = await call('/api/status', { headers: auth });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.keys, { anthropic: true, exa: true, apollo: true, instantly: true });
      const sending = { sendingAccount: true, sharedSender: 'refuse', protectedDomains: 0, readyMailboxes: 0, postalAddress: true, senderName: true, missing: [] };
      assert.deepEqual(res.json.sending, sending);
      for (const r of [res, await call('/api/system', { headers: auth }), await call('/metrics', { headers: auth })]) {
        assert.equal(r.status, 200);
        for (const value of [...Object.values(secrets), 'dashboard-SECRET-0005']) assert.ok(!r.text.includes(value), `leaked ${value.slice(0, 6)}...`);
        assert.ok(!/SECRET/i.test(r.text));
      }

      // Every value in the report is a boolean, a number, or a short fixed word.
      const walk = (v: unknown): void => {
        if (v && typeof v === 'object') return Object.values(v).forEach(walk);
        if (typeof v === 'string') assert.ok(v.length < 40, `unexpected long string in status: ${v}`);
      };
      walk(res.json);
    }, 'dashboard-SECRET-0005');
  });
});

describe('health and metrics', () => {
  test('/healthz answers without touching the database; /readyz says the database is migrated', async () => {
    const h = await call('/healthz', {}, REMOTE);
    assert.deepEqual([h.status, h.json.ok], [200, true]);
    const r = await call('/readyz', {}, REMOTE);
    assert.deepEqual([r.status, r.json.ready], [200, true]);

    // A migration that has not been applied makes the process not ready.
    const row = (await one<{ name: string; applied_at: string }>('SELECT * FROM schema_migrations ORDER BY name DESC LIMIT 1'))!;
    await run('DELETE FROM schema_migrations WHERE name = ?', row.name);
    try {
      const not = await call('/readyz', {}, REMOTE);
      assert.deepEqual([not.status, not.json.ready], [503, false]);
      assert.match(not.json.reason, /migration/);
    } finally {
      await insert('schema_migrations', row);
    }
  });

  test('/metrics is Prometheus text with the queue, tests, breakers, effects, sends and spend', async () => {
    const s = await seed();
    await outMessage(s.test.id);
    await uncertainEffect(s.test.id);
    await insert('jobs', { id: newId('j'), kind: 'stage', test_id: s.test.id, status: 'dead', run_at: now(), attempts: 3, last_error: 'boom', created_at: now(), finished_at: now() });
    await insert('jobs', { id: newId('j'), kind: 'system.allocate', test_id: null, status: 'queued', run_at: new Date(Date.now() - 90_000).toISOString(), created_at: now() });
    await openBreaker('apollo');
    const llm = { test_id: s.test.id, run_id: null, playbook: 'research', playbook_hash: 'abc', model: 'm', created_at: now() };
    await insert('llm_calls', { ...llm, id: newId('c'), cost_usd: 0.5, ok: 1 });
    await insert('llm_calls', { ...llm, id: newId('c'), cost_usd: 0, ok: 0 });

    const res = await call('/metrics');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
    const value = (name: string): number => {
      const line = res.text.split('\n').find((l) => l.startsWith(`${name} `) || l === name);
      assert.ok(line, `missing ${name}`);
      return Number(line!.slice(name.length + 1));
    };
    const expected: Record<string, number> = {
      ...{ pivot_queue_depth: 1, pivot_queue_due: 1, pivot_queue_running: 0, pivot_queue_dead: 1, 'pivot_tests{status="active",stage="awaiting_approval"}': 1 },
      ...{ pivot_tests_in_market: 1, pivot_tests_in_market_limit: config.maxInMarket, pivot_circuit_breakers_open: 1, 'pivot_circuit_breaker_open{provider="apollo"}': 1 },
      ...{ 'pivot_effects{status="uncertain"}': 1, pivot_effects_uncertain: 1, pivot_sending_stopped: 0, pivot_sends_today: 1, pivot_sends_daily_cap: config.dailySendCap },
      ...{ pivot_spend_usd_total: 1.25, 'pivot_llm_calls_total{ok="true"}': 1, 'pivot_llm_calls_total{ok="false"}': 1, pivot_llm_cost_usd_total: 0.5, pivot_approvals_pending: 1 },
    };
    for (const [name, v] of Object.entries(expected)) assert.equal(value(name), v, name);
    assert.ok(value('pivot_queue_oldest_due_seconds') >= 89);
    // Every sample line is "name[{labels}] number".
    for (const line of res.text.trim().split('\n')) if (!line.startsWith('#')) assert.match(line, /^[a-z_]+(\{[^}]*\})? -?\d+(\.\d+)?$/, line);

    // The same access rule as /api.
    assert.equal(await code('/metrics', {}, REMOTE), 403);
    assert.equal(await code('/metrics', { headers: { 'x-forwarded-for': '203.0.113.9' } }), 403);
  });
});

describe('effects, the system and the stop switch', () => {
  test('an uncertain effect is flagged with what to check; resolving it lets the owner resume', async () => {
    const s = await seed();
    await run("UPDATE tests SET status = 'paused', stage = 'send', pause_reason = 'It is not known whether it happened' WHERE id = ?", s.test.id);
    await run("UPDATE approvals SET status = 'approved' WHERE id = ?", s.approval.id);
    const e = await uncertainEffect(s.test.id);
    await insert('effects', {
      ...{ id: newId('e'), idempotency_key: 'exa.search:1', kind: 'exa.search', provider: 'exa', test_id: s.test.id, run_id: null, status: 'done', request_json: null },
      ...{ response_json: '{"hits":3}', error: null, cost_usd: 0.01, created_at: new Date(Date.now() - 5000).toISOString(), finished_at: now() },
    });

    const ledger = (await call(`/api/tests/${s.test.id}/effects`)).json.effects;
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0].uncertain, true);
    assert.match(ledger[0].check, /Instantly/);
    assert.deepEqual([ledger[1].uncertain, ledger[1].check], [false, null]);
    assert.equal(ledger[1].response_json, undefined, 'results are not sent to the browser');

    const d = (await call(`/api/tests/${s.test.id}`)).json;
    assert.equal(d.test.needsReason, 'uncertain_effect');
    assert.match(d.waiting, /not known whether/);
    assert.equal(d.effects.filter((x: any) => x.uncertain).length, 1);
    assert.equal((await call('/api/effects')).json.effects.length, 1);
    assert.equal((await call('/api/attention')).json.paused.count, 0, 'listed once, with the unknown outcome');

    // The test cannot be resumed past an unknown outcome.
    assert.equal((await post(`/api/tests/${s.test.id}/resume`)).status, 409);

    const resolve = (body: Record<string, unknown>) => post('/api/effects/resolve', body);
    assert.equal((await resolve({ key: e.idempotency_key, outcome: 'perhaps' })).status, 400);
    assert.equal((await resolve({ key: 'nope', outcome: 'done' })).status, 404);
    assert.equal((await resolve({ key: 'exa.search:1', outcome: 'done' })).status, 409);
    const res = await resolve({ key: e.idempotency_key, outcome: 'done', response: { id: 'camp_1' } });
    assert.deepEqual([res.status, res.json.effect.status], [200, 'done']);
    assert.match(res.json.next, /resume/);
    assert.equal(res.json.test.status, 'paused', 'resolving does not resume the test by itself');
    assert.equal((await one<{ response_json: string }>('SELECT response_json FROM effects WHERE id = ?', e.id))!.response_json, '{"id":"camp_1"}');

    assert.equal((await post(`/api/tests/${s.test.id}/resume`)).json.test.status, 'active');
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status = 'queued'", s.test.id), 1);
  });

  test('the system view reports the queue, dead jobs, breakers, sends and spend; a breaker can be reset', async () => {
    const s = await seed();
    await outMessage(s.test.id);
    const dead = { id: newId('j'), kind: 'stage', test_id: s.test.id, status: 'dead', run_at: now(), attempts: 3, created_at: now(), finished_at: now() };
    await insert('jobs', { ...dead, last_error: 'apollo POST /people: 500' });
    await insert('runs', { id: newId('r'), test_id: s.test.id, job_id: null, stage: 'research', status: 'ok', cost_usd: 0.4, started_at: now(), ended_at: now() });
    await openBreaker('apollo');
    await insert('provider_state', { provider: 'exa', failures: 1, window_started_at: now(), open_until: null, updated_at: now() });

    const { json } = await call('/api/system');
    assert.deepEqual([json.operator, json.queue.dead, json.deadJobs.length], [true, 1, 1]);
    assert.deepEqual([json.deadJobs[0].lastError, json.deadJobs[0].test.slug], ['apollo POST /people: 500', 'invoice-chaser']);
    assert.deepEqual(json.breakers.map((b: any) => [b.provider, b.open]), [['apollo', true], ['exa', false]]);
    assert.deepEqual(json.sends, { today: 1, cap: config.dailySendCap, mode: 'dry_run', live: false });
    assert.deepEqual([json.spend.totalUsd, json.spend.todayUsd], [1.25, 0.4]);
    assert.deepEqual(json.stop, { stopped: false, reason: null });
    assert.equal((await call('/api/system/queue')).json.queue.dead, 1);
    assert.equal((await call('/api/system/jobs/dead')).json.jobs.length, 1);

    const reset = await post('/api/system/breakers/apollo/reset');
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.json.breakers.map((b: any) => b.provider), ['exa']);
    assert.equal((await post('/api/system/breakers/apollo/reset')).status, 404);
  });

  test('the stop switch can be read, set with a reason and cleared, and shows in status and metrics', async () => {
    assert.deepEqual((await call('/api/system/sending')).json, { stopped: false, reason: null });
    const failed = ['Campaign "Vets A" (c_9): instantly POST /campaigns/c_9/pause: 500'];
    pauseResult = { paused: 3, failed };
    const stop = await post('/api/system/sending/stop', { reason: 'Bounces look wrong' });
    assert.equal(stop.status, 200);
    assert.deepEqual(stop.json, { stopped: true, reason: 'Bounces look wrong', campaigns: { paused: 3, failed } });
    assert.equal(pauses.length, 1, 'running campaigns were paused at the provider');
    assert.equal(await sendingStopped(), 'Bounces look wrong');
    assert.equal((await call('/api/status')).json.sendingStopped, 'Bounces look wrong');
    assert.deepEqual((await call('/api/system')).json.stop, { stopped: true, reason: 'Bounces look wrong' });
    assert.match((await call('/metrics')).text, /^pivot_sending_stopped 1$/m);

    const allow = await post('/api/system/sending/allow');
    assert.equal(allow.json.stopped, false);
    assert.match(allow.json.next, /stay paused/);
    assert.equal(await sendingStopped(), null);
    assert.match((await call('/metrics')).text, /^pivot_sending_stopped 0$/m);

    // With no reason given, one is recorded anyway.
    assert.ok((await call('/api/system/sending/stop', { method: 'POST' })).json.reason);
  });

  test('if pausing campaigns fails, the switch is still set and the answer says what to do by hand', async () => {
    pauseResult = new Error('instantly is failing; calls are paused');
    const stop = await post('/api/system/sending/stop', { reason: 'Something is off' });
    assert.deepEqual([stop.status, stop.json.stopped, stop.json.campaigns.paused], [200, true, 0]);
    assert.match(stop.json.campaigns.failed[0], /could not be paused .*by hand/);
    assert.equal(await sendingStopped(), 'Something is off');
  });
});

describe('playbooks', () => {
  const research = async () => (await call('/api/system/playbooks')).json.playbooks.find((p: any) => p.name === 'research');
  const rollback = (body?: unknown, name = 'research') => call(`/api/system/playbooks/${name}/rollback`, { method: 'POST', body });

  test('a pending change is compared with the text in force; a decided one with what was in force then', async () => {
    const shipped = (await call('/api/system/playbooks/research')).json.versions.at(-1).content;
    await savePlaybookVersion('research', '# Research\nVersion two.\n', { note: 'earlier approved change' });
    const payload = { playbook: 'research', reason: 'Fewer, better sources', newContent: '# Research\nVersion three.\n' };
    const a = await requestApproval({ testId: null, kind: 'playbook_change', summary: 'Tighter research', payload });
    const change = async () => (await call(`/api/approvals/${a.id}`)).json.approval.playbookChange;

    const pending = await change();
    assert.equal(pending.before, '# Research\nVersion two.', 'from the database, not the file');
    assert.notEqual(pending.before, shipped);
    assert.equal(pending.after, '# Research\nVersion three.\n');

    const approved = await post(`/api/approvals/${a.id}/approve`);
    assert.equal(approved.status, 200);
    assert.equal(approved.json.approval.playbookChange.before, '# Research\nVersion two.', 'before is what it replaced');
    assert.equal(approved.json.approval.playbookChange.after, '# Research\nVersion three.\n');
    // Still true after yet another version is in force.
    await savePlaybookVersion('research', '# Research\nVersion four.\n');
    assert.equal((await change()).before, '# Research\nVersion two.');
  });

  test('lists every playbook, shows one history with its texts, and rolls back', async () => {
    assert.ok((await call('/api/system/playbooks')).json.playbooks.length >= 5);
    const first = await research();
    assert.deepEqual([first.changes, first.asShipped, first.current.id, first.content], [0, true, 'shipped', undefined], 'the list carries no texts');

    const v2 = await savePlaybookVersion('research', '# Research\nVersion two.\n', { note: 'second' });
    const v3 = await savePlaybookVersion('research', '# Research\nVersion three.\n', { note: 'third' });
    const now2 = await research();
    assert.deepEqual([now2.changes, now2.asShipped, now2.current.id], [2, false, v3.id]);

    const { versions } = (await call('/api/system/playbooks/research')).json;
    assert.deepEqual(versions.map((v: any) => [v.id, v.inForce]), [[v3.id, true], [v2.id, false], ['shipped', false]]);
    assert.deepEqual([versions[0].content, versions[0].note], ['# Research\nVersion three.\n', 'third']);

    // One step back: version two is in force again, as a new version. Nothing is deleted.
    const back = await rollback();
    assert.deepEqual([back.status, back.json.versions.length, back.json.versions[0].content], [200, 4, '# Research\nVersion two.\n']);
    assert.match(back.json.versions[0].note, new RegExp(`rolled back to ${v2.id}`));

    // To a named version, and to the shipped file.
    assert.equal((await rollback({ to: v3.id })).json.versions[0].content, '# Research\nVersion three.\n');
    const toShipped = (await rollback({ to: 'shipped' })).json.versions;
    assert.equal(toShipped[0].content, toShipped.at(-1).content);
    assert.equal((await research()).asShipped, true);

    assert.equal((await rollback({ to: 'pb_missing' })).status, 409);
    assert.equal((await rollback(undefined, 'screen')).status, 409, 'nothing earlier to go back to');
    assert.equal(await code('/api/system/playbooks/no-such-playbook'), 404);
    assert.equal((await rollback(undefined, '..%2Fpackage')).status, 404);
    assert.equal((await rollback({ to: 7 })).status, 400);
  });

  test('a workspace token cannot read or roll back playbooks', async () => {
    const a = await tokenFor('ws_acme', 'acme');
    await savePlaybookVersion('research', '# changed\n');
    assert.equal(await code('/api/system/playbooks', { headers: a }, REMOTE), 403);
    assert.equal(await code('/api/system/playbooks/research', { headers: a }, REMOTE), 403);
    assert.equal((await post('/api/system/playbooks/research/rollback', {}, a, REMOTE)).status, 403);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM playbook_versions'), 1);
  });
});

describe('data requests', () => {
  /** Ada is a prospect in two tests of one workspace, wrote back, signed up, and exists in another workspace too. */
  async function ada() {
    await ensureWorkspace('ws_other');
    const s = await seed();
    const second = await seed({ slug: 'second-test', idea: 'Second' });
    const elsewhere = await seed({ workspaceId: 'ws_other', slug: 'elsewhere', idea: 'Elsewhere' });
    for (const t of [s, second, elsewhere]) {
      const p = (await one<{ id: string }>("SELECT id FROM prospects WHERE test_id = ? AND email = 'ada@studio0.example'", t.test.id))!;
      const reply = { prospect_id: p.id, direction: 'in', status: 'received', classification: 'positive', subject: 'Re: Subject 0', sent_at: null };
      await outMessage(t.test.id, { ...reply, body: 'Yes please, call me on 555 0100. Ada', external_id: `reply-${t.test.id}` });
      const event = { test_id: t.test.id, created_at: now() };
      await insert('events', { ...event, id: newId('e'), kind: 'signup', data_json: JSON.stringify({ email: 'Ada@Studio0.example', answer: 'I want this' }) });
      await insert('events', { ...event, id: newId('e'), kind: 'signup', data_json: JSON.stringify({ email: 'nada@studio0.example.org' }) });
      await insert('events', { ...event, id: newId('e'), kind: 'link_click', prospect_id: p.id });
    }
    return { s, second, elsewhere };
  }
  const forget = (email: unknown, headers?: Record<string, string>, env?: object) => post('/api/people/forget', { email }, headers, env);
  const n = (sql: string, ...params: string[]) => count(`SELECT COUNT(*)::int AS n FROM ${sql}`, ...params);

  test('suppress puts an address on the never-contact list of this workspace only', async () => {
    const first = await post('/api/people/suppress', { email: '  Ada@Studio0.Example ', reason: 'unsubscribe' });
    assert.deepEqual([first.status, first.json], [200, { added: true }]);
    assert.deepEqual(await one('SELECT workspace_id, email, reason FROM suppression'), { workspace_id: 'ws_default', email: 'ada@studio0.example', reason: 'unsubscribe' });
    assert.deepEqual((await post('/api/people/suppress', { email: 'ada@studio0.example' })).json, { added: false });
    const bad = [{}, { email: 'not an address' }, { email: 'a@b' }, { email: 7 }, { email: 'a@b.example', reason: 'because' }, { email: 'a@b.example, c@d.example' }];
    for (const body of bad) assert.equal((await post('/api/people/suppress', body)).status, 400, JSON.stringify(body));
    assert.equal(await n('suppression'), 1);
  });

  test('forget suppresses the address and removes the person, keeping rows and counts, in this workspace only', async () => {
    const { s, second, elsewhere } = await ada();
    const metricsBefore = (await call(`/api/tests/${s.test.id}`)).json.metrics;

    const res = await forget('ADA@studio0.example');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { prospects: 2, repliesRemoved: 2, sentRemoved: 2, signupsRemoved: 2, suppressed: true });
    assert.ok(!res.text.toLowerCase().includes('ada@'), 'the answer is counts only');

    for (const t of [s, second]) {
      const rows = await all<Record<string, unknown>>('SELECT * FROM prospects WHERE test_id = ? ORDER BY source_id', t.test.id);
      assert.equal(rows.length, 3, 'the row is kept');
      const gone = rows[0];
      assert.deepEqual(fields(gone, 'name', 'first_name', 'email', 'linkedin_url', 'title', 'raw_json'), {
        ...{ name: null, first_name: null, email: null, linkedin_url: null, title: null, raw_json: null },
      });
      assert.deepEqual([gone.status, gone.company], ['queued', 'Studio 0'], 'its status is kept');
      assert.deepEqual([rows[1].name, rows[1].email], ['Ben Cruz', 'ben@studio1.example'], 'other people are untouched');

      const theirs = await all<Record<string, string | null>>(
        'SELECT direction, body, subject, status, classification FROM messages WHERE prospect_id = ? ORDER BY direction',
        gone.id as string,
      );
      assert.deepEqual(
        theirs.map((m) => [m.direction, m.body, m.subject, m.status, m.classification]),
        [['in', '[removed]', '[removed]', 'received', 'positive'], ['out', '[removed]', '[removed]', 'held', null]],
        'the text is removed; status and classification stay, so counts stay true',
      );
      assert.equal(await n("messages WHERE test_id = ? AND body <> '[removed]'", t.test.id), 2, "other people's messages are untouched");
      assert.equal(await n("events WHERE test_id = ? AND kind = 'signup'", t.test.id), 1, 'only their sign-up is deleted; a similar address is not');
      assert.equal(await n("events WHERE test_id = ? AND kind = 'link_click'", t.test.id), 1);
    }
    const ids = [s.test.id, second.test.id];
    const whole = JSON.stringify(await Promise.all(['prospects', 'messages', 'events'].map((t) => all(`SELECT * FROM ${t} WHERE test_id IN (?, ?)`, ...ids)))).toLowerCase();
    assert.ok(!whole.includes('"ada@studio0.example"') && !whole.includes('ada park') && !whole.includes('555 0100'), 'nothing of the person is left in these tests');

    // Counts the test is judged on did not change, except the sign-up that was theirs.
    const metricsAfter = (await call(`/api/tests/${s.test.id}`)).json.metrics;
    assert.deepEqual({ ...metricsAfter, signups: 0, byVariant: 0 }, { ...metricsBefore, signups: 0, byVariant: 0 });
    assert.equal(metricsAfter.signups, metricsBefore.signups - 1);

    // The other workspace still has its own record of that person, and its own list.
    assert.equal(await n("prospects WHERE test_id = ? AND email = 'ada@studio0.example'", elsewhere.test.id), 1);
    assert.equal(await n("messages WHERE test_id = ? AND body = '[removed]'", elsewhere.test.id), 0);
    assert.equal(await n("events WHERE test_id = ? AND kind = 'signup'", elsewhere.test.id), 2);
    assert.deepEqual(await all('SELECT workspace_id, email, reason FROM suppression'), [{ workspace_id: 'ws_default', email: 'ada@studio0.example', reason: 'manual' }]);

    // Asking again changes nothing and says so.
    assert.deepEqual((await forget('ada@studio0.example')).json, { prospects: 0, repliesRemoved: 0, sentRemoved: 0, signupsRemoved: 0, suppressed: false });
    for (const email of ['nope', '%@%.%']) assert.equal((await forget(email)).status, 400);
  });

  test('a workspace token forgets only within its own workspace', async () => {
    const { s, elsewhere } = await ada();
    const res = await forget('ada@studio0.example', await tokenFor('ws_other', 'other'), REMOTE);
    assert.deepEqual(res.json, { prospects: 1, repliesRemoved: 1, sentRemoved: 1, signupsRemoved: 1, suppressed: true });
    assert.equal(await n('prospects WHERE test_id = ? AND email IS NULL', elsewhere.test.id), 1);
    assert.equal(await n("prospects WHERE test_id = ? AND email = 'ada@studio0.example'", s.test.id), 1, 'the default workspace is untouched');
    assert.deepEqual(await one('SELECT workspace_id FROM suppression'), { workspace_id: 'ws_other' });
  });
});

describe('graduation and custom domains', () => {
  test('graduating writes the company folder and says where; a second time is refused', async () => {
    const s = await seed();
    const dir = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
    const root = config.root;
    (config as { root: string }).root = dir;
    try {
      const res = await post(`/api/tests/${s.test.id}/graduate`);
      assert.equal(res.status, 200);
      assert.equal(res.json.dir, join(dir, 'companies', 'invoice-chaser'));
      assert.ok(res.json.files.includes('README.md'));
      assert.ok(existsSync(join(res.json.dir, 'private', 'contacts.csv')));
      const again = await post(`/api/tests/${s.test.id}/graduate`);
      assert.equal(again.status, 409);
      assert.match(again.json.error, /already exists/);
    } finally {
      (config as { root: string }).root = root;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a domain is attached as pending and only an explicit call makes it active', async () => {
    const s = await seed();
    const other = await seed({ slug: 'other-test', idea: 'Other' });
    const attach = (testId: string, hostname: unknown) => post(`/api/tests/${testId}/domains`, { hostname });
    const bad = ['', 'https://www.acme-co.com', 'acme-co.com/path', 'acme-co.com:8080', 'localhost', 'nodots', '10.0.0.1', '-bad.com', 'a..b.com', 'x.local'];
    for (const hostname of [...bad, new URL(config.publicBaseUrl).hostname, 7]) assert.equal((await attach(s.test.id, hostname)).status, 400, String(hostname));
    const made = await attach(s.test.id, '  WWW.Acme-Co.com. ');
    assert.deepEqual([made.status, made.json.domain.hostname, made.json.domain.status], [201, 'www.acme-co.com', 'pending']);
    // Attaching again is harmless; attaching to another test is refused.
    assert.equal((await attach(s.test.id, 'www.acme-co.com')).status, 201);
    assert.equal((await attach(other.test.id, 'www.acme-co.com')).status, 409);
    assert.equal((await post(`/api/tests/${other.test.id}/domains/www.acme-co.com/activate`)).status, 404);
    assert.equal((await one<{ status: string }>("SELECT status FROM domains WHERE hostname = 'www.acme-co.com'"))!.status, 'pending');

    assert.equal((await post(`/api/tests/${s.test.id}/domains/www.acme-co.com/activate`)).json.domain.status, 'active');
    assert.deepEqual((await call(`/api/tests/${s.test.id}/domains`)).json.domains.map((d: any) => [d.hostname, d.status]), [['www.acme-co.com', 'active']]);
    assert.equal((await call(`/api/tests/${s.test.id}`)).json.domains.length, 1);

    assert.equal(await code(`/api/tests/${s.test.id}/domains/www.acme-co.com`, { method: 'DELETE' }), 200);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM domains'), 0);
    assert.deepEqual(cleanHostname('Shop.Example-Co.io'), { hostname: 'shop.example-co.io' });
  });
});

describe('signal in plain words', () => {
  test('explains the score from the counts', () => {
    const cases: [number, number, number, string][] = [
      [25, 5, 1, '6 positive responses out of 25 sent; cautiously at least 11%.'],
      [40, 1, 0, '1 positive response out of 40 sent; cautiously at least 0.4%.'],
      [30, 0, 0, 'No positive responses out of 30 sent.'],
    ];
    for (const [sent, positive, signups, text] of cases) assert.equal(explainSignal({ sent, positive, signups }).text, text);
    const none = explainSignal({ sent: 0, positive: 0, signups: 0 });
    assert.equal(none.lower, null);
    assert.match(none.text, /No email has been sent/);
  });
});

describe('what each process serves', () => {
  test('unknown API paths are JSON 404s, and the UI shell never needs the token', async () => {
    const miss = await call('/api/nope');
    assert.deepEqual([miss.status, miss.json.error], [404, 'Not found']);
    await withOwnerToken(async () => {
      const ui = await call('/approvals', {}, REMOTE);
      assert.ok([200, 503].includes(ui.status), `got ${ui.status}`);
      assert.equal(ui.headers.get('x-frame-options'), 'DENY');
    });
    assert.equal(await code('/assets/missing.js'), 404);
    assert.equal(await code('/..%2f..%2fpackage.json'), 404);
  });

  test('`pivot api` does not serve the public routes; `pivot serve` does', async () => {
    await seed();
    const page = '/p/invoice-chaser-ws-default';
    const ua = { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' };
    const apiOnly = createApp({ mode: 'api' });
    const viaApi = await call(page, { app: apiOnly, headers: ua });
    assert.ok(!viaApi.text.includes('Get paid sooner'), 'the landing page is not served by the API process');
    assert.equal(viaApi.headers.get('x-frame-options'), 'DENY', 'it fell through to the dashboard shell');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM events'), 0);
    assert.equal(await code('/api/status', { app: apiOnly }), 200);
    assert.equal((await call('/healthz', { app: apiOnly })).json.role, 'api');

    const viaServe = await call(page, { headers: ua });
    assert.equal(viaServe.status, 200);
    assert.match(viaServe.text, /Get paid sooner/);
  });

  test('`pivot public` exposes no /api, no metrics and no dashboard, but answers health checks', async () => {
    const edge = createPublicEdgeApp();
    for (const path of ['/api', '/api/status', '/api/tests', '/api/system', '/metrics', '/', '/approvals', '/assets/index.js']) {
      const res = await call(path, { app: edge });
      assert.deepEqual([res.status, res.json], [404, null], path);
    }
    assert.equal(await code('/api/tests', { app: edge, method: 'POST', body: { idea: 'x' } }), 404);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 0);
    const h = await call('/healthz', { app: edge }, REMOTE);
    assert.deepEqual([h.status, h.json.role], [200, 'public']);
    assert.equal(await code('/readyz', { app: edge }, REMOTE), 200);

    // The landing page is served there.
    await seed();
    const page = await call('/p/invoice-chaser-ws-default', { app: edge, headers: { 'user-agent': BROWSER } }, REMOTE);
    assert.equal(page.status, 200);
    assert.match(page.text, /Get paid sooner/);
  });

  test("a request addressed to a test's own domain never reaches /api, /metrics or the dashboard", async () => {
    const s = await seed();
    await insert('domains', { hostname: 'www.acme-co.com', test_id: s.test.id, status: 'active', created_at: now() });
    await insert('domains', { hostname: 'pending.acme-co.com', test_id: s.test.id, status: 'pending', created_at: now() });
    await withOwnerToken(async () => {
      const apps = { serve: app, api: createApp({ mode: 'api' }), public: createPublicEdgeApp() };
      for (const [name, target] of Object.entries(apps)) {
        for (const host of ['www.acme-co.com', 'WWW.ACME-CO.COM:4747', 'www.acme-co.com.']) {
          for (const path of ['/api/status', '/api/tests', '/api/system', '/metrics', '/approvals', '/healthz', '/readyz', '/assets/index.js']) {
            const res = await call(path, { app: target, headers: { ...OWNER_AUTH, host, 'user-agent': BROWSER } }, REMOTE);
            assert.equal(res.status, 404, `${name} ${host} ${path}`);
            assert.equal(res.json, null, `${name} ${host} ${path} leaked JSON`);
          }
          assert.equal(await code('/api/tests', { app: target, method: 'POST', body: { idea: 'x' }, headers: { ...OWNER_AUTH, host } }, REMOTE), 404, `${name} ${host} POST`);
        }
        // A proxy that names the domain in X-Forwarded-Host is treated the same.
        const viaProxy = { ...OWNER_AUTH, host: 'localhost:4747', 'x-forwarded-host': 'www.acme-co.com' };
        assert.equal(await code('/api/status', { app: target, headers: viaProxy }), 404, `${name} via proxy`);
      }
      assert.equal(await count("SELECT COUNT(*)::int AS n FROM tests WHERE idea = 'x'"), 0);

      // The domain serves the test's page at its root, in serve and on the public edge; the API process serves nothing.
      const root = (target: typeof app) => call('/', { app: target, headers: { host: 'www.acme-co.com', 'user-agent': BROWSER } }, REMOTE);
      for (const name of ['serve', 'public'] as const) {
        const page = await root(apps[name]);
        assert.equal(page.status, 200, name);
        assert.match(page.text, /Get paid sooner/);
      }
      assert.equal((await root(apps.api)).status, 404);

      // A domain that is only pending is no one's yet: the normal rules apply.
      for (const host of ['pending.acme-co.com', 'pivot.example.com']) assert.equal(await code('/api/status', { headers: { ...OWNER_AUTH, host } }, REMOTE), 200, host);
    });
  });
});

describe('sending mailboxes', () => {
  const mailbox = (email: string, over: Record<string, unknown> = {}) =>
    insert('sending_identities', {
      ...{ id: newId('si'), workspace_id: 'ws_default', provider: 'instantly', email, domain: email.split('@')[1], status: 'ready', daily_limit: 20 },
      ...{ warmup_score: 92, created_at: now(), ...over },
    });
  const assign = (testId: string, body: Record<string, unknown> = {}) => post(`/api/tests/${testId}/sender`, body);

  test('list, sync, assign, release and retire; the test and its approval say where it sends from', async () => {
    const s = await seed();
    let synced = 0;
    const real = deps.syncIdentities;
    deps.syncIdentities = async () => {
      synced++;
      await mailbox('ops@idea-one.test');
      await mailbox('ops@idea-two.test', { status: 'warming', warmup_score: 41 });
      return { added: ['ops@idea-one.test', 'ops@idea-two.test'], updated: 0, missing: [], ready: 1 };
    };
    try {
      const empty = await call('/api/senders');
      assert.deepEqual([empty.status, empty.json.mailboxes, empty.json.rules.sharedSender], [200, [], 'refuse']);
      const sync = await post('/api/senders/sync');
      assert.deepEqual([sync.status, synced, sync.json.mailboxes.length], [200, 1, 2]);
    } finally {
      deps.syncIdentities = real;
    }

    const before = (await call(`/api/tests/${s.test.id}`)).json;
    assert.equal(before.sendsFrom.sender, null);
    assert.match(before.sendsFrom.problem, /No sending mailbox/);

    const warm = await assign(s.test.id, { email: 'ops@idea-two.test' });
    assert.equal(warm.status, 409);
    assert.match(warm.json.error, /warming/);
    const ok = await assign(s.test.id);
    assert.deepEqual([ok.status, ok.json.mailbox.email, ok.json.sendsFrom.sender.email], [200, 'ops@idea-one.test', 'ops@idea-one.test']);

    const listed = (await call('/api/senders')).json.mailboxes.find((m: { email: string }) => m.email === 'ops@idea-one.test');
    assert.deepEqual([listed.heldBy.slug, listed.sentToday], [s.test.slug, 0]);

    // A second test cannot have the same domain.
    const other = await seed({ slug: 'second-idea' });
    const taken = await assign(other.test.id, { email: 'ops@idea-one.test' });
    assert.equal(taken.status, 409);
    assert.match(taken.json.error, /held by the test invoice-chaser/);

    // The approval shows what the test holds now; one filed with a mailbox names it.
    const a = (await call(`/api/approvals/${s.approval.id}`)).json.approval;
    assert.deepEqual([a.batch.sender, a.batch.senderNow], [null, 'ops@idea-one.test']);
    const sender = { email: 'ops@idea-one.test', domain: 'idea-one.test', identityId: null, shared: false };
    const named = await requestApproval({ testId: other.test.id, kind: 'send_batch', summary: 'x', payload: { messageIds: [], variantIds: [], pageId: null, sender } });
    assert.equal((await call(`/api/approvals/${named.id}`)).json.approval.batch.sender.email, 'ops@idea-one.test');
    assert.equal((await call(`/api/tests/${other.test.id}`)).json.approvals[0].sender.email, 'ops@idea-one.test');

    const released = await call(`/api/tests/${s.test.id}/sender`, { method: 'DELETE' });
    assert.deepEqual([released.status, released.json.released], [200, true]);
    assert.equal(released.json.cooldownUntil, null, 'it sent nothing, so the domain is free at once');
    assert.equal((await assign(other.test.id)).status, 200);

    const retired = await post('/api/senders/retire', { email: 'ops@idea-one.test', reason: 'burned' });
    assert.deepEqual([retired.status, retired.json.retired.status], [200, 'retired']);
    assert.equal((await call(`/api/tests/${other.test.id}`)).json.sendsFrom.sender, null, 'the test that held it has none now');
    assert.equal((await post('/api/senders/retire', { email: 'nobody@nowhere.test' })).status, 404);
  });

  test('syncing reads the provider and so is for the operator only', async () => {
    assert.equal((await post('/api/senders/sync', {}, await tokenFor('ws_other', 'other'), REMOTE)).status, 403);
  });
});
