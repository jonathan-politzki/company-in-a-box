// Sending identities: one mailbox per test, one test per domain, the owner's
// own domains never used, the shared mailbox only when allowed. Fakes only.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureWorkspace } from '../access/auth';
import { all, closeDb, count, insert, newId, now, one } from '../core/db';
import { concludeTest } from '../core/engine';
import { decide, pendingApprovals } from '../core/gate';
import { identitySlotsUsedToday, reserveSendSlots, type OutboundSettings } from '../core/guards';
import {
  assignSender,
  DOMAIN_COOLDOWN_DAYS,
  heldBy,
  listIdentities,
  pauseIdentityOfTest,
  READY_WARMUP_SCORE,
  releaseSender,
  retireIdentity,
  senderForTest,
  statusFromProvider,
  syncIdentities,
} from './senders';
import { makeOutreach, NO_MAILBOX_LINE } from '../stages/outreach';
import { makeSend } from '../stages/send';
import { account, ctxFor, fakeApollo, fakeGenerate, fakeInstantly, goodDrafts, outMessages, seedProspects, seedTest, SETTINGS } from '../stages/outbound-testkit';
import type { CampaignSpec } from '../tools/instantly';
import type { BatchSender, SendingIdentity, Test } from '../core/types';

after(() => closeDb());

const DAY = 86_400_000;
let k = 0;
/** A workspace of its own for each test here, so one test's mailboxes are never another's. */
async function workspace(): Promise<string> {
  const id = `ws_snd${(k++).toString(36)}${Date.now().toString(36)}`;
  await ensureWorkspace(id);
  return id;
}
const uniq = () => `${(k++).toString(36)}${Math.random().toString(36).slice(2, 7)}`;

async function identity(ws: string, email: string, over: Partial<SendingIdentity> = {}): Promise<SendingIdentity> {
  const e = email.toLowerCase();
  const ready = { status: 'ready' as const, daily_limit: 20, warmup_score: 100, provider_status: 'active; warm-up on, score 100', pause_reason: null };
  const row: SendingIdentity = { id: newId('si'), workspace_id: ws, provider: 'instantly', email: e, domain: e.split('@')[1], ...ready, last_synced_at: now(), created_at: now(), notes: null };
  return insert<SendingIdentity>('sending_identities', { ...row, ...over });
}

const newTest = async (ws: string): Promise<Test> => (await seedTest(2, { workspace_id: ws })).test;
const newTests = async (ws: string, n: number): Promise<Test[]> => {
  const out: Test[] = [];
  for (let i = 0; i < n; i++) out.push(await newTest(ws));
  return out;
};
const esc = (s: string) => s.replace('.', '\\.');

// Live, each test on its own mailbox: the production defaults for the shared mailbox and no protected domain.
const LIVE: OutboundSettings = { ...SETTINGS, sendMode: 'instantly', sharedSender: 'refuse', dailySendCap: 100_000, publicBaseUrl: 'https://pivot.example-tests.dev' };

/** Draft a batch for a test of this workspace and approve it, as the engine would. */
async function draftFor(ws: string, n: number, settings: OutboundSettings = LIVE, decision: 'approved' | null = 'approved') {
  const { test: t, hypothesis } = await seedTest(2, { workspace_id: ws });
  await seedProspects(t, hypothesis, n);
  const gen = fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
  const result = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...settings, batchSize: n } })(await ctxFor(t));
  const [approval] = await pendingApprovals(t.id);
  if (decision) await decide(approval.id, decision);
  return { t, approval, result };
}

// ---------------------------------------------------------------------------

test('a mailbox is ready only when Instantly says active and the warm-up score is high enough; a protected one never is', () => {
  const a = account('pat@one.test');
  const cases: [Partial<typeof a>, string][] = [
    [{}, 'ready'],
    [{ warmupScore: READY_WARMUP_SCORE - 1 }, 'warming'],
    [{ warmupScore: null }, 'warming'],
    [{ status: 2, statusText: 'paused' }, 'paused'],
    [{ status: -1, statusText: 'connection error' }, 'paused'],
  ];
  for (const [over, status] of cases) assert.equal(statusFromProvider({ ...a, ...over }, []).status, status, JSON.stringify(over));
  const p = statusFromProvider(account('me@mail.owner.test'), ['owner.test']);
  assert.equal(p.status, 'paused');
  assert.match(p.providerStatus, /protected/);
});

test('sync records every mailbox, keeps what Company in a Box decided, and pauses one Instantly no longer lists', async () => {
  const ws = await workspace();
  const d = uniq();
  const list = [account(`a@ready-${d}.test`), account(`b@warm-${d}.test`, { warmupScore: 40 }), account(`C@Off-${d}.test`, { status: 2, statusText: 'paused' }), account(`me@owner-${d}.test`)];
  const instantly = fakeInstantly({ accounts: list });
  const first = await syncIdentities({ workspaceId: ws, instantly, protectedDomains: [`owner-${d}.test`] });
  assert.equal(first.added.length, 4);
  assert.equal(first.ready, 1);
  const by = async () => new Map((await listIdentities(ws, { protectedDomains: [`owner-${d}.test`] })).map((i) => [i.email, i]));
  let m = await by();
  const statuses = ['a@ready', 'b@warm', 'c@off', 'me@owner'].map((e) => m.get(`${e}-${d}.test`)?.status);
  assert.deepEqual(statuses, ['ready', 'warming', 'paused', 'paused'], 'addresses are stored lower-cased');
  assert.equal(m.get(`me@owner-${d}.test`)!.protected, true);
  assert.deepEqual(instantly.calls.map((c) => c.method), ['listAccounts'], 'one read, nothing changed in Instantly');

  // Company in a Box's own decisions survive a sync; a mailbox that left Instantly is paused.
  await retireIdentity(`a@ready-${d}.test`, 'burned');
  const t = await newTest(ws);
  await assignSender(t.id, { email: `b@warm-${d}.test` }).then((r) => assert.equal(r.ok, false, 'a warming mailbox is not assigned'));
  const again = await syncIdentities({ workspaceId: ws, instantly: fakeInstantly({ accounts: list.slice(0, 3) }), protectedDomains: [`owner-${d}.test`] });
  assert.deepEqual(again.missing, [`me@owner-${d}.test`]);
  m = await by();
  assert.equal(m.get(`a@ready-${d}.test`)!.status, 'retired');
  assert.equal(m.get(`me@owner-${d}.test`)!.providerStatus, 'not in Instantly any more');
});

test('a test gets its own mailbox, keeps it, and no two active tests ever share a domain', async () => {
  const ws = await workspace();
  const d = uniq();
  // Two mailboxes on one domain, one on another.
  await identity(ws, `a@one-${d}.test`);
  await identity(ws, `b@one-${d}.test`);
  await identity(ws, `c@two-${d}.test`);
  const [t1, t2, t3] = await newTests(ws, 3);
  const [r1, r2, r3] = [await assignSender(t1.id), await assignSender(t2.id), await assignSender(t3.id)];
  assert.ok(r1.ok && r2.ok);
  assert.notEqual(r1.identity.domain, r2.identity.domain);
  assert.equal(r3.ok, false, 'the second mailbox on a held domain is not a free domain');
  if (!r3.ok) assert.match(r3.reason, /free domain/);
  const again = await assignSender(t1.id);
  assert.ok(again.ok && !again.fresh && again.identity.id === r1.identity.id, 'asking again returns what it holds');

  // Asking for the other mailbox on a held domain by name is refused too.
  const holder = r1.identity.domain === `one-${d}.test` ? r1 : r2;
  assert.ok(holder.ok);
  const named = await assignSender(t3.id, { email: holder.identity.email === `a@one-${d}.test` ? `b@one-${d}.test` : `a@one-${d}.test` });
  assert.equal(named.ok, false);
  if (!named.ok) assert.match(named.reason, /held by the test/);
});

test('under concurrency, every test asking at once gets a different domain, and the surplus gets none', async () => {
  const ws = await workspace();
  const d = uniq();
  for (let i = 0; i < 4; i++) {
    await identity(ws, `a@c${i}-${d}.test`);
    await identity(ws, `b@c${i}-${d}.test`);
  }
  const tests = await Promise.all(Array.from({ length: 10 }, () => newTest(ws)));
  const results = await Promise.all(tests.map((t) => assignSender(t.id)));
  const won = results.filter((r) => r.ok);
  assert.equal(won.length, 4, 'one test per domain, four domains');
  const domains = won.map((r) => (r.ok ? r.identity.domain : ''));
  assert.equal(new Set(domains).size, 4);
  // The database agrees, whatever the code believed.
  const held = await all<{ domain: string; n: number }>(`SELECT domain, COUNT(*)::int AS n FROM test_senders WHERE domain LIKE ? GROUP BY domain`, `%-${d}.test`);
  assert.ok(held.every((h) => Number(h.n) === 1));
  // And refuses a second hold on a domain outright.
  const loser = tests.find((t, i) => !results[i].ok)!;
  await assert.rejects(insert('test_senders', { test_id: loser.id, identity_id: won[0].ok ? won[0].identity.id : '', domain: domains[0], assigned_by: 'pivot', assigned_at: now() }));
});

test('a protected domain is never assigned, by name or otherwise, and a held one stops sending the moment it is protected', async () => {
  const ws = await workspace();
  const d = uniq();
  const owner = `owner-${d}.test`;
  await identity(ws, `me@${owner}`);
  await identity(ws, `me@mail.${owner}`);
  const t = await newTest(ws);
  const auto = await assignSender(t.id, { protectedDomains: [owner] });
  assert.equal(auto.ok, false);
  for (const email of [`me@${owner}`, `me@mail.${owner}`]) {
    const r = await assignSender(t.id, { email, by: 'person', protectedDomains: [owner] });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /protected/);
  }
  assert.equal(await heldBy(t.id), null);

  // Assigned before the owner listed the domain: it cannot send once it is listed.
  const ok = await assignSender(t.id, { email: `me@${owner}`, protectedDomains: [] });
  assert.ok(ok.ok);
  const res = await senderForTest(t, { ...LIVE, protectedDomains: [owner] });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.reason, /protected domain/);
});

test('the shared mailbox is a fallback only when the owner allowed it', async () => {
  const ws = await workspace();
  const t = await newTest(ws);
  // The default (config in tests: nothing set) refuses.
  const def = await senderForTest(t, { instantlySendingAccount: 'sam@shared.test' });
  assert.equal(def.ok, false);
  if (!def.ok) assert.match(def.reason, /no sending mailbox of its own.*pivot senders sync.*pivot senders assign/s);
  const allowed = await senderForTest(t, { instantlySendingAccount: 'Sam@Shared.test', sharedSender: 'allow' });
  assert.ok(allowed.ok && allowed.sender.shared && allowed.sender.email === 'sam@shared.test' && allowed.identity === null);
  // Allowed, but on a protected domain: still refused.
  const guarded = await senderForTest(t, { instantlySendingAccount: 'sam@shared.test', sharedSender: 'allow', protectedDomains: ['shared.test'] });
  assert.equal(guarded.ok, false);
});

test('a domain a test sent from cools down before another test may have it; one that sent nothing is free at once', async () => {
  const ws = await workspace();
  const d = uniq();
  await identity(ws, `a@cool-${d}.test`);
  const [t1, t2, t3] = await newTests(ws, 3);
  const r1 = await assignSender(t1.id);
  assert.ok(r1.ok);
  // It sent one email: a slot under the cap carries its identity.
  await reserveSendSlots([newId('m')], { testId: t1.id, identity: { id: r1.identity.id, dailyLimit: 20 } });
  await concludeTest(t1.id, 'no_pull', 'nothing came back');
  assert.equal(await heldBy(t1.id), null, 'concluding lets the mailbox go, in the same transaction');
  const release = (await one<{ cooldown_until: string; sent: number; reason: string }>('SELECT * FROM sender_releases WHERE test_id = ?', t1.id))!;
  assert.equal(release.sent, 1);
  assert.match(release.reason, /concluded/);
  const days = (new Date(release.cooldown_until).getTime() - Date.now()) / DAY;
  assert.ok(days > DOMAIN_COOLDOWN_DAYS - 0.01 && days <= DOMAIN_COOLDOWN_DAYS, `${days} days`);

  const soon = await assignSender(t2.id);
  assert.equal(soon.ok, false);
  if (!soon.ok) assert.match(soon.reason, /cooling down/);
  const view = (await listIdentities(ws)).find((i) => i.email === `a@cool-${d}.test`)!;
  assert.match(view.unavailable ?? '', /cools down/);
  const later = await assignSender(t2.id, { now: new Date(Date.now() + (DOMAIN_COOLDOWN_DAYS + 1) * DAY) });
  assert.ok(later.ok, 'after the cool-down it is free again');

  // A hold that sent nothing (a dry run) leaves the domain free at once.
  await releaseSender(t2.id, 'released by a person');
  const free = await assignSender(t3.id, { now: new Date(Date.now() + (DOMAIN_COOLDOWN_DAYS + 1) * DAY) });
  assert.ok(free.ok);
});

test('a governor pause on a mailbox keeps its whole domain from every other test', async () => {
  const ws = await workspace();
  const d = uniq();
  await identity(ws, `a@gov-${d}.test`);
  await identity(ws, `b@gov-${d}.test`);
  const [t1, t2] = await newTests(ws, 2);
  assert.ok((await assignSender(t1.id)).ok);
  const paused = await pauseIdentityOfTest(t1.id, 'the safety governor stopped it');
  assert.equal(paused?.status, 'paused');
  const sf = await senderForTest(t1, LIVE);
  assert.equal(sf.ok, false, 'the test itself cannot send from it either');
  await releaseSender(t1.id, 'released by a person');
  const r = await assignSender(t2.id);
  assert.equal(r.ok, false, 'the sister mailbox on the same domain is not handed out');
  // A sync does not lift Company in a Box's pause.
  await syncIdentities({ workspaceId: ws, instantly: fakeInstantly({ accounts: [account(`a@gov-${d}.test`), account(`b@gov-${d}.test`)] }) });
  assert.equal((await listIdentities(ws)).find((i) => i.email === `a@gov-${d}.test`)!.status, 'paused');
});

// ---------------------------------------------------------------------------
// Drafting and sending.

test('without a mailbox, outreach still drafts but files the approval with an unmissable line; the send pauses with what to do', async () => {
  const ws = await workspace();
  const { t, approval, result } = await draftFor(ws, 3);
  assert.ok(approval.summary.startsWith(NO_MAILBOX_LINE), approval.summary);
  assert.match(approval.summary, /pivot senders sync/);
  assert.match(approval.summary, new RegExp(`pivot senders assign ${t.slug}`));
  assert.equal(JSON.parse(approval.payload_json).sender, null);
  assert.match(result.summary, new RegExp(NO_MAILBOX_LINE));

  const instantly = fakeInstantly();
  const res = await makeSend({ instantly, settings: LIVE })(await ctxFor(t, 'send'));
  assert.equal(instantly.calls.length, 0, 'nothing was asked of Instantly');
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /no sending mailbox of its own/);
  assert.match(res.pause ?? '', /pivot senders sync/);
  assert.ok((await outMessages(t)).every((m) => m.status === 'held'));
});

test('with a mailbox, the batch names it, the campaign sends from it, and the account check is on it', async () => {
  const ws = await workspace();
  const d = uniq();
  const mine = await identity(ws, `pat@idea-${d}.test`);
  const { t, approval, result } = await draftFor(ws, 3);
  const named = JSON.parse(approval.payload_json).sender as BatchSender;
  assert.deepEqual(named, { email: mine.email, domain: mine.domain, identityId: mine.id, shared: false });
  assert.ok(!approval.summary.startsWith(NO_MAILBOX_LINE));
  assert.match(approval.summary, new RegExp(`from ${esc(mine.email)}`));
  assert.match(result.summary, new RegExp(esc(mine.email)));

  // Instantly holds the shared mailbox and this one; only this one may send.
  const paused = fakeInstantly({ accounts: [account(SETTINGS.instantlySendingAccount), account(mine.email, { status: 2, statusText: 'paused' })] });
  const stop = await makeSend({ instantly: paused, settings: LIVE })(await ctxFor(t, 'send'));
  assert.match(stop.pause ?? '', new RegExp(`${esc(mine.email)} is paused in Instantly`));
  assert.deepEqual(paused.calls.map((c) => c.method), ['listAccounts']);

  const instantly = fakeInstantly({ accounts: [account(SETTINGS.instantlySendingAccount), account(mine.email)] });
  const res = await makeSend({ instantly, settings: LIVE })(await ctxFor(t, 'send'));
  assert.equal(res.next, 'signal', res.pause ?? res.summary);
  const specs = instantly.calls.filter((c) => c.method === 'createCampaign').map((c) => c.args[0] as CampaignSpec);
  assert.ok(specs.length >= 1);
  for (const s of specs) assert.equal(s.sendingAccount, mine.email);
  assert.equal(await identitySlotsUsedToday(mine.id), 3);
});

test('a batch approved to go from one mailbox never goes from another', async () => {
  const ws = await workspace();
  const d = uniq();
  const first = await identity(ws, `a@first-${d}.test`);
  const { t } = await draftFor(ws, 2);
  assert.equal((await heldBy(t.id))?.identity.id, first.id);
  await releaseSender(t.id, 'released by a person');
  const second = await identity(ws, `b@second-${d}.test`);
  assert.ok((await assignSender(t.id, { email: second.email })).ok);
  const instantly = fakeInstantly({ accounts: [account(first.email), account(second.email)] });
  const res = await makeSend({ instantly, settings: LIVE })(await ctxFor(t, 'send'));
  assert.equal(instantly.calls.length, 0);
  assert.match(res.pause ?? '', /approved to go from a@first/);
  assert.ok((await outMessages(t)).every((m) => m.status === 'held'));
});

test("a mailbox's own daily limit holds alongside the global cap, across tests", async () => {
  const ws = await workspace();
  const d = uniq();
  const small = await identity(ws, `a@small-${d}.test`, { daily_limit: 3 });
  const { t } = await draftFor(ws, 5);
  assert.equal((await heldBy(t.id))?.identity.id, small.id);
  const instantly = fakeInstantly({ accounts: [account(small.email, { dailyLimit: 3 })] });
  const at = new Date();
  const res = await makeSend({ instantly, settings: LIVE, now: () => at })(await ctxFor(t, 'send'));
  const msgs = await outMessages(t);
  assert.equal(msgs.filter((m) => m.status === 'sent').length, 3);
  assert.equal(msgs.filter((m) => m.status === 'held').length, 2);
  assert.equal(res.next, 'send');
  assert.match(res.summary, /daily limit of 3 for a@small/);
  assert.ok(res.waitUntil && res.waitUntil > at.toISOString());
  for (const s of instantly.calls.filter((c) => c.method === 'createCampaign').map((c) => c.args[0] as CampaignSpec)) assert.ok(s.dailyLimit <= 3);

  // Under the lock: another reservation on the same mailbox today gets nothing; one on another mailbox is unaffected.
  const more = await reserveSendSlots([newId('m'), newId('m')], { identity: { id: small.id, dailyLimit: 3 }, now: at });
  assert.equal(more.granted.length, 0);
  const elsewhere = await reserveSendSlots([newId('m')], { identity: { id: newId('si'), dailyLimit: 3 }, now: at });
  assert.equal(elsewhere.granted.length, 1);
  // Concurrent reservations never pass a mailbox's limit between them.
  const fresh = newId('si');
  const races = await Promise.all(Array.from({ length: 6 }, () => reserveSendSlots([newId('m')], { identity: { id: fresh, dailyLimit: 2 }, now: at })));
  assert.equal(races.reduce((n, r) => n + r.granted.length, 0), 2);
  assert.equal(await identitySlotsUsedToday(fresh, at), 2);
});

test('the list says who holds each mailbox and what it sent today', async () => {
  const ws = await workspace();
  const d = uniq();
  const i = await identity(ws, `a@list-${d}.test`);
  await identity(ws, `b@list2-${d}.test`, { status: 'warming', warmup_score: 30 });
  const t = await newTest(ws);
  assert.ok((await assignSender(t.id)).ok);
  await reserveSendSlots([newId('m'), newId('m')], { testId: t.id, identity: { id: i.id, dailyLimit: 20 } });
  const list = await listIdentities(ws);
  const a = list.find((x) => x.email === i.email)!;
  assert.equal(a.heldBy?.slug, t.slug);
  assert.equal(a.sentToday, 2);
  assert.equal(a.dailyLimit, 20);
  const b = list.find((x) => x.email === `b@list2-${d}.test`)!;
  assert.equal(b.heldBy, null);
  assert.match(b.unavailable ?? '', /warming/);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM test_senders WHERE test_id = ?', t.id), 1);
});
