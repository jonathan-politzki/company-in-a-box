import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { authenticate, createToken, ensureWorkspace, findToken, hashToken, listTokens, revokeToken, secretsEqual } from './auth';
import { config } from '../core/config';
import { all, closeDb, run } from '../core/db';

assert.equal(config.isTest, true, 'run with PIVOT_ENV=test');

const app = new Hono();
app.all('*', async (c) => {
  const r = await authenticate(c);
  return 'refusal' in r ? c.json(r.refusal, r.refusal.status) : c.json(r.principal);
});

const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
async function ask(headers: Record<string, string> = {}, env: object = from('127.0.0.1'), method = 'GET') {
  const res = await app.request('http://localhost:4747/x', { method, headers: { host: 'localhost:4747', ...headers } }, env);
  return { status: res.status, json: (await res.json()) as any };
}

beforeEach(async () => {
  delete process.env.PIVOT_DASHBOARD_TOKEN;
  await run('DELETE FROM api_tokens');
  await run("DELETE FROM workspaces WHERE id <> 'ws_default'");
});
after(async () => {
  delete process.env.PIVOT_DASHBOARD_TOKEN;
  await closeDb();
});

describe('workspace tokens', () => {
  test('a token is random, shown once, and only its sha256 is stored', async () => {
    const a = await createToken('  my laptop  ');
    const b = await createToken('ci');
    assert.match(a.token, /^pvt_[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a.token, b.token);
    assert.deepEqual([a.label, a.workspaceId], ['my laptop', 'ws_default']);

    const rows = await all<Record<string, string | null>>('SELECT * FROM api_tokens ORDER BY created_at, id');
    assert.equal(rows.length, 2);
    const stored = rows.find((r) => r.id === a.id)!;
    assert.equal(stored.token_hash, hashToken(a.token));
    assert.match(stored.token_hash!, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(rows).includes(a.token.slice(4)), 'the token itself is nowhere in the table');

    // The listing never carries a hash either.
    const listed = await listTokens();
    assert.equal(listed.length, 2);
    assert.ok(listed.every((t) => !('token_hash' in t)));
  });

  test('needs a label and an existing workspace', async () => {
    await assert.rejects(createToken('   '), /label/);
    await assert.rejects(createToken('x', 'ws_missing'), /No workspace/);
    await assert.rejects(ensureWorkspace('Not A Workspace'), /workspace id/);
    await ensureWorkspace('ws_acme', 'Acme');
    await ensureWorkspace('ws_acme', 'Again'); // harmless
    assert.equal((await createToken('x', 'ws_acme')).workspaceId, 'ws_acme');
    assert.equal((await listTokens('ws_acme')).length, 1);
    assert.equal((await listTokens('ws_default')).length, 0);
  });

  test('a token is found by its value until it is revoked', async () => {
    const t = await createToken('one');
    assert.equal((await findToken(t.token))!.id, t.id);
    for (const wrong of [t.token + 'x', t.token.slice(0, -1), '', 'x'.repeat(5000)]) assert.equal(await findToken(wrong), undefined, wrong.slice(0, 12));
    assert.equal(await revokeToken(t.id), true);
    assert.equal(await revokeToken(t.id), false, 'already revoked');
    assert.equal(await revokeToken('tok_missing'), false);
    assert.equal(await findToken(t.token), undefined);
  });

  test('secrets are compared whole, whatever their lengths', () => {
    const cases: [string, string, boolean][] = [['correct-horse', 'correct-horse', true], ['correct-horse', 'correct-hors', false], ['', 'correct-horse', false], ['a', 'a'.repeat(1000), false]];
    for (const [a, b, same] of cases) assert.equal(secretsEqual(a, b), same, `${a} ${b.slice(0, 12)}`);
  });
});

describe('who a request is', () => {
  test('no token anywhere: this machine is the owner and operator of the default workspace', async () => {
    const r = await ask();
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { workspaceId: 'ws_default', via: 'loopback', operator: true });
    const refused: [Record<string, string>, object?][] = [[{}, from('203.0.113.9')], [{ 'x-forwarded-for': '1.2.3.4' }], [{ host: 'pivot.example.com' }], [{}, from('127.0.0.1.evil')]];
    for (const [headers, env] of refused) assert.equal((await ask(headers, env)).status, 403, JSON.stringify([headers, env]));
  });

  test('a workspace token scopes the request to its workspace, from anywhere, and is not an operator', async () => {
    await ensureWorkspace('ws_acme');
    const t = await createToken('acme', 'ws_acme');
    const r = await ask({ authorization: `Bearer ${t.token}`, host: 'pivot.example.com', 'x-forwarded-for': '1.2.3.4' }, from('203.0.113.9'));
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { workspaceId: 'ws_acme', via: 'api_token', operator: false, tokenId: t.id });

    // Still valid when the owner's dashboard token is configured too.
    process.env.PIVOT_DASHBOARD_TOKEN = 'owner-secret';
    assert.equal((await ask({ authorization: `Bearer ${t.token}` }, from('203.0.113.9'))).json.workspaceId, 'ws_acme');
    const owner = await ask({ authorization: 'Bearer owner-secret' }, from('203.0.113.9'));
    assert.deepEqual(owner.json, { workspaceId: 'ws_default', via: 'dashboard_token', operator: true });
    assert.equal((await ask({}, from('127.0.0.1'))).status, 401, 'loopback is not enough once a dashboard token is set');
  });

  test('a wrong, malformed or revoked token is a 401, even from this machine', async () => {
    const t = await createToken('one');
    for (const authorization of ['Bearer nope', 'Bearer ', 'Basic abc', t.token, `Bearer ${t.token}x`]) {
      assert.equal((await ask({ authorization })).status, 401, authorization.slice(0, 12));
    }
    await revokeToken(t.id);
    assert.equal((await ask({ authorization: `Bearer ${t.token}` })).status, 401);
  });

  test('a token does not excuse a cross-origin write', async () => {
    const t = await createToken('one');
    const auth = { authorization: `Bearer ${t.token}` };
    for (const [h, status] of [[{ origin: 'https://evil.example' }, 403], [{ 'sec-fetch-site': 'cross-site' }, 403], [{ origin: 'http://localhost:4747' }, 200]] as const) {
      assert.equal((await ask({ ...auth, ...h }, undefined, 'POST')).status, status, JSON.stringify(h));
    }
    assert.equal((await ask(auth, from('203.0.113.9'), 'POST')).status, 200, 'a non-browser client sends no Origin');
  });
});

test('a public showcase lets anyone read everything with email addresses masked, and lets nobody change anything without the token', async () => {
  const { createApp } = await import('../server');
  const { createTest } = await import('../core/engine');
  const { insert, newId, now } = await import('../core/db');
  const before = { token: process.env.PIVOT_DASHBOARD_TOKEN, view: process.env.PIVOT_PUBLIC_VIEW };
  process.env.PIVOT_DASHBOARD_TOKEN = 'owner-secret-token';
  process.env.PIVOT_PUBLIC_VIEW = '1';
  try {
    const t = await createTest('Invoices for dog walkers, shown to visitors');
    const pid = newId('p');
    await insert('prospects', { id: pid, test_id: t.id, name: 'Dana Example', first_name: 'Dana', title: 'COO', company: 'Acme', email: 'dana@acme.example', linkedin_url: 'https://linkedin.com/in/dana', source: 'apollo', source_id: 'x1', status: 'found', created_at: now() });
    await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: pid, direction: 'out', channel: 'email', subject: 'hello', body: 'Hi Dana,\n\nA question.', status: 'held', created_at: now() });
    const app = createApp({ mode: 'api' });
    const get = (path: string, token?: string) => app.request(`/api${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

    const seen = await get(`/tests/${t.id}`);
    assert.equal(seen.status, 200);
    const text = await seen.text();
    assert.ok(!/Dana Example|dana@acme|linkedin\.com\/in/.test(text), 'no full name, address or profile reaches a visitor');
    assert.match(text, /"name":"Dana E\."/);
    assert.match(text, /"email":"d•••@acme\.example"/);
    assert.match(text, /Hi Dana,/, 'the email is shown as it was drafted');
    assert.equal(((await (await get('/status')).json()) as { auth: string }).auth, 'viewer');
    for (const ok of ['/tests', '/attention', '/ideas', '/repos', '/approvals', '/sender', '/senders', '/system', '/learnings', `/tests/${t.id}/effects`]) assert.equal((await get(ok)).status, 200, ok);
    for (const [method, path] of [['POST', '/tests'], ['POST', `/tests/${t.id}/conclude`], ['POST', `/tests/${t.id}/promote`], ['DELETE', `/tests/${t.id}`]]) {
      const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{"idea":"x"}' : undefined });
      assert.equal(r.status, 401, `${method} ${path}`);
    }
    // The owner still sees everything, and a wrong token is still refused.
    assert.match(await (await get(`/tests/${t.id}`, 'owner-secret-token')).text(), /dana@acme\.example/);
    assert.equal((await get('/tests', 'wrong')).status, 401);

    // Without the switch, a visitor is refused as before.
    delete process.env.PIVOT_PUBLIC_VIEW;
    assert.equal((await get('/tests')).status, 401);
  } finally {
    for (const [k, v] of [['PIVOT_DASHBOARD_TOKEN', before.token], ['PIVOT_PUBLIC_VIEW', before.view]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
