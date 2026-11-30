import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { all, closeDb, count, insert, newId, now, run, update } from './db';
import { config } from './config';
import { renderPage, type PageCopy } from './page-template';
import {
  addressKey,
  cleanEmail,
  cleanHost,
  createPublicApp,
  emailIdentity,
  parseInstantlyEvent,
  publicApp,
  resetPublicMemory,
  sweepPublicState,
  type PublicDeps,
} from './public';
import { createRateLimiter } from './ratelimit';
import type { InboundEvent } from './replies';
import type { EventRow, Page } from './types';

after(() => closeDb());
beforeEach(() => resetPublicMemory());

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const BROWSER = { 'user-agent': UA };
const FORM = { ...BROWSER, 'content-type': 'application/x-www-form-urlencoded' };
const JSON_FORM = { ...FORM, accept: 'application/json' };
const SECRET = 'whsec_test_5f3c9a7e1b2d4c6f';

const sampleCopy: PageCopy = {
  productName: 'Ledgerline',
  headline: 'Close the month without chasing receipts',
  subheadline: 'A tool that would collect missing receipts before month end.',
  benefits: [{ title: 'No reminder emails', detail: 'It would ask each person for what is missing.' }],
  howItWorks: [{ title: 'Connect your card feed', detail: 'It would read transactions.' }],
  faq: [{ question: 'Does this exist yet?', answer: 'No. It is an idea being explored.' }],
  ctaLabel: 'Request early access',
  formQuestion: 'How do you collect receipts today?',
};

// ---------- a small world per test ----------

let seq = 0;
/** A fresh client address each time, so tests never share a rate-limit allowance. */
const freshAddress = () => `198.51.${Math.floor(++seq / 250)}.${(seq % 250) + 1}`;
/** What @hono/node-server passes as env: the socket the request arrived on. */
const from = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });

async function world(pageStatus: Page['status'] = 'live') {
  const t = now();
  const slug = `idea-${++seq}`;
  const testId = newId('t');
  await insert('tests', { id: testId, slug, idea: 'x', status: 'active', stage: 'signal', budget_usd: 5, created_at: t, updated_at: t });
  const hyp = await insert('hypotheses', {
    id: newId('h'), test_id: testId, parent_id: null, version: 1, status: 'active', icp_json: '{}', pain: 'p', offer: 'o',
    angles_json: '[]', success_criteria: 's', kill_criteria: 'k', rationale: 'r', created_at: t,
  });
  const page = await insert<Page>('pages', {
    id: newId('pg'), test_id: testId, hypothesis_id: hyp.id, slug: `${slug}-v1`, title: 'Ledgerline',
    html: renderPage(sampleCopy, { testSlug: slug, pageSlug: `${slug}-v1` }), status: pageStatus, created_at: t,
  });
  const variant = await insert('variants', {
    id: newId('v'), test_id: testId, hypothesis_id: hyp.id, label: 'A', angle: 'time', subject: 's', body: 'b', status: 'live', created_at: t,
  });
  const prospect = await insert('prospects', { id: newId('p'), test_id: testId, hypothesis_id: hyp.id, source: 'manual', source_id: newId('s'), status: 'contacted', created_at: t });
  const message = await insert('messages', {
    id: newId('m'), test_id: testId, variant_id: variant.id, prospect_id: prospect.id, direction: 'out', channel: 'email', body: 'hi', status: 'sent', created_at: t,
  });
  return { test: { id: testId, slug }, hyp, page, variant, prospect, message, address: freshAddress() };
}
type World = Awaited<ReturnType<typeof world>>;

async function events(testId: string, kind?: string): Promise<EventRow[]> {
  const rows = await all<EventRow>('SELECT * FROM events WHERE test_id = ? ORDER BY created_at, id', testId);
  return rows.filter((e) => !kind || e.kind === kind);
}

function harness(over: Partial<PublicDeps> = {}) {
  const inbound: InboundEvent[] = [];
  const stored = new Set<string>();
  const app = createPublicApp({
    ingestInbound: async (event) => {
      inbound.push(event);
      const fresh = !stored.has(event.externalId);
      stored.add(event.externalId);
      return { stored: fresh, testId: fresh ? 't_x' : null };
    },
    limiter: createRateLimiter(),
    trustProxy: () => false,
    webhookSecret: () => '',
    domainCacheMs: 0,
    ...over,
  });
  return { app, inbound };
}
type App = ReturnType<typeof createPublicApp>;

const { app } = harness();
const view = (w: World, path = `/p/${w.page.slug}`, headers: Record<string, string> = BROWSER, address = w.address, a: App = app) =>
  a.request(path, { headers }, from(address));
const signup = (w: World, fields: Record<string, string>, headers: Record<string, string> = FORM, address = w.address, a: App = app, path = `/p/${w.page.slug}/signup`) =>
  a.request(path, { method: 'POST', headers, body: new URLSearchParams(fields).toString() }, from(address));

const SECURITY_HEADERS = ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'x-frame-options', 'x-robots-tag', 'cache-control'];
function assertHardened(res: Response, what: string) {
  for (const h of SECURITY_HEADERS) assert.ok(res.headers.get(h), `${what}: ${h}`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', what);
  assert.match(res.headers.get('content-security-policy')!, /frame-ancestors 'none'/, what);
  assert.match(res.headers.get('content-security-policy')!, /default-src 'none'/, what);
  assert.ok(!res.headers.get('content-security-policy')!.includes('unsafe'), what);
  assert.equal(res.headers.get('cache-control'), 'no-store', what);
}

// ---------- pages ----------

test('serves draft and live pages with no-index and a policy that fits the page', async () => {
  for (const status of ['draft', 'live'] as const) {
    const w = await world(status);
    const res = await view(w);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /text\/html/);
    assert.match(res.headers.get('x-robots-tag')!, /noindex/);
    assertHardened(res, 'page');
    const html = await res.text();
    assert.equal(html, w.page.html);
    const csp = res.headers.get('content-security-policy')!;
    for (const tag of ['style', 'script']) {
      const inner = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1];
      assert.ok(csp.includes(`'sha256-${createHash('sha256').update(inner).digest('base64')}'`), `${tag} hash`);
    }
    const [seen] = await events(w.test.id);
    assert.equal(seen.kind, 'page_view');
    assert.equal(seen.page_id, w.page.id);
    assert.equal(seen.message_id, null);
  }
});

test('unknown and retired pages are 404, hardened, and record nothing', async () => {
  const w = await world('retired');
  for (const path of [`/p/${w.page.slug}`, '/p/no-such-page', '/p/%3Cscript%3E', `/p/${'a'.repeat(300)}`, '/', '/nothing/here', '/p/', '/.env']) {
    const res = await view(w, path);
    assert.equal(res.status, 404, path);
    assertHardened(res, path);
    assert.equal(await res.text(), 'Not found');
  }
  assert.equal((await signup(w, { email: 'a@example.com' })).status, 404);
  assert.equal((await signup(w, { email: 'a@example.com' }, FORM, w.address, app, '/p/no-such-page/signup')).status, 404);
  assert.equal((await events(w.test.id)).length, 0);
});

test('a page view with ?m= is attributed to the message, its variant and prospect', async () => {
  const w = await world();
  const res = await view(w, `/p/${w.page.slug}?m=${w.message.id}`);
  const cookie = res.headers.get('set-cookie')!;
  assert.match(cookie, new RegExp(`pivot_m=${w.message.id}`));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Path=\//i);
  const [seen] = await events(w.test.id, 'page_view');
  assert.deepEqual([seen.message_id, seen.variant_id, seen.prospect_id], [w.message.id, w.variant.id, w.prospect.id]);
});

test('attribution also comes from the cookie, and never from another test or a made-up id', async () => {
  const w = await world();
  const other = await world();
  await view(w, `/p/${w.page.slug}`, { ...BROWSER, cookie: `pivot_m=${w.message.id}` }, freshAddress());
  await view(w, `/p/${w.page.slug}?m=${other.message.id}`, BROWSER, freshAddress());
  await view(w, `/p/${w.page.slug}?m=m_nope`, BROWSER, freshAddress());
  await view(w, `/p/${w.page.slug}?m=${encodeURIComponent("'; DROP TABLE events; --")}`, { ...BROWSER, cookie: 'pivot_m=<script>' }, freshAddress());
  const views = await events(w.test.id, 'page_view');
  assert.deepEqual(views.map((v) => v.message_id).sort(), [null, null, null, w.message.id].sort());
  assert.equal((await events(other.test.id)).length, 0);
});

test('bots, link previewers, prefetches and HEAD requests are served but not counted', async () => {
  const w = await world();
  const agents = [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'facebookexternalhit/1.1',
    'WhatsApp/2.23.20.0',
    'curl/8.4.0',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Safari/537.36',
    '',
  ];
  for (const ua of agents) {
    assert.equal((await view(w, `/p/${w.page.slug}?m=${w.message.id}`, { 'user-agent': ua })).status, 200, ua);
    assert.equal((await view(w, `/r/${w.message.id}`, { 'user-agent': ua })).status, 302, ua);
  }
  await view(w, `/p/${w.page.slug}`, { ...BROWSER, 'sec-purpose': 'prefetch;prerender' });
  const head = await app.request(`/p/${w.page.slug}`, { method: 'HEAD', headers: BROWSER }, from(w.address));
  assert.equal(head.status, 200);
  assert.equal((await events(w.test.id)).length, 0);
});

// ---------- counting cannot be inflated ----------

test('one page view per visitor per page per day, however often they reload', async () => {
  const w = await world();
  let t = Date.parse('2026-03-01T10:00:00Z');
  const { app: a } = harness({ now: () => t });
  for (let i = 0; i < 6; i++) assert.equal((await view(w, undefined, BROWSER, w.address, a)).status, 200);
  assert.equal((await events(w.test.id, 'page_view')).length, 1);

  // Another browser at the same address, and the same browser at another address, are other visitors.
  await view(w, undefined, { 'user-agent': `${UA} Edg/130.0` }, w.address, a);
  await view(w, undefined, BROWSER, freshAddress(), a);
  assert.equal((await events(w.test.id, 'page_view')).length, 3);

  // The same visitor on another test's page is counted there.
  const other = await world();
  await view(other, undefined, BROWSER, w.address, a);
  assert.equal((await events(other.test.id, 'page_view')).length, 1);

  // The next day they count once more, under a key that cannot be matched to yesterday's.
  t += 86_400_000;
  await view(w, undefined, BROWSER, w.address, a);
  await view(w, undefined, BROWSER, w.address, a);
  const views = await events(w.test.id, 'page_view');
  assert.equal(views.length, 4);
  const first = JSON.parse(views[0].data_json!);
  const last = JSON.parse(views[3].data_json!);
  assert.deepEqual([first.day, last.day], ['2026-03-01', '2026-03-02']);
  assert.match(first.visitor, /^[0-9a-f]{32}$/);
  assert.notEqual(first.visitor, last.visitor);
});

test('no address or user agent is stored anywhere', async () => {
  const w = await world();
  const address = '203.0.113.201';
  await view(w, undefined, BROWSER, address);
  await signup(w, { email: 'stored@example.com' }, FORM, address);
  const dump = JSON.stringify([
    await all('SELECT * FROM events WHERE test_id = ?', w.test.id),
    await all('SELECT * FROM event_once'),
    await all('SELECT * FROM rate_limits'),
    await all('SELECT * FROM edge_salts'),
  ]);
  assert.ok(!dump.includes(address));
  assert.ok(!dump.includes('Safari'));
  // The sign-up's email is in its event (that is the point) and nowhere else.
  assert.equal(dump.split('stored@example.com').length - 1, 1);
});

test('a visitor seen by two processes is still counted once', async () => {
  const w = await world();
  const one = harness().app;
  const two = harness().app;
  await view(w, undefined, BROWSER, w.address, one);
  resetPublicMemory(); // the second process remembers nothing of the first
  await view(w, undefined, BROWSER, w.address, two);
  await view(w, `/r/${w.message.id}`, BROWSER, w.address, one);
  resetPublicMemory();
  await view(w, `/r/${w.message.id}`, BROWSER, w.address, two);
  assert.equal((await events(w.test.id, 'page_view')).length, 1);
  assert.equal((await events(w.test.id, 'link_click')).length, 1);
});

test('one address changing its user agent cannot run up the page views', async () => {
  const w = await world();
  for (let i = 0; i < 45; i++) {
    const res = await view(w, undefined, { 'user-agent': `${UA} Build/${i}` });
    assert.equal(res.status, 200, 'the page is still served');
  }
  assert.equal((await events(w.test.id, 'page_view')).length, 30);
  // Someone else is unaffected.
  await view(w, undefined, BROWSER, freshAddress());
  assert.equal((await events(w.test.id, 'page_view')).length, 31);
});

test('concurrent views by one visitor write one event', async () => {
  const w = await world();
  await Promise.all(Array.from({ length: 12 }, () => view(w)));
  assert.equal((await events(w.test.id, 'page_view')).length, 1);
});

// ---------- tracked links ----------

test('a tracked link records one click a day, sets the cookie and redirects to the current page', async () => {
  const w = await world();
  let t = Date.parse('2026-03-01T10:00:00Z');
  const { app: a } = harness({ now: () => t });
  const res = await view(w, `/r/${w.message.id}`, BROWSER, w.address, a);
  assert.equal(res.status, 302);
  assertHardened(res, 'redirect');
  assert.equal(res.headers.get('location'), `${config.publicBaseUrl}/p/${w.page.slug}?m=${w.message.id}`);
  assert.match(res.headers.get('set-cookie')!, new RegExp(`pivot_m=${w.message.id}.*HttpOnly`, 'i'));
  const [click] = await events(w.test.id);
  assert.equal(click.kind, 'link_click');
  assert.deepEqual([click.message_id, click.variant_id, click.prospect_id], [w.message.id, w.variant.id, w.prospect.id]);

  // Clicking again, from anywhere, the same day: still one click for this message.
  for (let i = 0; i < 5; i++) assert.equal((await view(w, `/r/${w.message.id}`, BROWSER, freshAddress(), a)).status, 302);
  assert.equal((await events(w.test.id, 'link_click')).length, 1);
  t += 86_400_000;
  await view(w, `/r/${w.message.id}`, BROWSER, w.address, a);
  assert.equal((await events(w.test.id, 'link_click')).length, 2);

  // After a pivot the old link lands on the page that replaced it, not a retired one.
  await update('pages', w.page.id, { status: 'retired' });
  const next = await insert<Page>('pages', { id: newId('pg'), test_id: w.test.id, hypothesis_id: null, slug: `${w.test.slug}-v2`, title: 'T', html: '<p>x</p>', status: 'draft', created_at: now() });
  const again = await view(w, `/r/${w.message.id}`, BROWSER, w.address, a);
  assert.equal(again.headers.get('location'), `${config.publicBaseUrl}/p/${next.slug}?m=${w.message.id}`);
});

test('tracked links never redirect anywhere the request asks for', async () => {
  const w = await world();
  for (const path of [
    `/r/${w.message.id}?next=https://evil.example/&url=//evil.example&redirect=https://evil.example`,
    `/r/${w.message.id}?m=https://evil.example`,
  ]) {
    for (const headers of [
      { ...BROWSER, referer: 'https://evil.example/', host: 'evil.example' },
      { ...BROWSER, 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https', forwarded: 'host=evil.example' },
    ]) {
      const res = await view(w, path, headers);
      assert.equal(res.status, 302);
      const to = new URL(res.headers.get('location')!);
      assert.equal(to.origin, new URL(config.publicBaseUrl).origin);
      assert.equal(to.pathname, `/p/${w.page.slug}`);
      assert.equal(to.search, `?m=${w.message.id}`);
    }
  }
  for (const path of ['/r/m_unknown', '/r/https:%2F%2Fevil.example', '/r/%2F%2Fevil.example', `/r/${w.prospect.id}`, `/r/${'m'.repeat(200)}`]) {
    const res = await view(w, path);
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('location'), null);
  }
  // An inbound message id is not a tracked link.
  const inbound = await insert('messages', { id: newId('m'), test_id: w.test.id, direction: 'in', channel: 'email', body: 'hi', status: 'received', created_at: now() });
  assert.equal((await view(w, `/r/${inbound.id}`)).status, 404);
});

// ---------- sign-up ----------

test('a sign-up by fetch is recorded with its attribution and answers JSON', async () => {
  const w = await world();
  const res = await signup(w, { email: '  Dana@Example.COM ', answer: 'A shared inbox', m: w.message.id }, JSON_FORM);
  assert.equal(res.status, 200);
  assertHardened(res, 'sign-up');
  assert.deepEqual(await res.json(), { ok: true });
  const [e] = await events(w.test.id, 'signup');
  assert.equal(e.page_id, w.page.id);
  assert.deepEqual([e.message_id, e.variant_id, e.prospect_id], [w.message.id, w.variant.id, w.prospect.id]);
  assert.deepEqual(JSON.parse(e.data_json!), { email: 'dana@example.com', answer: 'A shared inbox' });
});

test('a plain form post gets a thank-you page, with attribution from the cookie', async () => {
  const w = await world();
  const res = await signup(w, { email: 'sam@example.com', answer: '' }, { ...FORM, cookie: `pivot_m=${w.message.id}` });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/html/);
  assert.match(res.headers.get('content-security-policy')!, /script-src 'none'/);
  assertHardened(res, 'thank-you');
  assert.match(await res.text(), /Request received/);
  const [e] = await events(w.test.id, 'signup');
  assert.equal(e.message_id, w.message.id);
  assert.equal(e.variant_id, w.variant.id);
});

test('a JSON body works too, and a sign-up with no attribution is still recorded', async () => {
  const w = await world();
  const res = await app.request(
    `/p/${w.page.slug}/signup`,
    { method: 'POST', headers: { ...BROWSER, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'j@example.com', m: 'm_made_up', answer: { nested: true } }) },
    from(w.address),
  );
  assert.deepEqual(await res.json(), { ok: true });
  const [e] = await events(w.test.id, 'signup');
  assert.deepEqual([e.message_id, e.variant_id, e.prospect_id], [null, null, null]);
  assert.deepEqual(JSON.parse(e.data_json!), { email: 'j@example.com', answer: '' });
});

test('one sign-up per person per page, whatever they do to the address', async () => {
  const w = await world();
  assert.equal((await signup(w, { email: 'dup@example.com', answer: 'first' })).status, 200);
  for (const email of ['DUP@example.com ', 'dup+one@example.com', 'dup+two@EXAMPLE.com', '\uff44\uff55\uff50@example.com']) {
    assert.equal((await signup(w, { email, answer: 'again' })).status, 200, email);
  }
  const rows = await events(w.test.id, 'signup');
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].data_json!).answer, 'first');

  await signup(w, { email: 'jane.doe@gmail.com' });
  await signup(w, { email: 'janedoe+x@googlemail.com' });
  await signup(w, { email: 'j.a.n.e.d.o.e@gmail.com' });
  assert.equal((await events(w.test.id, 'signup')).length, 2);

  // The same person on another test's page is a separate sign-up.
  const other = await world();
  await signup(other, { email: 'dup@example.com' });
  assert.equal((await events(other.test.id, 'signup')).length, 1);
  assert.equal(emailIdentity('a.b+c@example.com'), 'a.b@example.com');
});

test('the same sign-up sent many times at once is stored once', async () => {
  const w = await world();
  const { app: a } = harness({ limiter: createRateLimiter() });
  const results = await Promise.all(Array.from({ length: 8 }, () => signup(w, { email: 'race@example.com' }, JSON_FORM, w.address, a)));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal((await events(w.test.id, 'signup')).length, 1);
});

test('a filled honeypot looks like success and stores nothing', async () => {
  const w = await world();
  const res = await signup(w, { email: 'bot@example.com', ref_code_2: 'http://spam.example' }, JSON_FORM);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal((await events(w.test.id)).length, 0);
});

test('bad emails are refused, and nothing typed is echoed back', async () => {
  const w = await world();
  const bad = [
    '', 'nope', 'a@b', '@example.com', 'a b@example.com', 'a@exa mple.com', 'a@@example.com', 'a@example..com', '<script>@example.com',
    `${'x'.repeat(250)}@example.com`, `${'x'.repeat(70)}@example.com`, 'a\u0000b@example.com', 'a\u200bb@example.com', '.a@example.com', 'a.@example.com',
    'a@-example.com', 'a@example.com\r\nBcc: victim@example.org', '"a"@example.com', 'a@[127.0.0.1]',
  ];
  for (const email of bad) {
    assert.equal(cleanEmail(email), null, JSON.stringify(email));
    const res = await signup(w, { email }, JSON_FORM, freshAddress());
    assert.equal(res.status, 400, JSON.stringify(email));
    assert.equal(((await res.json()) as { ok: boolean }).ok, false);
  }
  const plain = await signup(w, { email: '<script>alert(1)</script>', answer: '<img src=x onerror=alert(2)>', m: '"><svg onload=alert(3)>' }, FORM, freshAddress());
  assert.equal(plain.status, 400);
  assertHardened(plain, '400');
  const html = await plain.text();
  assert.match(html, /Check your email address/);
  assert.ok(!html.includes('<script'));
  assert.ok(!/alert\(/.test(html));
  assert.equal((await events(w.test.id)).length, 0);
  assert.equal(cleanEmail('First.Last+tag@sub.example.co.uk'), 'first.last+tag@sub.example.co.uk');
  assert.equal(cleanEmail(42), null);
  assert.equal(cleanEmail(['a@example.com']), null);
});

test('the answer is stored as plain data, capped in length', async () => {
  const w = await world();
  const answer = `<script>alert(1)</script>\u0000\n${'y'.repeat(2000)}`;
  await signup(w, { email: 'long@example.com', answer });
  const data = JSON.parse((await events(w.test.id, 'signup'))[0].data_json!);
  assert.equal(data.answer.length, 500);
  assert.ok(data.answer.startsWith('<script>alert(1)</script> y'));
});

test('oversized bodies are refused, with or without an honest Content-Length', async () => {
  const w = await world();
  const res = await signup(w, { email: 'big@example.com', answer: 'z'.repeat(20_000) }, JSON_FORM);
  assert.equal(res.status, 413);
  assertHardened(res, '413');

  // A streamed body that never says how long it is: reading stops at the cap.
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1;
      if (sent > 2000) return controller.close();
      controller.enqueue(new TextEncoder().encode(sent === 1 ? 'email=big2@example.com&answer=' : 'z'.repeat(1024)));
    },
  });
  const req = new Request(`http://localhost/p/${w.page.slug}/signup`, { method: 'POST', headers: JSON_FORM, body: stream, duplex: 'half' } as RequestInit);
  const streamed = await app.request(req, undefined, from(w.address));
  assert.equal(streamed.status, 413);
  assert.ok(sent < 50, `stopped reading early (read ${sent} chunks)`);
  assert.equal((await events(w.test.id)).length, 0);
});

test('a form on another site cannot sign a visitor up', async () => {
  const w = await world();
  const res = await signup(w, { email: 'victim@example.com' }, { ...FORM, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.equal((await events(w.test.id)).length, 0);
  assert.equal((await signup(w, { email: 'me@example.com' }, { ...FORM, 'sec-fetch-site': 'same-origin' })).status, 200);
});

test('sign-ups are rate limited per address, and the limit cannot be dodged with headers', async () => {
  const w = await world();
  const address = freshAddress();
  const post = (i: number, headers: Record<string, string> = {}, addr = address) => signup(w, { email: `p${i}@example.com` }, { ...JSON_FORM, ...headers }, addr);
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) statuses.push((await post(i)).status);
  assert.deepEqual(statuses, [...Array(10).fill(200), 429, 429]);
  const limited = await post(50);
  assertHardened(limited, '429');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await post(99, {}, freshAddress())).status, 200, 'another address is not affected');
  // Forwarded headers are not believed unless PIVOT_TRUST_PROXY=1.
  assert.equal((await post(100, { 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '9.9.9.9', forwarded: 'for=9.9.9.9' })).status, 429);
  assert.equal((await events(w.test.id, 'signup')).length, 11);
  // The plain-form answer is a page, not JSON, and is hardened too.
  const html = await signup(w, { email: 'x@example.com' }, FORM, address);
  assert.equal(html.status, 429);
  assert.match(await html.text(), /Too many requests/);
});

test('guessing page names uses up the same allowance as signing up', async () => {
  const w = await world();
  const address = freshAddress();
  for (let i = 0; i < 10; i++) {
    assert.equal((await signup(w, { email: 'a@example.com' }, JSON_FORM, address, app, `/p/guess-${i}/signup`)).status, 404);
  }
  assert.equal((await signup(w, { email: 'real@example.com' }, JSON_FORM, address)).status, 429);
});

test('two public processes share one sign-up limit', async () => {
  const w = await world();
  const address = freshAddress();
  const a = harness().app;
  const b = harness().app;
  const statuses: number[] = [];
  for (let i = 0; i < 14; i++) statuses.push((await signup(w, { email: `s${i}@example.com` }, JSON_FORM, address, i % 2 ? a : b)).status);
  assert.equal(statuses.filter((s) => s === 200).length, 10);
  assert.deepEqual(statuses.slice(10), [429, 429, 429, 429]);
});

// ---------- behind a proxy ----------

test('with PIVOT_TRUST_PROXY=1 the address is the hop the proxy wrote, and cookies are Secure', async () => {
  const w = await world();
  const { app: a } = harness({ trustProxy: () => true });
  const proxy = '10.0.0.5';
  const post = (i: number, xff: string) => signup(w, { email: `t${i}@example.com` }, { ...JSON_FORM, 'x-forwarded-for': xff }, proxy, a);
  const client = freshAddress();
  for (let i = 0; i < 10; i++) assert.equal((await post(i, client)).status, 200);
  assert.equal((await post(10, client)).status, 429);
  // The first hop is whatever the client typed; it does not get a fresh allowance.
  assert.equal((await post(11, `1.2.3.4, ${client}`)).status, 429);
  assert.equal((await post(12, `${client}, ${freshAddress()}`)).status, 200, 'a different real client behind the same proxy is fine');

  const https = await view(w, `/p/${w.page.slug}?m=${w.message.id}`, { ...BROWSER, 'x-forwarded-for': freshAddress(), 'x-forwarded-proto': 'https' }, proxy, a);
  assert.match(https.headers.get('set-cookie')!, /;\s*Secure/i);
  assert.match(https.headers.get('strict-transport-security')!, /max-age=\d+/);
  const http = await view(w, `/p/${w.page.slug}?m=${w.message.id}`, { ...BROWSER, 'x-forwarded-for': freshAddress(), 'x-forwarded-proto': 'http' }, proxy, a);
  assert.ok(!/;\s*Secure/i.test(http.headers.get('set-cookie')!));
});

test('the real environment variable is what the default app reads', async () => {
  const w = await world();
  const before = process.env.PIVOT_TRUST_PROXY;
  try {
    delete process.env.PIVOT_TRUST_PROXY;
    const plain = await publicApp.request(`/p/${w.page.slug}?m=${w.message.id}`, { headers: { ...BROWSER, 'x-forwarded-proto': 'https' } }, from(freshAddress()));
    assert.ok(!/;\s*Secure/i.test(plain.headers.get('set-cookie')!), 'X-Forwarded-Proto is not believed by default');
    assert.equal(plain.headers.get('strict-transport-security'), null);
    process.env.PIVOT_TRUST_PROXY = '1';
    const trusted = await publicApp.request(`/p/${w.page.slug}?m=${w.message.id}`, { headers: { ...BROWSER, 'x-forwarded-proto': 'https' } }, from(freshAddress()));
    assert.match(trusted.headers.get('set-cookie')!, /;\s*Secure/i);
    process.env.PIVOT_TRUST_PROXY = 'true';
    const loose = await publicApp.request(`/p/${w.page.slug}?m=${w.message.id}`, { headers: { ...BROWSER, 'x-forwarded-proto': 'https' } }, from(freshAddress()));
    assert.ok(!/;\s*Secure/i.test(loose.headers.get('set-cookie')!), 'only the value 1 turns it on');
  } finally {
    if (before === undefined) delete process.env.PIVOT_TRUST_PROXY;
    else process.env.PIVOT_TRUST_PROXY = before;
  }
});

// ---------- a test's own domain ----------

async function ownDomain(w: World, hostname: string, status: 'active' | 'pending' = 'active') {
  await insert('domains', { hostname, test_id: w.test.id, status, created_at: now() });
  return hostname;
}
const onHost = (host: string, extra: Record<string, string> = {}) => ({ ...BROWSER, host, ...extra });

test('on its own domain a test serves its page at /, takes sign-ups at /signup and follows /r links', async () => {
  const w = await world();
  const host = await ownDomain(w, `ledgerline-${seq}.example`);

  const res = await view(w, `/?m=${w.message.id}`, onHost(host));
  assert.equal(res.status, 200);
  assertHardened(res, 'own domain page');
  const html = await res.text();
  assert.match(html, /<form id="request" method="post" action="\/signup">/);
  assert.ok(!html.includes(`/p/${w.page.slug}`));
  assert.match(html, /Close the month without chasing receipts/);
  const [seen] = await events(w.test.id, 'page_view');
  assert.equal(seen.page_id, w.page.id);
  assert.equal(seen.message_id, w.message.id);

  // Host matching: case and port do not matter.
  assert.equal((await view(w, '/', onHost(`${host.toUpperCase()}:8443`), freshAddress())).status, 200);

  const posted = await signup(w, { email: 'own@example.com', answer: 'hello' }, { ...FORM, host }, w.address, app, '/signup');
  assert.equal(posted.status, 200);
  assert.match(await posted.text(), /Request received/);
  const [s] = await events(w.test.id, 'signup');
  assert.equal(s.page_id, w.page.id);
  assert.equal(JSON.parse(s.data_json!).email, 'own@example.com');

  const refused = await signup(w, { email: 'nope' }, { ...FORM, host }, w.address, app, '/signup');
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /<a class="back" href="\/">/);

  const link = await view(w, `/r/${w.message.id}`, onHost(host));
  assert.equal(link.status, 302);
  assert.equal(link.headers.get('location'), `/?m=${w.message.id}`, 'a relative redirect: the host is never echoed');
  assert.equal((await events(w.test.id, 'link_click')).length, 1);
});

test('everything else on a test\'s own domain is 404', async () => {
  const w = await world();
  const other = await world();
  const host = await ownDomain(w, `only-${seq}.example`);
  const { app: a } = harness({ webhookSecret: () => SECRET });
  const gets = [`/p/${w.page.slug}`, `/p/${other.page.slug}`, '/signup', '/r/', '/r/a/b', `/r/${other.message.id}`, '/api/tests', '/healthz', '/metrics', '/index.html', '//', '/p', '/signup/', '/%2e%2e/p'];
  for (const path of gets) {
    const res = await view(w, path, onHost(host), w.address, a);
    assert.equal(res.status, 404, path);
    assertHardened(res, path);
  }
  for (const [method, path] of [['POST', '/'], ['POST', `/p/${w.page.slug}/signup`], ['POST', '/webhooks/instantly'], ['PUT', '/signup'], ['DELETE', '/'], ['POST', `/r/${w.message.id}`]]) {
    const res = await a.request(path, { method, headers: { ...FORM, host, authorization: `Bearer ${SECRET}` }, body: method === 'DELETE' ? undefined : 'email=a@example.com' }, from(w.address));
    assert.equal(res.status, 404, `${method} ${path}`);
    assertHardened(res, `${method} ${path}`);
  }
  assert.equal((await events(w.test.id)).length, 0);
  assert.equal((await events(other.test.id)).length, 0);
});

test('a domain that is not active, or not ours, behaves like any other host', async () => {
  const w = await world();
  const pending = await ownDomain(w, `pending-${seq}.example`, 'pending');
  for (const host of [pending, 'unknown.example', 'evil.example:80', '[::1]:4747', 'a..b', `${'a'.repeat(400)}.example`, "x' OR '1'='1"]) {
    assert.equal((await view(w, '/', onHost(host), freshAddress())).status, 404, host);
    assert.equal((await view(w, `/p/${w.page.slug}`, onHost(host), freshAddress())).status, 200, host);
  }
  // A domain with no page yet.
  const bare = await world('retired');
  const host = await ownDomain(bare, `bare-${seq}.example`);
  assert.equal((await view(bare, '/', onHost(host))).status, 404);
  assert.equal((await signup(bare, { email: 'a@example.com' }, { ...FORM, host }, bare.address, app, '/signup')).status, 404);
});

test('X-Forwarded-Host picks the domain only when the proxy is trusted', async () => {
  const w = await world();
  const host = await ownDomain(w, `fwd-${seq}.example`);
  const spoof = { ...BROWSER, host: 'pivot.internal', 'x-forwarded-host': host };
  assert.equal((await view(w, '/', spoof)).status, 404, 'not trusted: the forwarded host is ignored');
  assert.equal((await view(w, `/p/${w.page.slug}`, spoof)).status, 200);

  const { app: trusting } = harness({ trustProxy: () => true });
  assert.equal((await view(w, '/', { ...spoof, 'x-forwarded-for': freshAddress() }, '10.0.0.5', trusting)).status, 200);
  // With a chain, the last value is the one our proxy wrote.
  assert.equal((await view(w, '/', { ...BROWSER, 'x-forwarded-host': `${host}, other.example`, 'x-forwarded-for': freshAddress() }, '10.0.0.5', trusting)).status, 404);
});

test('a hostname lookup is remembered briefly, so made-up hosts do not each cost a query', async () => {
  const w = await world();
  const host = `late-${seq}.example`;
  let t = Date.parse('2026-03-01T10:00:00Z');
  const { app: a } = harness({ domainCacheMs: 30_000, now: () => t });
  assert.equal((await view(w, '/', onHost(host), w.address, a)).status, 404);
  await ownDomain(w, host);
  assert.equal((await view(w, '/', onHost(host), w.address, a)).status, 404, 'still the remembered answer');
  t += 31_000;
  assert.equal((await view(w, '/', onHost(host), w.address, a)).status, 200);
});

test('mounted inside another app it leaves that app\'s routes and headers alone', async () => {
  const w = await world();
  const host = await ownDomain(w, `mounted-${seq}.example`);
  const outer = new Hono();
  outer.route('/', harness().app);
  outer.get('/api/tests', (c) => c.json({ private: true }));
  outer.all('*', (c) => c.text('dashboard'));

  const ui = await outer.request('/anything', { headers: BROWSER }, from(w.address));
  assert.equal(await ui.text(), 'dashboard');
  assert.equal(ui.headers.get('content-security-policy'), null, 'the other app sets its own policy');
  assert.equal((await outer.request(`/p/${w.page.slug}`, { headers: BROWSER }, from(w.address))).status, 200);
  assert.equal((await (await outer.request('/api/tests', { headers: BROWSER }, from(w.address))).json() as { private: boolean }).private, true);

  // On a test's own domain nothing of the other app is reachable, because the public routes were mounted first.
  for (const path of ['/api/tests', '/anything']) {
    const res = await outer.request(path, { headers: onHost(host) }, from(w.address));
    assert.equal(res.status, 404, path);
    assert.equal(await res.text(), 'Not found');
  }
  assert.equal((await outer.request('/', { headers: onHost(host) }, from(w.address))).status, 200);
});

// ---------- failures ----------

test('an internal failure is a plain 500 with the headers and no detail', async () => {
  const w = await world();
  const { app: a } = harness({
    limiter: { hit: async () => { throw new Error(`boom at /srv/pivot/src/secret.ts for dana@example.com ${w.test.id}`); }, cleanup: async () => 0, forget: () => {} },
  });
  const res = await signup(w, { email: 'x@example.com' }, FORM, w.address, a);
  assert.equal(res.status, 500);
  assertHardened(res, '500');
  const body = await res.text();
  assert.equal(body, 'Something went wrong. Try again in a moment.');
  // A page is still served when counting fails.
  const page = await view(w, undefined, BROWSER, w.address, a);
  assert.equal(page.status, 200);
  assert.equal((await events(w.test.id)).length, 0);
});

// ---------- the webhook ----------

const hook = (a: App, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }, address = '192.0.2.10', path = '/webhooks/instantly') =>
  a.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }, from(address));

const replyPayload = {
  timestamp: '2026-02-11T15:04:05.000Z',
  event_type: 'reply_received',
  workspace: 'ws-uuid',
  campaign_id: 'camp-123',
  campaign_name: 'Ledgerline v1',
  lead_email: 'Dana@Example.com',
  email_account: 'me@sender.example',
  email_id: 'email-uuid-1',
  reply_subject: 'Re: receipts',
  reply_text: 'Yes, tell me more.\n\nOn Tue, someone wrote:\n> hi',
  reply_html: '<div>Yes, tell me more.</div>',
};

test('with no secret configured the webhook route does not exist', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => '' });
  const attempts: Record<string, string>[] = [{}, { authorization: 'Bearer ' }, { authorization: `Bearer ${SECRET}` }, { 'x-pivot-webhook-secret': '' }];
  for (const headers of attempts) {
    const res = await hook(a, replyPayload, headers);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'Not found');
    assertHardened(res, 'unconfigured webhook');
  }
  assert.equal(inbound.length, 0);
  // And the default app reads PIVOT_WEBHOOK_SECRET, which tests never set.
  assert.equal(process.env.PIVOT_WEBHOOK_SECRET, undefined);
  assert.equal((await publicApp.request('/webhooks/instantly', { method: 'POST', body: '{}' }, from(freshAddress()))).status, 404);
});

test('the webhook needs the shared secret, and guessing is rate limited', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  const address = freshAddress();
  const wrong: Record<string, string>[] = [
    {}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${SECRET}x` }, { authorization: `Bearer ${SECRET.slice(0, -1)}` }, { authorization: SECRET },
    { authorization: `Basic ${SECRET}` }, { 'x-pivot-webhook-secret': '' }, { 'x-pivot-webhook-secret': SECRET.toUpperCase() }, { authorization: `Bearer ${'a'.repeat(5000)}` },
  ];
  for (const headers of wrong) {
    const res = await hook(a, replyPayload, headers, address);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.deepEqual(await res.json(), { ok: false });
    assertHardened(res, '401');
  }
  assert.equal((await hook(a, replyPayload, {}, address, '/webhooks/instantly?secret=nope')).status, 401);
  // Ten failures used: further guesses from this address are turned away...
  const limited = await hook(a, replyPayload, { authorization: 'Bearer guess' }, address);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(inbound.length, 0);
  // ...but the provider, with the right secret, is never locked out by someone else's guessing.
  assert.equal((await hook(a, replyPayload, { authorization: `Bearer ${SECRET}` }, address)).status, 200);
  assert.equal(inbound.length, 1);
});

test('the secret may come as a bearer token, a header or a query parameter', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  assert.equal((await hook(a, replyPayload, { authorization: `Bearer ${SECRET}` })).status, 200);
  assert.equal((await hook(a, replyPayload, { 'x-pivot-webhook-secret': SECRET })).status, 200);
  assert.equal((await hook(a, replyPayload, {}, '192.0.2.10', `/webhooks/instantly?secret=${SECRET}`)).status, 200);
  assert.equal(inbound.length, 3);
  // Not reachable by GET, and the secret is not a way in to anything else.
  assert.equal((await a.request(`/webhooks/instantly?secret=${SECRET}`, {}, from('192.0.2.10'))).status, 404);
});

test('a reply, a bounce and an unsubscribe are mapped and handed to ingestInbound', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  const res = await hook(a, replyPayload);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assertHardened(res, 'webhook 200');
  assert.deepEqual(inbound[0], {
    provider: 'instantly',
    externalId: 'email-uuid-1',
    kind: 'reply',
    fromEmail: 'dana@example.com',
    campaignId: 'camp-123',
    subject: 'Re: receipts',
    body: 'Yes, tell me more.\n\nOn Tue, someone wrote:\n> hi',
    receivedAt: '2026-02-11T15:04:05.000Z',
  });

  await hook(a, { event_type: 'email_bounced', campaign_id: 'camp-123', lead_email: 'gone@example.com', timestamp: '2026-02-11T16:00:00Z', email_id: 'sent-email-9' });
  assert.deepEqual(inbound[1], {
    provider: 'instantly', externalId: 'instantly-bounced:camp-123:gone@example.com', kind: 'bounce', fromEmail: 'gone@example.com', campaignId: 'camp-123', receivedAt: '2026-02-11T16:00:00.000Z',
  });

  await hook(a, { event_type: 'lead_unsubscribed', campaign_id: 'camp-123', lead_email: 'stop@example.com' });
  assert.deepEqual(inbound[2], { provider: 'instantly', externalId: 'instantly-unsubscribed:camp-123:stop@example.com', kind: 'unsubscribe', fromEmail: 'stop@example.com', campaignId: 'camp-123' });
});

test('the same event delivered twice is handed over with the same id, and both get 200', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  const rowsOfOurs = async () => [await count('SELECT COUNT(*)::int AS n FROM event_once'), await count('SELECT COUNT(*)::int AS n FROM events'), await count('SELECT COUNT(*)::int AS n FROM messages')];
  const before = await rowsOfOurs();
  const noId = { ...replyPayload, email_id: undefined };
  for (const payload of [replyPayload, replyPayload, noId, noId]) assert.equal((await hook(a, payload)).status, 200);
  assert.equal(inbound.length, 4);
  assert.equal(inbound[0].externalId, inbound[1].externalId);
  assert.equal(inbound[2].externalId, inbound[3].externalId);
  assert.match(inbound[2].externalId, /^instantly-webhook:[0-9a-f]{40}$/);
  assert.notEqual(inbound[0].externalId, inbound[2].externalId);
  // The edge keeps no record of deliveries: storing once is ingestInbound's job.
  assert.deepEqual(await rowsOfOurs(), before);
});

test('events it does not understand are acknowledged and not ingested', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  const odd: unknown[] = [
    { event_type: 'email_opened', lead_email: 'a@example.com' },
    { event_type: 'campaign_completed', campaign_id: 'c' },
    { event_type: 'reply_received' },
    { event_type: 'reply_received', lead_email: 'not an email' },
    { event_type: 'reply_received', lead_email: { $ne: null } },
    { event_type: { toString: 'x' }, lead_email: 'a@example.com' },
    { event_type: '__proto__', lead_email: 'a@example.com' },
    { event_type: 'constructor', lead_email: 'a@example.com' },
    {}, [], null, 42, 'reply_received', [[['x']]],
    '{not json', '', '\u0000',
  ];
  for (const payload of odd) {
    const res = await hook(a, payload);
    assert.equal(res.status, 200, JSON.stringify(payload));
    assert.deepEqual(await res.json(), { ok: true });
  }
  assert.equal(inbound.length, 0);
});

test('what a webhook carries is cleaned before it is handed on', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  await hook(a, {
    event_type: 'Reply Received',
    data: { lead_email: ' Lee@Example.com ', campaign_id: 'c\u00001', email_id: 'e\u0000\n1' },
    reply_subject: `Re:\u0000 hi\r\n${'s'.repeat(2000)}`,
    reply_html: `<p>Line one</p><script>alert(1)</script><p>Line\u0000 two</p>${'x'.repeat(100_000)}`,
    timestamp: 'not a date',
  });
  const [e] = inbound;
  assert.equal(e.kind, 'reply');
  assert.equal(e.fromEmail, 'lee@example.com');
  assert.equal(e.campaignId, 'c 1');
  assert.equal(e.externalId, 'e 1');
  assert.ok(e.subject!.length <= 500);
  assert.ok(!JSON.stringify(e).includes('\\u0000'), 'no NUL reaches the database');
  assert.ok(e.body!.startsWith('Line one'));
  assert.ok(!e.body!.includes('<'));
  assert.ok(e.body!.length <= 20_000);
  assert.equal(e.receivedAt, undefined);

  // The shape of Instantly's API email objects is understood too.
  assert.deepEqual(parseInstantlyEvent({ event: 'reply', id: 'api-1', lead: 'api@example.com', subject: 'Re: x', body: { text: 'ok', html: '<b>ok</b>' }, timestamp_email: '2026-02-01T00:00:00Z', campaign_id: 'c' }), {
    event: { provider: 'instantly', externalId: 'api-1', kind: 'reply', fromEmail: 'api@example.com', campaignId: 'c', subject: 'Re: x', body: 'ok', receivedAt: '2026-02-01T00:00:00.000Z' },
  });
  assert.deepEqual(parseInstantlyEvent({ event_type: 'email_opened' }), { ignored: 'event type not handled', eventType: 'email_opened' });
});

test('several events in one delivery are each handed on, up to a cap', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  const many = Array.from({ length: 150 }, (_, i) => ({ ...replyPayload, email_id: `batch-${i}` }));
  assert.equal((await hook(a, many)).status, 200);
  assert.equal(inbound.length, 100);
});

test('an oversized webhook body is refused before it is parsed', async () => {
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET });
  const res = await hook(a, { ...replyPayload, reply_text: 'x'.repeat(600_000) });
  assert.equal(res.status, 413);
  assertHardened(res, 'webhook 413');
  // Deeply nested JSON within the cap does not take the process down.
  const deep = `${'['.repeat(50_000)}${']'.repeat(50_000)}`;
  assert.ok([200, 500].includes((await hook(a, deep)).status));
  assert.equal((await hook(a, replyPayload)).status, 200);
  assert.equal(inbound.length, 1);
});

test('when storing fails the provider is told to retry, and told nothing else', async () => {
  let fail = true;
  const taken: InboundEvent[] = [];
  const { app: a } = harness({
    webhookSecret: () => SECRET,
    ingestInbound: async (event) => {
      if (fail) throw new Error(`insert failed for ${event.fromEmail} at postgres://user:pw@db/pivot`);
      taken.push(event);
      return { stored: true, testId: 't_1' };
    },
  });
  const res = await hook(a, replyPayload);
  assert.equal(res.status, 500);
  assertHardened(res, 'webhook 500');
  assert.equal(await res.text(), '{"ok":false}');
  fail = false;
  assert.equal((await hook(a, replyPayload)).status, 200, 'the retry succeeds');
  assert.equal(taken.length, 1);
});

test('webhook deliveries are rate limited per address', async () => {
  const limiter = createRateLimiter();
  const { app: a, inbound } = harness({ webhookSecret: () => SECRET, limiter });
  const address = freshAddress();
  let last = 200;
  let accepted = 0;
  for (let i = 0; i < 640 && last === 200; i++) {
    last = (await hook(a, { event_type: 'email_opened' }, { authorization: `Bearer ${SECRET}` }, address)).status;
    if (last === 200) accepted++;
  }
  assert.equal(last, 429);
  assert.ok(accepted <= 600 && accepted >= 1, `accepted ${accepted}`);
  assert.equal(inbound.length, 0);
});

test('logs name what happened and never carry an email address or the secret', async () => {
  const script = `
    import { createPublicApp } from './src/public';
    import { closeDb } from './src/db';
    const app = createPublicApp({ webhookSecret: () => ${JSON.stringify(SECRET)}, ingestInbound: async (e) => { if (e.kind === 'bounce') throw new Error('could not store ' + e.fromEmail); return { stored: true, testId: 't_1' }; } });
    const env = { incoming: { socket: { remoteAddress: '203.0.113.50' } } };
    const post = (headers, body, path = '/webhooks/instantly') => app.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env);
    await post({ authorization: 'Bearer wrong-guess-123' }, {});
    await post({ authorization: 'Bearer ${SECRET}' }, { event_type: 'reply_received', lead_email: 'dana@example.com', email_id: 'e1', reply_text: 'hello from dana@example.com' });
    await post({ authorization: 'Bearer ${SECRET}' }, { event_type: 'email_bounced', lead_email: 'gone@example.com' });
    await post({ authorization: 'Bearer ${SECRET}' }, { event_type: 'email_opened', lead_email: 'peek@example.com' });
    await post({}, {}, '/webhooks/instantly?secret=${SECRET}x');
    await closeDb();
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: config.root,
    env: { ...process.env, PIVOT_ENV: 'test', PIVOT_LOG: '1' },
  });
  const out = stdout + stderr;
  const lines = out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  const messages = lines.map((l) => l.msg);
  assert.ok(messages.includes('webhook rejected: wrong or missing secret'));
  assert.ok(messages.includes('webhook event taken in'));
  assert.ok(messages.includes('webhook event could not be stored'));
  assert.ok(messages.includes('webhook event ignored'));
  assert.ok(lines.some((l) => l.msg === 'webhook event ignored' && l.eventType === 'email_opened'));
  assert.ok(!out.includes('@example.com'), 'no email address');
  assert.ok(!out.includes(SECRET), 'no secret');
  assert.ok(!out.includes('wrong-guess-123'), 'no guessed secret either');
  assert.ok(!out.includes('203.0.113.50'), 'no client address');
});

// ---------- small parts ----------

test('addresses and hostnames are put in one canonical form', () => {
  assert.equal(addressKey('203.0.113.9'), '203.0.113.9');
  assert.equal(addressKey(' ::ffff:203.0.113.9 '), '203.0.113.9');
  assert.equal(addressKey('203.0.113.9:51234'), '203.0.113.9');
  assert.equal(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:0db8:0001:0002::1'), '2001:db8:1:2::/64', 'every address in a /64 is one client');
  assert.equal(addressKey('[2001:db8::1]:443'), '2001:db8:0:0::/64');
  assert.equal(addressKey('::1'), '0:0:0:0::/64');
  assert.equal(addressKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  for (const bad of ['', 'unknown', 'example.com', '1.2.3', '999.1.1.1', "1.2.3.4' OR 1=1", 'x'.repeat(100), null, undefined, {}]) assert.equal(addressKey(bad), null);

  assert.equal(cleanHost('Example.COM:8080'), 'example.com');
  assert.equal(cleanHost('example.com.'), 'example.com');
  assert.equal(cleanHost(' shop.example.co.uk '), 'shop.example.co.uk');
  for (const bad of ['', '[::1]:80', 'a b.com', 'exa_mple.com', '-a.com', 'a..b', 'a.com/path', 'a.com@evil.com', 'a.com:port', `${'a'.repeat(260)}.com`, undefined]) assert.equal(cleanHost(bad), null, String(bad));
});

test('the sweep deletes yesterday\'s count-once keys and old salts, and keeps sign-up keys', async () => {
  const w = await world();
  let t = Date.parse('2026-04-10T10:00:00Z');
  const { app: a } = harness({ now: () => t });
  await view(w, undefined, BROWSER, w.address, a);
  await view(w, `/r/${w.message.id}`, BROWSER, w.address, a);
  await signup(w, { email: 'keep@example.com' }, FORM, w.address, a);
  const daily = () => count("SELECT COUNT(*)::int AS n FROM event_once WHERE expires_at LIKE '2026-04-11%'");
  const kept = await count('SELECT COUNT(*)::int AS n FROM event_once WHERE expires_at IS NULL');
  assert.equal(await daily(), 2);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM edge_salts WHERE day = '2026-04-10'"), 1);

  await sweepPublicState(t + 3_600_000);
  assert.equal(await daily(), 2, 'still needed today');
  await sweepPublicState(t + 2 * 86_400_000);
  assert.equal(await daily(), 0);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM edge_salts WHERE day = '2026-04-10'"), 0);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM event_once WHERE expires_at IS NULL'), kept);
  // The events themselves are evidence and are never swept.
  assert.equal((await events(w.test.id)).length, 3);
  // A repeat sign-up long after is still recognised.
  t += 30 * 86_400_000;
  resetPublicMemory();
  await signup(w, { email: 'keep@example.com' }, FORM, freshAddress(), a);
  assert.equal((await events(w.test.id, 'signup')).length, 1);
  await run('DELETE FROM event_once WHERE expires_at IS NOT NULL');
});
