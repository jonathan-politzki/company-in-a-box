import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { authenticate, createToken, ensureWorkspace, findToken, hashToken, listTokens, revokeToken, secretsEqual } from './auth';
import { config } from './config';
import { all, closeDb, run } from './db';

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
    assert.equal(a.label, 'my laptop');
    assert.equal(a.workspaceId, 'ws_default');

    const rows = await all<Record<string, string | null>>('SELECT * FROM api_tokens ORDER BY created_at, id');
    assert.equal(rows.length, 2);
    const stored = rows.find((r) => r.id === a.id)!;
    assert.equal(stored.token_hash, hashToken(a.token));
    assert.match(stored.token_hash!, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(rows).includes(a.token), 'the token itself is nowhere in the table');
    assert.ok(!JSON.stringify(rows).includes(a.token.slice(4)));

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
    assert.equal(await findToken(t.token + 'x'), undefined);
    assert.equal(await findToken(t.token.slice(0, -1)), undefined);
    assert.equal(await findToken(''), undefined);
    assert.equal(await findToken('x'.repeat(5000)), undefined);
    assert.equal(await revokeToken(t.id), true);
    assert.equal(await revokeToken(t.id), false, 'already revoked');
    assert.equal(await revokeToken('tok_missing'), false);
    assert.equal(await findToken(t.token), undefined);
  });

  test('secrets are compared whole, whatever their lengths', () => {
    assert.equal(secretsEqual('correct-horse', 'correct-horse'), true);
    assert.equal(secretsEqual('correct-horse', 'correct-hors'), false);
    assert.equal(secretsEqual('', 'correct-horse'), false);
    assert.equal(secretsEqual('a', 'a'.repeat(1000)), false);
  });
});

describe('who a request is', () => {
  test('no token anywhere: this machine is the owner and operator of the default workspace', async () => {
    const r = await ask();
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { workspaceId: 'ws_default', via: 'loopback', operator: true });
    assert.equal((await ask({}, from('203.0.113.9'))).status, 403);
    assert.equal((await ask({ 'x-forwarded-for': '1.2.3.4' })).status, 403);
    assert.equal((await ask({ host: 'pivot.example.com' })).status, 403);
    assert.equal((await ask({}, from('127.0.0.1.evil'))).status, 403);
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
    assert.equal((await ask({ ...auth, origin: 'https://evil.example' }, from('127.0.0.1'), 'POST')).status, 403);
    assert.equal((await ask({ ...auth, 'sec-fetch-site': 'cross-site' }, from('127.0.0.1'), 'POST')).status, 403);
    assert.equal((await ask({ ...auth, origin: 'http://localhost:4747' }, from('127.0.0.1'), 'POST')).status, 200);
    assert.equal((await ask(auth, from('203.0.113.9'), 'POST')).status, 200, 'a non-browser client sends no Origin');
  });
});
