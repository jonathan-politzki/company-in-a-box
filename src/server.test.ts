import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToken, ensureWorkspace } from './auth';
import { config } from './config';
import { sendingStopped } from './control';
import { all, closeDb, count, insert, newId, now, one, run } from './db';
import { requestApproval } from './gate';
import { savePlaybookVersion } from './playbooks';
import { cleanHostname, createApp, createPublicEdgeApp, deps, explainSignal, MAX_BULK_IDEAS } from './server';
import type { Message } from './types';

assert.equal(config.isTest, true, 'run with PIVOT_ENV=test');

const app = createApp();

/** What @hono/node-server passes as env: the socket the request arrived on. */
const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
const LOCAL = from('127.0.0.1');
const REMOTE = from('203.0.113.9');
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

type Init = { method?: string; body?: unknown; headers?: Record<string, string>; app?: { request: typeof app.request } };

async function call(path: string, init: Init = {}, env: object = LOCAL) {
  const headers: Record<string, string> = { host: 'localhost:4747', ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const res = await (init.app ?? app).request(
    `http://localhost:4747${path}`,
    { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) },
    env,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

const TABLES = ['test_senders', 'sender_releases', 'sending_identities', 'playbook_versions', 'events', 'messages', 'approvals', 'learnings', 'effects', 'llm_calls', 'runs', 'jobs', 'variants', 'pages', 'domains', 'prospects', 'research_notes', 'hypotheses', 'tests', 'suppression', 'api_tokens', 'provider_state', 'settings'];
async function wipe() {
  for (const t of TABLES) await run(`DELETE FROM ${t}`);
  await run("DELETE FROM workspaces WHERE id <> 'ws_default'");
}

const outMessage = (testId: string, over: Record<string, unknown> = {}) =>
  insert('messages', { id: newId('m'), test_id: testId, variant_id: null, prospect_id: null, direction: 'out', channel: 'email', subject: 's', body: 'b', status: 'sent', classification: null, external_id: null, error: null, sent_at: now(), created_at: now(), ...over });

/** One test, mid-flight: a hypothesis, a page, two variants, three prospects, a held batch waiting for approval. */
async function seed(opts: { workspaceId?: string; slug?: string; idea?: string } = {}) {
  const t = now();
  const workspaceId = opts.workspaceId ?? 'ws_default';
  const slug = opts.slug ?? 'invoice-chaser';
  const testRow = await insert('tests', {
    id: newId('t'),
    workspace_id: workspaceId,
    slug,
    idea: opts.idea ?? 'Chase overdue invoices for small agencies',
    status: 'active',
    stage: 'awaiting_approval',
    cycle: 0,
    budget_usd: 5,
    spent_usd: 1.25,
    desk_score: 72,
    desk_score_reason: 'Clear buyer, crowded space.',
    created_at: t,
    updated_at: t,
  });
  const hypId = newId('h');
  await insert('hypotheses', {
    id: hypId,
    test_id: testRow.id,
    parent_id: null,
    version: 1,
    status: 'active',
    icp_json: JSON.stringify({ summary: 'Owners of 5-30 person agencies', titles: ['Founder'], seniorities: ['founder'], industries: ['marketing'], companySizes: ['5,30'], locations: ['United States'], keywords: [] }),
    pain: 'Invoices go unpaid for 60 days',
    offer: 'An agent that chases them',
    angles_json: JSON.stringify([{ name: 'cash', pitch: 'Get paid 20 days sooner.' }]),
    success_criteria: '3 positive replies in 30 sends',
    kill_criteria: '0 positive replies in 30 sends',
    rationale: 'First guess.',
    created_at: t,
  });
  await insert('research_notes', { id: newId('n'), test_id: testRow.id, hypothesis_id: null, kind: 'pain', claim: 'Agencies wait 45 days on average', source_url: 'https://example.com/report', source_title: 'Report', confidence: 'sourced', created_at: t });
  await insert('research_notes', { id: newId('n'), test_id: testRow.id, hypothesis_id: null, kind: 'buyer', claim: 'Founders do the chasing themselves', source_url: null, source_title: null, confidence: 'guess', created_at: t });
  const pageId = newId('pg');
  await insert('pages', { id: pageId, test_id: testRow.id, hypothesis_id: hypId, slug: `${slug}-${workspaceId.replace(/_/g, "-")}`, title: 'Get paid sooner', html: '<!doctype html><h1>Get paid sooner</h1>', status: 'live', created_at: t });

  const variantIds: string[] = [];
  for (const label of ['A', 'B']) {
    const id = newId('v');
    await insert('variants', { id, test_id: testRow.id, hypothesis_id: hypId, label, angle: `angle ${label}`, subject: `Subject ${label}`, body: 'Hi {{first_name}}', status: 'draft', created_at: t });
    variantIds.push(id);
  }
  const messageIds: string[] = [];
  let i = 0;
  for (const name of ['Ada Park', 'Ben Cruz', 'Cy Diaz']) {
    const first = name.split(' ')[0];
    const pid = newId('p');
    await insert('prospects', { id: pid, test_id: testRow.id, hypothesis_id: hypId, name, first_name: first, title: 'Founder', company: `Studio ${i}`, domain: `studio${i}.example`, email: `${first.toLowerCase()}@studio${i}.example`, linkedin_url: null, country: 'United States', source: 'manual', source_id: String(i), status: 'queued', raw_json: '{"secret":"raw"}', created_at: t });
    const mid = newId('m');
    await outMessage(testRow.id, { id: mid, variant_id: variantIds[i % 2], prospect_id: pid, subject: `Subject ${i}`, body: `Hi ${first},\n\nFull body ${i}.`, status: 'held', sent_at: null, created_at: `${t.slice(0, -1)}${i}Z` });
    messageIds.push(mid);
    i++;
  }
  const approval = await requestApproval({ testId: testRow.id, kind: 'send_batch', summary: 'Send 3 emails across 2 variants', payload: { messageIds, variantIds, pageId } });
  return { test: testRow as { id: string; slug: string }, approval, messageIds, variantIds, pageId };
}

const uncertainEffect = (testId: string | null, key = `instantly.campaign.create:${testId}:A`) =>
  insert('effects', { id: newId('e'), idempotency_key: key, kind: 'instantly.campaign.create', provider: 'instantly', test_id: testId, run_id: null, status: 'uncertain', request_json: '{"name":"Campaign A"}', response_json: null, error: 'timed out', cost_usd: 0, created_at: now(), finished_at: now() });

// Nothing in these tests reaches a sending provider: pausing campaigns is a fake that records it was asked.
const pauses: number[] = [];
let pauseResult: { paused: number; failed: string[] } | Error = { paused: 0, failed: [] };
deps.pauseActiveCampaigns = async () => {
  pauses.push(Date.now());
  if (pauseResult instanceof Error) throw pauseResult;
  return pauseResult;
};

beforeEach(async () => {
  await wipe();
  pauses.length = 0;
  pauseResult = { paused: 0, failed: [] };
});
after(closeDb);

describe('tests: create, list, detail', () => {
  test('creates a test from an idea with an optional budget, queues its first stage, then lists it', async () => {
    const made = await call('/api/tests', { method: 'POST', body: { idea: '  A CRM for dog walkers  ', budgetUsd: 12 } });
    assert.equal(made.status, 201);
    assert.equal(made.json.test.idea, 'A CRM for dog walkers');
    assert.equal(made.json.test.budget_usd, 12);
    assert.equal(made.json.test.stage, 'research');
    assert.equal(made.json.test.workspace_id, 'ws_default');
    assert.ok(made.json.test.nextRunAt, 'the open job says when it runs next');

    const dflt = await call('/api/tests', { method: 'POST', body: { idea: 'Second idea' } });
    assert.equal(dflt.json.test.budget_usd, config.testBudgetUsd);

    const list = await call('/api/tests');
    assert.equal(list.status, 200);
    assert.equal(list.json.tests.length, 2);
    assert.equal(list.json.total, 2);
    assert.equal(list.json.totals.ideas, 2);
    const row = list.json.tests.find((t: any) => t.id === made.json.test.id);
    assert.equal(row.metrics.sent, 0);
    assert.equal(row.waitingOnYou, false);
    assert.equal(row.metrics.byVariant, undefined);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE kind = 'stage' AND status = 'queued'"), 2);
  });

  test('refuses an empty idea, a bad budget and a body that is not JSON', async () => {
    assert.equal((await call('/api/tests', { method: 'POST', body: { idea: '   ' } })).status, 400);
    assert.equal((await call('/api/tests', { method: 'POST', body: { idea: 'x', budgetUsd: -3 } })).status, 400);
    assert.equal((await call('/api/tests', { method: 'POST', body: { idea: 'x', budgetUsd: 'lots' } })).status, 400);
    const raw = await app.request('http://localhost:4747/api/tests', { method: 'POST', headers: { host: 'localhost:4747' }, body: '{nope' }, LOCAL);
    assert.equal(raw.status, 400);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 0);
  });

  test('bulk create starts one test per idea, skips blanks and repeats, and caps the count', async () => {
    const res = await call('/api/tests/bulk', { method: 'POST', body: { ideas: ['Idea one', '  ', 'Idea two', 'idea ONE', 'Idea three'], budgetUsd: 3 } });
    assert.equal(res.status, 201);
    assert.equal(res.json.created, 3);
    assert.equal(res.json.skipped, 2);
    assert.deepEqual(res.json.tests.map((t: any) => t.idea), ['Idea one', 'Idea two', 'Idea three']);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests WHERE budget_usd = 3'), 3);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE kind = 'stage'"), 3);

    const tooMany = await call('/api/tests/bulk', { method: 'POST', body: { ideas: Array.from({ length: MAX_BULK_IDEAS + 1 }, (_, i) => `Idea number ${i}`) } });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.json.error, new RegExp(`at most ${MAX_BULK_IDEAS}`));
    assert.equal((await call('/api/tests/bulk', { method: 'POST', body: { ideas: 'one idea' } })).status, 400);
    assert.equal((await call('/api/tests/bulk', { method: 'POST', body: { ideas: ['ok', 7] } })).status, 400);
    assert.equal((await call('/api/tests/bulk', { method: 'POST', body: { ideas: ['', ' '] } })).status, 400);
    assert.equal((await call('/api/tests/bulk', { method: 'POST', body: { ideas: ['x'.repeat(4001)] } })).status, 400);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 3, 'a refused list starts nothing');
  });

  test('lists headline metrics and whether the test is waiting on the person', async () => {
    const s = await seed();
    await outMessage(s.test.id, { variant_id: s.variantIds[0] });
    await insert('events', { id: newId('e'), test_id: s.test.id, kind: 'signup', page_id: s.pageId, variant_id: null, prospect_id: null, message_id: null, data_json: '{"email":"x@y.example"}', created_at: now() });
    const { json } = await call('/api/tests');
    const row = json.tests[0];
    assert.equal(row.metrics.sent, 1);
    assert.equal(row.metrics.signups, 1);
    assert.equal(row.metrics.prospects, 3);
    assert.equal(row.waitingOnYou, true);
    assert.equal(row.needsMe, true);
    assert.equal(row.needsReason, 'approval');
    assert.equal(row.pendingApprovals, 1);
    assert.equal(row.icpSummary, 'Owners of 5-30 person agencies');
    assert.equal(json.totals.needsMe, 1);
    assert.equal((await call('/api/tests?status=nope')).status, 400);
    assert.equal((await call('/api/tests?sort=nope')).status, 400);
  });

  test('returns one test in full, by id or slug, with its scores, its job and why it is waiting', async () => {
    const s = await seed();
    for (let i = 0; i < 25; i++) await outMessage(s.test.id, { variant_id: s.variantIds[0] });
    for (let i = 0; i < 6; i++) await outMessage(s.test.id, { direction: 'in', status: 'received', classification: 'positive', sent_at: null, external_id: `r${i}` });
    const byId = await call(`/api/tests/${s.test.id}`);
    const bySlug = await call('/api/tests/invoice-chaser');
    assert.equal(byId.status, 200);
    assert.equal(bySlug.json.test.id, s.test.id);
    const d = byId.json;
    assert.equal(d.hypotheses.length, 1);
    assert.equal(d.hypotheses[0].icp.summary, 'Owners of 5-30 person agencies');
    assert.equal(d.hypotheses[0].angles[0].name, 'cash');
    assert.deepEqual(d.notes.map((n: any) => n.confidence).sort(), ['guess', 'sourced']);
    assert.equal(d.page.url, `${config.publicBaseUrl}/p/invoice-chaser-ws-default`);
    assert.equal(d.page.html, undefined, 'page HTML is not part of the polled detail');
    assert.equal(d.prospects.length, 3);
    assert.equal(d.prospects[0].raw_json, undefined);
    assert.equal(d.variants.length, 2);
    assert.equal(d.variants[0].metrics.variantId, d.variants[0].id);
    assert.equal(d.messages.filter((m: any) => m.status === 'held').length, 3);
    assert.equal(d.messages.find((m: any) => m.status === 'held').prospect.company.startsWith('Studio'), true);
    assert.equal(d.events.signups, 0);
    assert.deepEqual(d.runs, []);
    assert.equal(d.approvals.length, 1);
    assert.equal(d.approvals[0].messageCount, 3);
    assert.equal(d.test.waitingOnYou, true);
    assert.ok(!byId.text.includes('"secret"'));

    assert.equal(d.portfolio.deskScore, 72);
    assert.equal(d.portfolio.deskScoreReason, 'Clear buyer, crowded space.');
    assert.equal(d.portfolio.signal.text, '6 positive responses out of 25 sent; cautiously at least 11%.');
    assert.equal(d.portfolio.takeoffAt, null);
    assert.equal(d.job, null, 'nothing is queued while it waits for approval');
    assert.match(d.waiting, /your decision/);
    assert.deepEqual(d.effects, []);
    assert.deepEqual(d.domains, []);

    const page = await call(`/api/tests/${s.test.id}/page`);
    assert.match(page.json.html, /Get paid sooner/);
    assert.equal((await call('/api/tests/nope')).status, 404);
  });

  test('the detail shows the open job: when it runs next and which attempt', async () => {
    const made = (await call('/api/tests', { method: 'POST', body: { idea: 'Queued idea' } })).json.test;
    const later = new Date(Date.now() + 3600_000).toISOString();
    await run("UPDATE jobs SET run_at = ?, attempts = 1, last_error = 'exa GET /search: 503' WHERE test_id = ?", later, made.id);
    const d = (await call(`/api/tests/${made.id}`)).json;
    assert.equal(d.job.status, 'queued');
    assert.equal(d.job.runAt, later);
    assert.equal(d.job.attempts, 1);
    assert.match(d.waiting, /last attempt failed .*503/);
    assert.equal(d.test.nextRunAt, later);
  });

  test('pause, resume with more budget, add budget, conclude', async () => {
    const s = await seed();
    const paused = await call(`/api/tests/${s.test.id}/pause`, { method: 'POST', body: { reason: 'Thinking' } });
    assert.equal(paused.json.test.status, 'paused');
    assert.equal(paused.json.test.pause_reason, 'Thinking');

    const resumed = await call(`/api/tests/${s.test.id}/resume`, { method: 'POST', body: { addBudgetUsd: 2.5 } });
    assert.equal(resumed.json.test.status, 'active');
    assert.equal(resumed.json.test.budget_usd, 7.5);

    const more = await call(`/api/tests/${s.test.id}/budget`, { method: 'POST', body: { addBudgetUsd: 1 } });
    assert.equal(more.json.test.budget_usd, 8.5);
    assert.equal(more.json.test.status, 'active');

    assert.equal((await call(`/api/tests/${s.test.id}/conclude`, { method: 'POST', body: { verdict: 'maybe', reason: 'x' } })).status, 400);
    assert.equal((await call(`/api/tests/${s.test.id}/conclude`, { method: 'POST', body: { verdict: 'no_pull' } })).status, 400);
    const done = await call(`/api/tests/${s.test.id}/conclude`, { method: 'POST', body: { verdict: 'no_pull', reason: 'Nobody cared' } });
    assert.equal(done.json.test.status, 'concluded');
    assert.equal(done.json.test.verdict, 'no_pull');
    assert.equal(done.json.test.verdict_reason, 'Nobody cared');

    // Concluding leaves nothing waiting to be sent.
    assert.equal(done.json.test.waitingOnYou, false);
    for (const id of s.messageIds) assert.equal((await one<Message>('SELECT * FROM messages WHERE id = ?', id))!.status, 'cancelled');
    assert.equal((await call(`/api/tests/${s.test.id}/pause`, { method: 'POST' })).status, 409);
    assert.equal((await call(`/api/tests/${s.test.id}/resume`, { method: 'POST' })).status, 409);
  });

  test('run now queues the job for a worker and runs nothing itself; it refuses while approval is pending', async () => {
    const s = await seed();
    const waiting = await call(`/api/tests/${s.test.id}/run`, { method: 'POST' });
    assert.equal(waiting.status, 409);
    assert.match(waiting.json.error, /approval/);

    const made = (await call('/api/tests', { method: 'POST', body: { idea: 'Run me now' } })).json.test;
    const later = new Date(Date.now() + 3600_000).toISOString();
    await run('UPDATE jobs SET run_at = ? WHERE test_id = ?', later, made.id);
    const res = await call(`/api/tests/${made.id}/run`, { method: 'POST' });
    assert.equal(res.status, 202);
    assert.equal(res.json.queued, true);
    assert.match(res.json.message, /worker/);
    const job = await one<{ run_at: string; status: string }>("SELECT run_at, status FROM jobs WHERE test_id = ? AND kind = 'stage'", made.id);
    assert.equal(job!.status, 'queued');
    assert.ok(job!.run_at < later, 'the wait was dropped');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM runs'), 0, 'the API process ran no stage');
    assert.equal((await call('/api/tests/nope/run', { method: 'POST' })).status, 404);
  });
});

describe('approvals', () => {
  test('lists a pending batch with every email in full', async () => {
    const s = await seed();
    const { json, status } = await call('/api/approvals');
    assert.equal(status, 200);
    assert.equal(json.sendMode, 'dry_run');
    assert.equal(json.live, false);
    assert.equal(json.approvals.length, 1);
    const a = json.approvals[0];
    assert.equal(a.id, s.approval.id);
    assert.equal(a.kind, 'send_batch');
    assert.equal(a.test.slug, 'invoice-chaser');
    assert.equal(a.batch.messages.length, 3);
    assert.equal(a.batch.heldCount, 3);
    const m = a.batch.messages[0];
    assert.equal(m.recipient.name, 'Ada Park');
    assert.equal(m.recipient.title, 'Founder');
    assert.equal(m.recipient.company, 'Studio 0');
    assert.equal(m.subject, 'Subject 0');
    assert.equal(m.body, 'Hi Ada,\n\nFull body 0.');
    assert.equal(m.variant.label, 'A');
    assert.equal(a.batch.variants.length, 2);
    assert.equal(a.batch.page.url, `${config.publicBaseUrl}/p/invoice-chaser-ws-default`);
    assert.equal(a.payload_json, undefined);
  });

  test('approving keeps the messages held for the send stage, queues it, and records the note', async () => {
    const s = await seed();
    const res = await call(`/api/approvals/${s.approval.id}/approve`, { method: 'POST', body: { note: 'Looks good' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.approval.status, 'approved');
    assert.equal(res.json.approval.note, 'Looks good');
    assert.equal(res.json.approval.decided_by, 'person');
    assert.ok(res.json.approval.decided_at);
    for (const id of s.messageIds) assert.equal((await one<Message>('SELECT * FROM messages WHERE id = ?', id))!.status, 'held');
    assert.equal((await call('/api/approvals')).json.approvals.length, 0);
    assert.equal((await one<{ stage: string }>('SELECT stage FROM tests WHERE id = ?', s.test.id))!.stage, 'send');
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status = 'queued'", s.test.id), 1);

    // A decision is final.
    assert.equal((await call(`/api/approvals/${s.approval.id}/reject`, { method: 'POST' })).status, 409);
    assert.equal((await call(`/api/approvals/${s.approval.id}/approve`, { method: 'POST' })).status, 409);
  });

  test('rejecting a batch cancels its held messages', async () => {
    const s = await seed();
    const res = await call(`/api/approvals/${s.approval.id}/reject`, { method: 'POST', body: { note: 'Too pushy' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.approval.status, 'rejected');
    assert.equal(res.json.approval.note, 'Too pushy');
    for (const id of s.messageIds) assert.equal((await one<Message>('SELECT * FROM messages WHERE id = ?', id))!.status, 'cancelled');
    assert.equal(res.json.approval.batch.heldCount, 0);
    assert.equal((await call('/api/approvals')).json.approvals.length, 0);
    assert.equal((await call('/api/approvals?status=all')).json.approvals.length, 1);
  });

  test('a playbook change shows its reason and the before and after; rejecting it writes nothing', async () => {
    const a = await requestApproval({
      testId: null,
      kind: 'playbook_change',
      summary: 'Shorter subject lines',
      payload: { playbook: 'no-such-playbook-for-tests', reason: 'Short subjects got 3x the replies', newContent: '# Outreach\nKeep subjects under 5 words.\n' },
    });
    const { json } = await call(`/api/approvals/${a.id}`);
    assert.equal(json.approval.kind, 'playbook_change');
    assert.equal(json.approval.test, null);
    assert.equal(json.approval.playbookChange.reason, 'Short subjects got 3x the replies');
    assert.equal(json.approval.playbookChange.before, '');
    assert.match(json.approval.playbookChange.after, /under 5 words/);

    const res = await call(`/api/approvals/${a.id}/reject`, { method: 'POST', body: {} });
    assert.equal(res.json.approval.status, 'rejected');
    assert.equal(res.json.approval.note, null);
    assert.equal(existsSync(join(config.playbooksDir, 'no-such-playbook-for-tests.md')), false);
  });

  test('unknown approvals are 404 and a note must be text', async () => {
    const s = await seed();
    assert.equal((await call('/api/approvals/a_missing/approve', { method: 'POST' })).status, 404);
    assert.equal((await call(`/api/approvals/${s.approval.id}/approve`, { method: 'POST', body: { note: 7 } })).status, 400);
    assert.equal((await one<{ status: string }>('SELECT status FROM approvals WHERE id = ?', s.approval.id))!.status, 'pending');
  });
});

describe('learnings', () => {
  test('lists learnings with their evidence and the test they came from', async () => {
    const s = await seed();
    await insert('learnings', { id: newId('l'), workspace_id: 'ws_default', scope: 'global', test_id: null, topic: 'messaging', text: 'Questions beat claims in subject lines', evidence: '4/20 vs 1/20 replies', created_at: now() });
    await insert('learnings', { id: newId('l'), workspace_id: 'ws_default', scope: 'test', test_id: s.test.id, topic: 'icp', text: 'Founders reply, finance leads do not', evidence: null, created_at: now() });
    const { json } = await call('/api/learnings');
    assert.equal(json.learnings.length, 2);
    const scoped = json.learnings.find((l: any) => l.scope === 'test');
    assert.equal(scoped.test_slug, 'invoice-chaser');
    assert.equal(json.learnings.find((l: any) => l.scope === 'global').evidence, '4/20 vs 1/20 replies');
  });
});

describe('who may call /api', () => {
  after(() => {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
  });

  test('without a token, only loopback sockets are answered', async () => {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
    for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      assert.equal((await call('/api/status', {}, from(addr))).status, 200, addr);
    }
    for (const addr of ['203.0.113.9', '192.168.1.20', '::ffff:10.0.0.4', '2001:db8::1']) {
      const res = await call('/api/status', {}, from(addr));
      assert.equal(res.status, 403, addr);
      assert.ok(res.json.error);
    }
    // No socket information at all: refuse.
    assert.equal((await call('/api/status', {}, {})).status, 403);
    assert.equal((await call('/api/tests', { method: 'POST', body: { idea: 'x' } }, REMOTE)).status, 403);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 0);
  });

  test('without a token, a request relayed by a local proxy or sent to another host name is refused', async () => {
    delete process.env.PIVOT_DASHBOARD_TOKEN;
    assert.equal((await call('/api/status', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 403);
    assert.equal((await call('/api/status', { headers: { forwarded: 'for=203.0.113.9' } })).status, 403);
    assert.equal((await call('/api/status', { headers: { host: 'pivot.example.com' } })).status, 403);
    assert.equal((await call('/api/status', { headers: { host: 'evil.example:4747' } })).status, 403);
    assert.equal((await call('/api/status', { headers: { host: '127.0.0.1:4747' } })).status, 200);
  });

  test('with a token set, every /api request must carry it, from anywhere', async () => {
    process.env.PIVOT_DASHBOARD_TOKEN = 'correct-horse-battery';
    try {
      assert.equal((await call('/api/status')).status, 401);
      assert.equal((await call('/api/status', { headers: { authorization: 'Bearer wrong' } })).status, 401);
      assert.equal((await call('/api/status', { headers: { authorization: 'correct-horse-battery' } })).status, 401);
      assert.equal((await call('/api/tests', { method: 'POST', body: { idea: 'x' } })).status, 401);
      assert.equal((await call('/api/approvals')).status, 401);
      assert.equal((await call('/metrics')).status, 401);

      const auth = { authorization: 'Bearer correct-horse-battery' };
      assert.equal((await call('/api/status', { headers: auth })).status, 200);
      const remote = await call('/api/status', { headers: { ...auth, host: 'pivot.example.com', 'x-forwarded-for': '203.0.113.9' } }, REMOTE);
      assert.equal(remote.status, 200);
      assert.equal(remote.json.auth, 'token');
      assert.equal(remote.json.operator, true);
      assert.equal(remote.json.workspace, 'ws_default');
    } finally {
      delete process.env.PIVOT_DASHBOARD_TOKEN;
    }
  });

  test('cross-origin state-changing requests are refused; same-origin ones pass', async () => {
    const s = await seed();
    const path = `/api/approvals/${s.approval.id}/approve`;
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: 'http://localhost:9999' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ] as Record<string, string>[]) {
      const res = await call(path, { method: 'POST', body: {}, headers });
      assert.equal(res.status, 403, JSON.stringify(headers));
    }
    assert.equal((await call('/api/tests', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await one<{ status: string }>('SELECT status FROM approvals WHERE id = ?', s.approval.id))!.status, 'pending');

    // Reading is not state-changing; the browser's same-origin policy covers it.
    assert.equal((await call('/api/status', { headers: { origin: 'https://evil.example' } })).headers.get('access-control-allow-origin'), null);

    const ok = await call(path, { method: 'POST', body: {}, headers: { origin: 'http://localhost:4747', 'sec-fetch-site': 'same-origin' } });
    assert.equal(ok.status, 200);
  });

  test('the token does not excuse a cross-origin request', async () => {
    process.env.PIVOT_DASHBOARD_TOKEN = 'correct-horse-battery';
    try {
      const res = await call('/api/tests', { method: 'POST', body: { idea: 'x' }, headers: { authorization: 'Bearer correct-horse-battery', origin: 'https://evil.example' } });
      assert.equal(res.status, 403);
    } finally {
      delete process.env.PIVOT_DASHBOARD_TOKEN;
    }
  });
});

describe('tenancy: a workspace token sees and changes only its own workspace', () => {
  async function two() {
    await ensureWorkspace('ws_acme', 'Acme');
    await ensureWorkspace('ws_bolt', 'Bolt');
    const acme = await seed({ workspaceId: 'ws_acme', slug: 'acme-idea', idea: 'Acme secret idea' });
    const bolt = await seed({ workspaceId: 'ws_bolt', slug: 'bolt-idea', idea: 'Bolt secret idea' });
    await insert('learnings', { id: newId('l'), workspace_id: 'ws_acme', scope: 'global', test_id: null, topic: 'icp', text: 'Acme learned this', evidence: 'x', created_at: now() });
    await insert('learnings', { id: newId('l'), workspace_id: 'ws_bolt', scope: 'test', test_id: bolt.test.id, topic: 'icp', text: 'Bolt learned this', evidence: 'y', created_at: now() });
    await uncertainEffect(acme.test.id, 'k:acme');
    await uncertainEffect(bolt.test.id, 'k:bolt');
    const a = { authorization: `Bearer ${(await createToken('acme laptop', 'ws_acme')).token}` };
    const b = { authorization: `Bearer ${(await createToken('bolt laptop', 'ws_bolt')).token}` };
    return { acme, bolt, a, b };
  }

  test('lists, details, approvals, learnings and effects are scoped; the other workspace is a 404', async () => {
    const { acme, bolt, a, b } = await two();

    // A token works from anywhere, with or without a dashboard token configured.
    const listA = await call('/api/tests', { headers: a }, REMOTE);
    assert.equal(listA.status, 200);
    assert.deepEqual(listA.json.tests.map((t: any) => t.idea), ['Acme secret idea']);
    assert.equal(listA.json.totals.ideas, 1);
    assert.deepEqual((await call('/api/tests', { headers: b }, REMOTE)).json.tests.map((t: any) => t.idea), ['Bolt secret idea']);
    assert.ok(!listA.text.includes('Bolt'));

    assert.equal((await call(`/api/tests/${acme.test.id}`, { headers: a }, REMOTE)).status, 200);
    // By id and by slug, for every route that names a test.
    for (const ref of [bolt.test.id, 'bolt-idea']) {
      assert.equal((await call(`/api/tests/${ref}`, { headers: a }, REMOTE)).status, 404, ref);
      assert.equal((await call(`/api/tests/${ref}/page`, { headers: a }, REMOTE)).status, 404);
      assert.equal((await call(`/api/tests/${ref}/effects`, { headers: a }, REMOTE)).status, 404);
      assert.equal((await call(`/api/tests/${ref}/domains`, { headers: a }, REMOTE)).status, 404);
      for (const action of ['pause', 'resume', 'budget', 'conclude', 'run', 'graduate', 'domains']) {
        const res = await call(`/api/tests/${ref}/${action}`, { method: 'POST', headers: a, body: { reason: 'x', verdict: 'pull', addBudgetUsd: 5, hostname: 'www.acme-co.com' } }, REMOTE);
        assert.equal(res.status, 404, `${action} ${ref}`);
      }
    }
    const untouched = await one<{ status: string; budget_usd: number }>('SELECT status, budget_usd FROM tests WHERE id = ?', bolt.test.id);
    assert.deepEqual(untouched, { status: 'active', budget_usd: 5 });
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM domains'), 0);

    const apprA = await call('/api/approvals', { headers: a }, REMOTE);
    assert.deepEqual(apprA.json.approvals.map((x: any) => x.id), [acme.approval.id]);
    assert.equal((await call(`/api/approvals/${bolt.approval.id}`, { headers: a }, REMOTE)).status, 404);
    assert.equal((await call(`/api/approvals/${bolt.approval.id}/approve`, { method: 'POST', headers: a, body: {} }, REMOTE)).status, 404);
    assert.equal((await call(`/api/approvals/${bolt.approval.id}/reject`, { method: 'POST', headers: a, body: {} }, REMOTE)).status, 404);
    assert.equal((await one<{ status: string }>('SELECT status FROM approvals WHERE id = ?', bolt.approval.id))!.status, 'pending');
    assert.equal((await call('/api/status', { headers: a }, REMOTE)).json.pendingApprovals, 1);

    assert.deepEqual((await call('/api/learnings', { headers: a }, REMOTE)).json.learnings.map((l: any) => l.text), ['Acme learned this']);
    assert.deepEqual((await call('/api/learnings', { headers: b }, REMOTE)).json.learnings.map((l: any) => l.text), ['Bolt learned this']);

    assert.deepEqual((await call('/api/effects', { headers: a }, REMOTE)).json.effects.map((e: any) => e.key), ['k:acme']);
    const attention = await call('/api/attention', { headers: a }, REMOTE);
    assert.deepEqual(attention.json.uncertain.items.map((e: any) => e.key), ['k:acme']);
    assert.equal(attention.json.approvals.count, 1);
    assert.ok(!attention.text.includes('Bolt'));
    assert.equal((await call('/api/effects/resolve', { method: 'POST', headers: a, body: { key: 'k:bolt', outcome: 'failed' } }, REMOTE)).status, 404);
    assert.equal((await one<{ status: string }>("SELECT status FROM effects WHERE idempotency_key = 'k:bolt'"))!.status, 'uncertain');
    assert.equal((await call('/api/effects/resolve', { method: 'POST', headers: a, body: { key: 'k:acme', outcome: 'failed' } }, REMOTE)).status, 200);

    // The owner (loopback, default workspace) sees neither tenant.
    assert.equal((await call('/api/tests')).json.tests.length, 0);
    assert.equal((await call(`/api/tests/${acme.test.id}`)).status, 404);
  });

  test('a test created with a token lands in that workspace, and the same slug may exist in both', async () => {
    const { a, b } = await two();
    const one1 = await call('/api/tests', { method: 'POST', headers: a, body: { idea: 'Same words' } }, REMOTE);
    const two2 = await call('/api/tests', { method: 'POST', headers: b, body: { idea: 'Same words' } }, REMOTE);
    assert.equal(one1.json.test.workspace_id, 'ws_acme');
    assert.equal(two2.json.test.workspace_id, 'ws_bolt');
    assert.equal(one1.json.test.slug, two2.json.test.slug);
    assert.equal((await call(`/api/tests/${one1.json.test.slug}`, { headers: b }, REMOTE)).json.test.id, two2.json.test.id);
    const bulk = await call('/api/tests/bulk', { method: 'POST', headers: b, body: { ideas: ['Bulk one', 'Bulk two'] } }, REMOTE);
    assert.equal(bulk.json.created, 2);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = 'ws_bolt' AND idea LIKE 'Bulk%'"), 2);
  });

  test('a workspace token cannot touch what every workspace shares; a revoked or made-up token is refused', async () => {
    const { a } = await two();
    await insert('provider_state', { provider: 'exa', failures: 0, window_started_at: null, open_until: new Date(Date.now() + 60_000).toISOString(), updated_at: now() });
    for (const [method, path] of [
      ['GET', '/metrics'],
      ['GET', '/api/system/queue'],
      ['GET', '/api/system/jobs/dead'],
      ['GET', '/api/system/breakers'],
      ['POST', '/api/system/breakers/exa/reset'],
      ['POST', '/api/system/sending/stop'],
      ['POST', '/api/system/sending/allow'],
    ]) {
      assert.equal((await call(path, { method, headers: a, body: method === 'POST' ? {} : undefined }, REMOTE)).status, 403, path);
    }
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM provider_state'), 1);
    assert.equal(await sendingStopped(), null);
    const sys = await call('/api/system', { headers: a }, REMOTE);
    assert.equal(sys.status, 200);
    assert.equal(sys.json.queue, null);
    assert.equal(sys.json.breakers, null);
    assert.equal(sys.json.uncertain.length, 1);

    // A playbook is shared: a tenant may not approve a change to it.
    const change = await requestApproval({ testId: null, workspaceId: 'ws_acme', kind: 'playbook_change', summary: 'x', payload: { playbook: 'no-such-playbook-for-tests', reason: 'r', newContent: 'c' } });
    assert.equal((await call(`/api/approvals/${change.id}/approve`, { method: 'POST', headers: a, body: {} }, REMOTE)).status, 403);

    assert.equal((await call('/api/tests', { headers: { authorization: 'Bearer pvt_made-up' } }, REMOTE)).status, 401);
    // A wrong token is refused even from this machine, where no token at all would be let in.
    assert.equal((await call('/api/tests', { headers: { authorization: 'Bearer pvt_made-up' } })).status, 401);
    await run('UPDATE api_tokens SET revoked_at = ?', now());
    assert.equal((await call('/api/tests', { headers: a }, REMOTE)).status, 401);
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
    for (const k of Object.keys(secrets)) cfg[k] = saved[k];
    delete process.env.PIVOT_DASHBOARD_TOKEN;
  });

  test('reports mode, limits and sends today', async () => {
    const s = await seed();
    await outMessage(s.test.id);
    const { json } = await call('/api/status');
    assert.equal(json.sendMode, 'dry_run');
    assert.equal(json.live, false);
    assert.equal(json.sendingStopped, null);
    assert.equal(json.limits.dailySendCap, config.dailySendCap);
    assert.equal(json.limits.batchSize, config.batchSize);
    assert.equal(json.limits.maxInMarket, config.maxInMarket);
    assert.equal(json.sentToday, 1);
    assert.equal(json.pendingApprovals, 1);
    assert.equal(json.auth, 'loopback');
    assert.equal(json.operator, true);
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
    process.env.PIVOT_DASHBOARD_TOKEN = 'dashboard-SECRET-0005';
    const auth = { authorization: 'Bearer dashboard-SECRET-0005' };
    const res = await call('/api/status', { headers: auth });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.keys, { anthropic: true, exa: true, apollo: true, instantly: true });
    assert.deepEqual(res.json.sending, { sendingAccount: true, sharedSender: 'refuse', protectedDomains: 0, readyMailboxes: 0, postalAddress: true, senderName: true, missing: [] });
    const others = [await call('/api/system', { headers: auth }), await call('/metrics', { headers: auth })];
    for (const r of [res, ...others]) {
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
  });
});

describe('health and metrics', () => {
  test('/healthz answers without touching the database; /readyz says the database is migrated', async () => {
    const h = await call('/healthz', {}, REMOTE);
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    const r = await call('/readyz', {}, REMOTE);
    assert.equal(r.status, 200);
    assert.equal(r.json.ready, true);

    // A migration that has not been applied makes the process not ready.
    const last = (await one<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1'))!;
    const row = (await one<{ name: string; applied_at: string }>('SELECT * FROM schema_migrations WHERE name = ?', last.name))!;
    await run('DELETE FROM schema_migrations WHERE name = ?', last.name);
    try {
      const not = await call('/readyz', {}, REMOTE);
      assert.equal(not.status, 503);
      assert.equal(not.json.ready, false);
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
    await insert('provider_state', { provider: 'apollo', failures: 0, window_started_at: null, open_until: new Date(Date.now() + 60_000).toISOString(), updated_at: now() });
    await insert('llm_calls', { id: newId('c'), test_id: s.test.id, run_id: null, playbook: 'research', playbook_hash: 'abc', model: 'm', cost_usd: 0.5, ok: 1, created_at: now() });
    await insert('llm_calls', { id: newId('c'), test_id: s.test.id, run_id: null, playbook: 'research', playbook_hash: 'abc', model: 'm', cost_usd: 0, ok: 0, created_at: now() });

    const res = await call('/metrics');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
    const value = (name: string): number => {
      const line = res.text.split('\n').find((l) => l.startsWith(`${name} `) || l === name);
      assert.ok(line, `missing ${name}`);
      return Number(line!.slice(name.length + 1));
    };
    assert.equal(value('pivot_queue_depth'), 1);
    assert.equal(value('pivot_queue_due'), 1);
    assert.equal(value('pivot_queue_running'), 0);
    assert.equal(value('pivot_queue_dead'), 1);
    assert.ok(value('pivot_queue_oldest_due_seconds') >= 89);
    assert.equal(value('pivot_tests{status="active",stage="awaiting_approval"}'), 1);
    assert.equal(value('pivot_tests_in_market'), 1);
    assert.equal(value('pivot_tests_in_market_limit'), config.maxInMarket);
    assert.equal(value('pivot_circuit_breakers_open'), 1);
    assert.equal(value('pivot_circuit_breaker_open{provider="apollo"}'), 1);
    assert.equal(value('pivot_effects{status="uncertain"}'), 1);
    assert.equal(value('pivot_effects_uncertain'), 1);
    assert.equal(value('pivot_sending_stopped'), 0);
    assert.equal(value('pivot_sends_today'), 1);
    assert.equal(value('pivot_sends_daily_cap'), config.dailySendCap);
    assert.equal(value('pivot_spend_usd_total'), 1.25);
    assert.equal(value('pivot_llm_calls_total{ok="true"}'), 1);
    assert.equal(value('pivot_llm_calls_total{ok="false"}'), 1);
    assert.equal(value('pivot_llm_cost_usd_total'), 0.5);
    assert.equal(value('pivot_approvals_pending'), 1);
    // Every sample line is "name[{labels}] number".
    for (const line of res.text.trim().split('\n')) {
      if (!line.startsWith('#')) assert.match(line, /^[a-z_]+(\{[^}]*\})? -?\d+(\.\d+)?$/, line);
    }

    // The same access rule as /api.
    assert.equal((await call('/metrics', {}, REMOTE)).status, 403);
    assert.equal((await call('/metrics', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 403);
  });
});

describe('effects, the system and the stop switch', () => {
  test('an uncertain effect is flagged with what to check; resolving it lets the owner resume', async () => {
    const s = await seed();
    await run("UPDATE tests SET status = 'paused', stage = 'send', pause_reason = 'It is not known whether it happened' WHERE id = ?", s.test.id);
    await run("UPDATE approvals SET status = 'approved' WHERE id = ?", s.approval.id);
    const e = await uncertainEffect(s.test.id);
    await insert('effects', { id: newId('e'), idempotency_key: 'exa.search:1', kind: 'exa.search', provider: 'exa', test_id: s.test.id, run_id: null, status: 'done', request_json: null, response_json: '{"hits":3}', error: null, cost_usd: 0.01, created_at: new Date(Date.now() - 5000).toISOString(), finished_at: now() });

    const ledger = (await call(`/api/tests/${s.test.id}/effects`)).json.effects;
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0].uncertain, true);
    assert.match(ledger[0].check, /Instantly/);
    assert.equal(ledger[1].uncertain, false);
    assert.equal(ledger[1].check, null);
    assert.equal(ledger[1].response_json, undefined, 'results are not sent to the browser');

    const d = (await call(`/api/tests/${s.test.id}`)).json;
    assert.equal(d.test.needsReason, 'uncertain_effect');
    assert.match(d.waiting, /not known whether/);
    assert.equal(d.effects.filter((x: any) => x.uncertain).length, 1);
    assert.equal((await call('/api/effects')).json.effects.length, 1);
    assert.equal((await call('/api/attention')).json.paused.count, 0, 'listed once, with the unknown outcome');

    // The test cannot be resumed past an unknown outcome.
    assert.equal((await call(`/api/tests/${s.test.id}/resume`, { method: 'POST' })).status, 409);

    assert.equal((await call('/api/effects/resolve', { method: 'POST', body: { key: e.idempotency_key, outcome: 'perhaps' } })).status, 400);
    assert.equal((await call('/api/effects/resolve', { method: 'POST', body: { key: 'nope', outcome: 'done' } })).status, 404);
    assert.equal((await call('/api/effects/resolve', { method: 'POST', body: { key: 'exa.search:1', outcome: 'done' } })).status, 409);
    const res = await call('/api/effects/resolve', { method: 'POST', body: { key: e.idempotency_key, outcome: 'done', response: { id: 'camp_1' } } });
    assert.equal(res.status, 200);
    assert.equal(res.json.effect.status, 'done');
    assert.match(res.json.next, /resume/);
    assert.equal(res.json.test.status, 'paused', 'resolving does not resume the test by itself');
    assert.equal((await one<{ response_json: string }>('SELECT response_json FROM effects WHERE id = ?', e.id))!.response_json, '{"id":"camp_1"}');

    const resumed = await call(`/api/tests/${s.test.id}/resume`, { method: 'POST' });
    assert.equal(resumed.json.test.status, 'active');
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status = 'queued'", s.test.id), 1);
  });

  test('the system view reports the queue, dead jobs, breakers, sends and spend; a breaker can be reset', async () => {
    const s = await seed();
    await outMessage(s.test.id);
    await insert('jobs', { id: newId('j'), kind: 'stage', test_id: s.test.id, status: 'dead', run_at: now(), attempts: 3, last_error: 'apollo POST /people: 500', created_at: now(), finished_at: now() });
    await insert('runs', { id: newId('r'), test_id: s.test.id, job_id: null, stage: 'research', status: 'ok', cost_usd: 0.4, started_at: now(), ended_at: now() });
    await insert('provider_state', { provider: 'apollo', failures: 0, window_started_at: null, open_until: new Date(Date.now() + 60_000).toISOString(), updated_at: now() });
    await insert('provider_state', { provider: 'exa', failures: 1, window_started_at: now(), open_until: null, updated_at: now() });

    const { json } = await call('/api/system');
    assert.equal(json.operator, true);
    assert.equal(json.queue.dead, 1);
    assert.equal(json.deadJobs.length, 1);
    assert.equal(json.deadJobs[0].lastError, 'apollo POST /people: 500');
    assert.equal(json.deadJobs[0].test.slug, 'invoice-chaser');
    assert.deepEqual(json.breakers.map((b: any) => [b.provider, b.open]), [['apollo', true], ['exa', false]]);
    assert.deepEqual(json.sends, { today: 1, cap: config.dailySendCap, mode: 'dry_run', live: false });
    assert.equal(json.spend.totalUsd, 1.25);
    assert.equal(json.spend.todayUsd, 0.4);
    assert.deepEqual(json.stop, { stopped: false, reason: null });
    assert.equal((await call('/api/system/queue')).json.queue.dead, 1);
    assert.equal((await call('/api/system/jobs/dead')).json.jobs.length, 1);

    const reset = await call('/api/system/breakers/apollo/reset', { method: 'POST' });
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.json.breakers.map((b: any) => b.provider), ['exa']);
    assert.equal((await call('/api/system/breakers/apollo/reset', { method: 'POST' })).status, 404);
  });

  test('the stop switch can be read, set with a reason and cleared, and shows in status and metrics', async () => {
    assert.deepEqual((await call('/api/system/sending')).json, { stopped: false, reason: null });
    pauseResult = { paused: 3, failed: ['Campaign "Vets A" (c_9): instantly POST /campaigns/c_9/pause: 500'] };
    const stop = await call('/api/system/sending/stop', { method: 'POST', body: { reason: 'Bounces look wrong' } });
    assert.equal(stop.status, 200);
    assert.deepEqual(stop.json, { stopped: true, reason: 'Bounces look wrong', campaigns: { paused: 3, failed: ['Campaign "Vets A" (c_9): instantly POST /campaigns/c_9/pause: 500'] } });
    assert.equal(pauses.length, 1, 'running campaigns were paused at the provider');
    assert.equal(await sendingStopped(), 'Bounces look wrong');
    assert.equal((await call('/api/status')).json.sendingStopped, 'Bounces look wrong');
    assert.deepEqual((await call('/api/system')).json.stop, { stopped: true, reason: 'Bounces look wrong' });
    assert.match((await call('/metrics')).text, /^pivot_sending_stopped 1$/m);

    const allow = await call('/api/system/sending/allow', { method: 'POST' });
    assert.equal(allow.json.stopped, false);
    assert.match(allow.json.next, /stay paused/);
    assert.equal(await sendingStopped(), null);
    assert.match((await call('/metrics')).text, /^pivot_sending_stopped 0$/m);

    // With no reason given, one is recorded anyway.
    assert.ok((await call('/api/system/sending/stop', { method: 'POST' })).json.reason);
  });

  test('if pausing campaigns fails, the switch is still set and the answer says what to do by hand', async () => {
    pauseResult = new Error('instantly is failing; calls are paused');
    const stop = await call('/api/system/sending/stop', { method: 'POST', body: { reason: 'Something is off' } });
    assert.equal(stop.status, 200);
    assert.equal(stop.json.stopped, true);
    assert.equal(stop.json.campaigns.paused, 0);
    assert.match(stop.json.campaigns.failed[0], /could not be paused .*by hand/);
    assert.equal(await sendingStopped(), 'Something is off');
  });
});

describe('playbooks', () => {
  test('a pending change is compared with the text in force; a decided one with what was in force then', async () => {
    const shipped = (await call('/api/system/playbooks/research')).json.versions.at(-1).content;
    await savePlaybookVersion('research', '# Research\nVersion two.\n', { note: 'earlier approved change' });
    const a = await requestApproval({ testId: null, kind: 'playbook_change', summary: 'Tighter research', payload: { playbook: 'research', reason: 'Fewer, better sources', newContent: '# Research\nVersion three.\n' } });

    const pending = (await call(`/api/approvals/${a.id}`)).json.approval.playbookChange;
    assert.equal(pending.before, '# Research\nVersion two.', 'from the database, not the file');
    assert.notEqual(pending.before, shipped);
    assert.equal(pending.after, '# Research\nVersion three.\n');

    const approved = await call(`/api/approvals/${a.id}/approve`, { method: 'POST', body: {} });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.approval.playbookChange.before, '# Research\nVersion two.', 'before is what it replaced');
    assert.equal(approved.json.approval.playbookChange.after, '# Research\nVersion three.\n');
    // Still true after yet another version is in force.
    await savePlaybookVersion('research', '# Research\nVersion four.\n');
    assert.equal((await call(`/api/approvals/${a.id}`)).json.approval.playbookChange.before, '# Research\nVersion two.');
  });

  test('lists every playbook, shows one history with its texts, and rolls back', async () => {
    const list = (await call('/api/system/playbooks')).json.playbooks;
    assert.ok(list.length >= 5);
    const research = list.find((p: any) => p.name === 'research');
    assert.deepEqual([research.changes, research.asShipped, research.current.id], [0, true, 'shipped']);
    assert.equal(research.content, undefined, 'the list carries no texts');

    const v2 = await savePlaybookVersion('research', '# Research\nVersion two.\n', { note: 'second' });
    const v3 = await savePlaybookVersion('research', '# Research\nVersion three.\n', { note: 'third' });
    const after = (await call('/api/system/playbooks')).json.playbooks.find((p: any) => p.name === 'research');
    assert.deepEqual([after.changes, after.asShipped, after.current.id], [2, false, v3.id]);

    const detail = (await call('/api/system/playbooks/research')).json;
    assert.deepEqual(detail.versions.map((v: any) => v.id), [v3.id, v2.id, 'shipped']);
    assert.deepEqual(detail.versions.map((v: any) => v.inForce), [true, false, false]);
    assert.equal(detail.versions[0].content, '# Research\nVersion three.\n');
    assert.equal(detail.versions[0].note, 'third');

    // One step back: version two is in force again, as a new version. Nothing is deleted.
    const back = await call('/api/system/playbooks/research/rollback', { method: 'POST' });
    assert.equal(back.status, 200);
    assert.equal(back.json.versions.length, 4);
    assert.equal(back.json.versions[0].content, '# Research\nVersion two.\n');
    assert.match(back.json.versions[0].note, new RegExp(`rolled back to ${v2.id}`));

    // To a named version, and to the shipped file.
    const named = await call('/api/system/playbooks/research/rollback', { method: 'POST', body: { to: v3.id } });
    assert.equal(named.json.versions[0].content, '# Research\nVersion three.\n');
    const toShipped = await call('/api/system/playbooks/research/rollback', { method: 'POST', body: { to: 'shipped' } });
    assert.equal(toShipped.json.versions[0].content, toShipped.json.versions.at(-1).content);
    assert.equal((await call('/api/system/playbooks')).json.playbooks.find((p: any) => p.name === 'research').asShipped, true);

    assert.equal((await call('/api/system/playbooks/research/rollback', { method: 'POST', body: { to: 'pb_missing' } })).status, 409);
    assert.equal((await call('/api/system/playbooks/screen/rollback', { method: 'POST' })).status, 409, 'nothing earlier to go back to');
    assert.equal((await call('/api/system/playbooks/no-such-playbook')).status, 404);
    assert.equal((await call('/api/system/playbooks/..%2Fpackage/rollback', { method: 'POST' })).status, 404);
    assert.equal((await call('/api/system/playbooks/research/rollback', { method: 'POST', body: { to: 7 } })).status, 400);
  });

  test('a workspace token cannot read or roll back playbooks', async () => {
    await ensureWorkspace('ws_acme');
    const a = { authorization: `Bearer ${(await createToken('acme', 'ws_acme')).token}` };
    await savePlaybookVersion('research', '# changed\n');
    assert.equal((await call('/api/system/playbooks', { headers: a }, REMOTE)).status, 403);
    assert.equal((await call('/api/system/playbooks/research', { headers: a }, REMOTE)).status, 403);
    assert.equal((await call('/api/system/playbooks/research/rollback', { method: 'POST', headers: a, body: {} }, REMOTE)).status, 403);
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
    const prospectsOf = (testId: string) => one<{ id: string }>("SELECT id FROM prospects WHERE test_id = ? AND email = 'ada@studio0.example'", testId);
    for (const t of [s, second, elsewhere]) {
      const p = (await prospectsOf(t.test.id))!;
      await outMessage(t.test.id, { prospect_id: p.id, direction: 'in', status: 'received', classification: 'positive', subject: 'Re: Subject 0', body: 'Yes please, call me on 555 0100. Ada', sent_at: null, external_id: `reply-${t.test.id}` });
      await insert('events', { id: newId('e'), test_id: t.test.id, kind: 'signup', data_json: JSON.stringify({ email: 'Ada@Studio0.example', answer: 'I want this' }), created_at: now() });
      await insert('events', { id: newId('e'), test_id: t.test.id, kind: 'signup', data_json: JSON.stringify({ email: 'nada@studio0.example.org' }), created_at: now() });
      await insert('events', { id: newId('e'), test_id: t.test.id, kind: 'link_click', prospect_id: p.id, created_at: now() });
    }
    return { s, second, elsewhere };
  }

  test('suppress puts an address on the never-contact list of this workspace only', async () => {
    const first = await call('/api/people/suppress', { method: 'POST', body: { email: '  Ada@Studio0.Example ', reason: 'unsubscribe' } });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { added: true });
    assert.deepEqual(await one('SELECT workspace_id, email, reason FROM suppression'), { workspace_id: 'ws_default', email: 'ada@studio0.example', reason: 'unsubscribe' });
    assert.deepEqual((await call('/api/people/suppress', { method: 'POST', body: { email: 'ada@studio0.example' } })).json, { added: false });
    for (const body of [{}, { email: 'not an address' }, { email: 'a@b' }, { email: 7 }, { email: 'a@b.example', reason: 'because' }, { email: 'a@b.example, c@d.example' }]) {
      assert.equal((await call('/api/people/suppress', { method: 'POST', body })).status, 400, JSON.stringify(body));
    }
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM suppression'), 1);
  });

  test('forget suppresses the address and removes the person, keeping rows and counts, in this workspace only', async () => {
    const { s, second, elsewhere } = await ada();
    const metricsBefore = (await call(`/api/tests/${s.test.id}`)).json.metrics;

    const res = await call('/api/people/forget', { method: 'POST', body: { email: 'ADA@studio0.example' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { prospects: 2, repliesRemoved: 2, sentRemoved: 2, signupsRemoved: 2, suppressed: true });
    assert.ok(!res.text.toLowerCase().includes('ada@'), 'the answer is counts only');

    for (const t of [s, second]) {
      const rows = await all<Record<string, unknown>>('SELECT * FROM prospects WHERE test_id = ? ORDER BY source_id', t.test.id);
      assert.equal(rows.length, 3, 'the row is kept');
      const gone = rows[0];
      assert.deepEqual([gone.name, gone.first_name, gone.email, gone.linkedin_url, gone.title, gone.raw_json], [null, null, null, null, null, null]);
      assert.equal(gone.status, 'queued', 'its status is kept');
      assert.equal(gone.company, 'Studio 0');
      assert.equal(rows[1].name, 'Ben Cruz', 'other people are untouched');
      assert.equal(rows[1].email, 'ben@studio1.example');

      const theirs = await all<{ direction: string; body: string; subject: string | null; status: string; classification: string | null }>('SELECT direction, body, subject, status, classification FROM messages WHERE prospect_id = ? ORDER BY direction', gone.id as string);
      assert.equal(theirs.length, 2);
      for (const m of theirs) {
        assert.equal(m.body, '[removed]');
        assert.equal(m.subject, '[removed]');
      }
      assert.deepEqual(theirs.map((m) => [m.direction, m.status, m.classification]), [['in', 'received', 'positive'], ['out', 'held', null]], 'status and classification stay, so counts stay true');
      assert.equal(await count("SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND body <> '[removed]'", t.test.id), 2, "other people's messages are untouched");

      assert.equal(await count("SELECT COUNT(*)::int AS n FROM events WHERE test_id = ? AND kind = 'signup'", t.test.id), 1, 'only their sign-up is deleted; a similar address is not');
      assert.equal(await count("SELECT COUNT(*)::int AS n FROM events WHERE test_id = ? AND kind = 'link_click'", t.test.id), 1);
    }
    const whole = JSON.stringify([
      await all("SELECT * FROM prospects p WHERE p.test_id IN (?, ?)", s.test.id, second.test.id),
      await all("SELECT * FROM messages m WHERE m.test_id IN (?, ?)", s.test.id, second.test.id),
      await all("SELECT * FROM events e WHERE e.test_id IN (?, ?)", s.test.id, second.test.id),
    ]).toLowerCase();
    assert.ok(!whole.includes('"ada@studio0.example"') && !whole.includes('ada park') && !whole.includes('555 0100'), 'nothing of the person is left in these tests');

    // Counts the test is judged on did not change, except the sign-up that was theirs.
    const metricsAfter = (await call(`/api/tests/${s.test.id}`)).json.metrics;
    assert.deepEqual({ ...metricsAfter, signups: 0, byVariant: 0 }, { ...metricsBefore, signups: 0, byVariant: 0 });
    assert.equal(metricsAfter.signups, metricsBefore.signups - 1);

    // The other workspace still has its own record of that person, and its own list.
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ? AND email = 'ada@studio0.example'", elsewhere.test.id), 1);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND body = '[removed]'", elsewhere.test.id), 0);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM events WHERE test_id = ? AND kind = 'signup'", elsewhere.test.id), 2);
    assert.deepEqual(await all('SELECT workspace_id, email, reason FROM suppression'), [{ workspace_id: 'ws_default', email: 'ada@studio0.example', reason: 'manual' }]);

    // Asking again changes nothing and says so.
    assert.deepEqual((await call('/api/people/forget', { method: 'POST', body: { email: 'ada@studio0.example' } })).json, { prospects: 0, repliesRemoved: 0, sentRemoved: 0, signupsRemoved: 0, suppressed: false });
    assert.equal((await call('/api/people/forget', { method: 'POST', body: { email: 'nope' } })).status, 400);
    assert.equal((await call('/api/people/forget', { method: 'POST', body: { email: '%@%.%' } })).status, 400);
  });

  test("a workspace token forgets only within its own workspace", async () => {
    const { s, elsewhere } = await ada();
    const token = { authorization: `Bearer ${(await createToken('other', 'ws_other')).token}` };
    const res = await call('/api/people/forget', { method: 'POST', headers: token, body: { email: 'ada@studio0.example' } }, REMOTE);
    assert.deepEqual(res.json, { prospects: 1, repliesRemoved: 1, sentRemoved: 1, signupsRemoved: 1, suppressed: true });
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ? AND email IS NULL", elsewhere.test.id), 1);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ? AND email = 'ada@studio0.example'", s.test.id), 1, 'the default workspace is untouched');
    assert.deepEqual(await one('SELECT workspace_id FROM suppression'), { workspace_id: 'ws_other' });
  });
});

describe('graduation and custom domains', () => {
  test('graduating writes the company folder and says where; a second time is refused', async () => {
    const s = await seed();
    await ensureWorkspace('ws_grad');
    const dir = mkdtempSync(join(tmpdir(), 'pivot-grad-'));
    const root = config.root;
    (config as { root: string }).root = dir;
    try {
      const res = await call(`/api/tests/${s.test.id}/graduate`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal(res.json.dir, join(dir, 'companies', 'invoice-chaser'));
      assert.ok(res.json.files.includes('README.md'));
      assert.ok(existsSync(join(res.json.dir, 'private', 'contacts.csv')));
      const again = await call(`/api/tests/${s.test.id}/graduate`, { method: 'POST' });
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
    const bad = ['', 'https://www.acme-co.com', 'acme-co.com/path', 'acme-co.com:8080', 'localhost', 'nodots', '10.0.0.1', '-bad.com', 'a..b.com', 'x.local', new URL(config.publicBaseUrl).hostname, 7];
    for (const hostname of bad) {
      assert.equal((await call(`/api/tests/${s.test.id}/domains`, { method: 'POST', body: { hostname } })).status, 400, String(hostname));
    }
    const made = await call(`/api/tests/${s.test.id}/domains`, { method: 'POST', body: { hostname: '  WWW.Acme-Co.com. ' } });
    assert.equal(made.status, 201);
    assert.equal(made.json.domain.hostname, 'www.acme-co.com');
    assert.equal(made.json.domain.status, 'pending');
    // Attaching again is harmless; attaching to another test is refused.
    assert.equal((await call(`/api/tests/${s.test.id}/domains`, { method: 'POST', body: { hostname: 'www.acme-co.com' } })).status, 201);
    assert.equal((await call(`/api/tests/${other.test.id}/domains`, { method: 'POST', body: { hostname: 'www.acme-co.com' } })).status, 409);
    assert.equal((await call(`/api/tests/${other.test.id}/domains/www.acme-co.com/activate`, { method: 'POST' })).status, 404);
    assert.equal((await one<{ status: string }>("SELECT status FROM domains WHERE hostname = 'www.acme-co.com'"))!.status, 'pending');

    const active = await call(`/api/tests/${s.test.id}/domains/www.acme-co.com/activate`, { method: 'POST' });
    assert.equal(active.json.domain.status, 'active');
    assert.deepEqual((await call(`/api/tests/${s.test.id}/domains`)).json.domains.map((d: any) => [d.hostname, d.status]), [['www.acme-co.com', 'active']]);
    assert.equal((await call(`/api/tests/${s.test.id}`)).json.domains.length, 1);

    assert.equal((await call(`/api/tests/${s.test.id}/domains/www.acme-co.com`, { method: 'DELETE' })).status, 200);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM domains'), 0);
    assert.deepEqual(cleanHostname('Shop.Example-Co.io'), { hostname: 'shop.example-co.io' });
  });
});

describe('signal in plain words', () => {
  test('explains the score from the counts', () => {
    assert.equal(explainSignal({ sent: 25, positive: 5, signups: 1 }).text, '6 positive responses out of 25 sent; cautiously at least 11%.');
    assert.equal(explainSignal({ sent: 40, positive: 1, signups: 0 }).text, '1 positive response out of 40 sent; cautiously at least 0.4%.');
    assert.equal(explainSignal({ sent: 30, positive: 0, signups: 0 }).text, 'No positive responses out of 30 sent.');
    assert.equal(explainSignal({ sent: 0, positive: 0, signups: 0 }).lower, null);
    assert.match(explainSignal({ sent: 0, positive: 0, signups: 0 }).text, /No email has been sent/);
  });
});

describe('what each process serves', () => {
  test('unknown API paths are JSON 404s, and the UI shell never needs the token', async () => {
    const miss = await call('/api/nope');
    assert.equal(miss.status, 404);
    assert.equal(miss.json.error, 'Not found');

    process.env.PIVOT_DASHBOARD_TOKEN = 'correct-horse-battery';
    try {
      const ui = await call('/approvals', {}, REMOTE);
      assert.ok([200, 503].includes(ui.status), `got ${ui.status}`);
      assert.equal(ui.headers.get('x-frame-options'), 'DENY');
    } finally {
      delete process.env.PIVOT_DASHBOARD_TOKEN;
    }
    assert.equal((await call('/assets/missing.js')).status, 404);
    assert.equal((await call('/..%2f..%2fpackage.json')).status, 404);
  });

  test('`pivot api` does not serve the public routes; `pivot serve` does', async () => {
    const s = await seed();
    const slug = 'invoice-chaser-ws-default';
    const apiOnly = createApp({ mode: 'api' });
    const viaApi = await call(`/p/${slug}`, { app: apiOnly, headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' } });
    assert.ok(!viaApi.text.includes('Get paid sooner'), 'the landing page is not served by the API process');
    assert.equal(viaApi.headers.get('x-frame-options'), 'DENY', 'it fell through to the dashboard shell');
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM events'), 0);
    assert.equal((await call('/api/status', { app: apiOnly })).status, 200);
    assert.equal((await call('/healthz', { app: apiOnly })).json.role, 'api');

    const viaServe = await call(`/p/${slug}`, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' } });
    assert.equal(viaServe.status, 200);
    assert.match(viaServe.text, /Get paid sooner/);
    assert.ok(s.test.id);
  });

  test('`pivot public` exposes no /api, no metrics and no dashboard, but answers health checks', async () => {
    const edge = createPublicEdgeApp();
    for (const path of ['/api', '/api/status', '/api/tests', '/api/system', '/metrics', '/', '/approvals', '/assets/index.js']) {
      const res = await call(path, { app: edge });
      assert.equal(res.status, 404, path);
      assert.equal(res.json, null);
    }
    assert.equal((await call('/api/tests', { app: edge, method: 'POST', body: { idea: 'x' } })).status, 404);
    assert.equal(await count('SELECT COUNT(*)::int AS n FROM tests'), 0);
    const h = await call('/healthz', { app: edge }, REMOTE);
    assert.equal(h.status, 200);
    assert.equal(h.json.role, 'public');
    assert.equal((await call('/readyz', { app: edge }, REMOTE)).status, 200);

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
    process.env.PIVOT_DASHBOARD_TOKEN = 'correct-horse-battery';
    const auth = { authorization: 'Bearer correct-horse-battery' };
    try {
      const apps = { serve: app, api: createApp({ mode: 'api' }), public: createPublicEdgeApp() };
      for (const [name, target] of Object.entries(apps)) {
        for (const host of ['www.acme-co.com', 'WWW.ACME-CO.COM:4747', 'www.acme-co.com.']) {
          for (const path of ['/api/status', '/api/tests', '/api/system', '/metrics', '/approvals', '/healthz', '/readyz', '/assets/index.js']) {
            const res = await call(path, { app: target, headers: { ...auth, host, 'user-agent': BROWSER } }, REMOTE);
            assert.equal(res.status, 404, `${name} ${host} ${path}`);
            assert.equal(res.json, null, `${name} ${host} ${path} leaked JSON`);
          }
          const write = await call('/api/tests', { app: target, method: 'POST', body: { idea: 'x' }, headers: { ...auth, host } }, REMOTE);
          assert.equal(write.status, 404, `${name} ${host} POST`);
        }
        // A proxy that names the domain in X-Forwarded-Host is treated the same.
        const viaProxy = await call('/api/status', { app: target, headers: { ...auth, host: 'localhost:4747', 'x-forwarded-host': 'www.acme-co.com' } });
        assert.equal(viaProxy.status, 404, `${name} via proxy`);
      }
      assert.equal(await count("SELECT COUNT(*)::int AS n FROM tests WHERE idea = 'x'"), 0);

      // The domain serves the test's page at its root, in serve and on the public edge; the API process serves nothing.
      for (const name of ['serve', 'public'] as const) {
        const page = await call('/', { app: apps[name], headers: { host: 'www.acme-co.com', 'user-agent': BROWSER } }, REMOTE);
        assert.equal(page.status, 200, name);
        assert.match(page.text, /Get paid sooner/);
      }
      assert.equal((await call('/', { app: apps.api, headers: { host: 'www.acme-co.com', 'user-agent': BROWSER } }, REMOTE)).status, 404);

      // A domain that is only pending is no one's yet: the normal rules apply.
      assert.equal((await call('/api/status', { headers: { ...auth, host: 'pending.acme-co.com' } }, REMOTE)).status, 200);
      assert.equal((await call('/api/status', { headers: { ...auth, host: 'pivot.example.com' } }, REMOTE)).status, 200);
    } finally {
      delete process.env.PIVOT_DASHBOARD_TOKEN;
    }
  });
});

describe('sending mailboxes', () => {
  const mailbox = (email: string, over: Record<string, unknown> = {}) =>
    insert('sending_identities', { id: newId('si'), workspace_id: 'ws_default', provider: 'instantly', email, domain: email.split('@')[1], status: 'ready', daily_limit: 20, warmup_score: 92, created_at: now(), ...over });

  test('list, sync, assign, release and retire; the test and its approval say where it sends from', async () => {
    const s = await seed();
    let synced = 0;
    const real = deps.syncIdentities;
    deps.syncIdentities = async (ws) => {
      synced++;
      await mailbox('ops@idea-one.test');
      await mailbox('ops@idea-two.test', { status: 'warming', warmup_score: 41 });
      return { added: ['ops@idea-one.test', 'ops@idea-two.test'], updated: 0, missing: [], ready: 1 };
    };
    try {
      const empty = await call('/api/senders');
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.json.mailboxes, []);
      assert.equal(empty.json.rules.sharedSender, 'refuse');
      const sync = await call('/api/senders/sync', { method: 'POST' });
      assert.equal(sync.status, 200);
      assert.equal(synced, 1);
      assert.equal(sync.json.mailboxes.length, 2);
    } finally {
      deps.syncIdentities = real;
    }

    const before = await call(`/api/tests/${s.test.id}`);
    assert.equal(before.json.sendsFrom.sender, null);
    assert.match(before.json.sendsFrom.problem, /No sending mailbox/);

    const warm = await call(`/api/tests/${s.test.id}/sender`, { method: 'POST', body: { email: 'ops@idea-two.test' } });
    assert.equal(warm.status, 409);
    assert.match(warm.json.error, /warming/);
    const ok = await call(`/api/tests/${s.test.id}/sender`, { method: 'POST', body: {} });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.mailbox.email, 'ops@idea-one.test');
    assert.equal(ok.json.sendsFrom.sender.email, 'ops@idea-one.test');

    const listed = (await call('/api/senders')).json.mailboxes.find((m: { email: string }) => m.email === 'ops@idea-one.test');
    assert.equal(listed.heldBy.slug, s.test.slug);
    assert.equal(listed.sentToday, 0);

    // A second test cannot have the same domain.
    const other = await seed({ slug: 'second-idea' });
    const taken = await call(`/api/tests/${other.test.id}/sender`, { method: 'POST', body: { email: 'ops@idea-one.test' } });
    assert.equal(taken.status, 409);
    assert.match(taken.json.error, /held by the test invoice-chaser/);

    // The approval shows what the test holds now; one filed with a mailbox names it.
    const a = (await call(`/api/approvals/${s.approval.id}`)).json.approval;
    assert.equal(a.batch.sender, null);
    assert.equal(a.batch.senderNow, 'ops@idea-one.test');
    const named = await requestApproval({ testId: other.test.id, kind: 'send_batch', summary: 'x', payload: { messageIds: [], variantIds: [], pageId: null, sender: { email: 'ops@idea-one.test', domain: 'idea-one.test', identityId: null, shared: false } } });
    assert.equal((await call(`/api/approvals/${named.id}`)).json.approval.batch.sender.email, 'ops@idea-one.test');
    assert.equal((await call(`/api/tests/${other.test.id}`)).json.approvals[0].sender.email, 'ops@idea-one.test');

    const released = await call(`/api/tests/${s.test.id}/sender`, { method: 'DELETE' });
    assert.equal(released.status, 200);
    assert.equal(released.json.released, true);
    assert.equal(released.json.cooldownUntil, null, 'it sent nothing, so the domain is free at once');
    assert.equal((await call(`/api/tests/${other.test.id}/sender`, { method: 'POST', body: {} })).status, 200);

    const retired = await call('/api/senders/retire', { method: 'POST', body: { email: 'ops@idea-one.test', reason: 'burned' } });
    assert.equal(retired.status, 200);
    assert.equal(retired.json.retired.status, 'retired');
    assert.equal((await call(`/api/tests/${other.test.id}`)).json.sendsFrom.sender, null, 'the test that held it has none now');
    assert.equal((await call('/api/senders/retire', { method: 'POST', body: { email: 'nobody@nowhere.test' } })).status, 404);
  });

  test('syncing reads the provider and so is for the operator only', async () => {
    const ws = 'ws_other';
    await ensureWorkspace(ws);
    const { token } = await createToken('other', ws);
    const r = await call('/api/senders/sync', { method: 'POST', headers: { authorization: `Bearer ${token}` } }, REMOTE);
    assert.equal(r.status, 403);
  });
});
