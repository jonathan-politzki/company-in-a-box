import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb, count, one, run, suppress } from '../core/db';
import { UncertainEffectError, resolveEffect } from '../core/effects';
import { decide, pendingApprovals } from '../core/gate';
import { sendSlotsUsedToday, type OutboundSettings } from '../core/guards';
import { sentToday } from '../market/metrics';
import { InstantlyAuthError, type CampaignSpec, type InstantlyLead } from '../tools/instantly';
import type { Page, StageResult, Test, Variant } from '../core/types';
import { makeOutreach } from './outreach';
import { campaignIdsOf, campaignName, makeSend, type SendDeps } from './send';
import {
  SETTINGS,
  ctxFor,
  draftBatch as draft,
  fakeApollo,
  fakeGenerate,
  fakeInstantly,
  goodDrafts,
  outMessages as out,
  prospectRow,
  seedProspects,
  seedTest,
  type FakeInstantly,
  type Fault,
} from './outbound-testkit';

after(() => closeDb());

// Live settings. The link base must be a public address, or the live guard refuses the link.
const LIVE: OutboundSettings = { ...SETTINGS, sendMode: 'instantly', dailySendCap: 100_000, publicBaseUrl: 'https://pivot.example-tests.dev' };
const draftBatch = (n: number, opts: Parameters<typeof draft>[1] = {}) => draft(n, { settings: LIVE, ...opts });
const calls = (i: FakeInstantly, method: string) => i.calls.filter((c) => c.method === method);
const leadsAdded = (i: FakeInstantly) => calls(i, 'addLeads').flatMap((c) => c.args[1] as InstantlyLead[]);
const sendCtx = (t: Test) => ctxFor(t, 'send');
const live = (instantly: FakeInstantly, over: Partial<SendDeps> = {}) => makeSend({ instantly, settings: LIVE, ...over });
const statuses = async (t: Test) => (await out(t)).map((m) => m.status);
const allHeld = async (t: Test) => assert.ok((await statuses(t)).every((s) => s === 'held'), 'the emails stay held');
const uncertainKey = async (t: Test) => (await one<{ idempotency_key: string }>("SELECT idempotency_key FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id))!.idempotency_key;
/** A fault at the nth call of one method, once. */
const once = (method: string, nth: number, fault: Fault) => {
  let armed = true;
  return (m: string, n: number) => (armed && m === method && n === nth ? ((armed = false), fault) : null);
};
/** The first live attempt gets as far as adding leads, then Instantly refuses to switch the campaign on. */
async function refusedAtActivation(instantly: FakeInstantly, stage: ReturnType<typeof makeSend>, t: Test) {
  instantly.fault = (m) => (m === 'activateCampaign' ? 'refuse' : null);
  await assert.rejects(stage(await sendCtx(t)), /refused/);
  instantly.fault = null;
}

/** What Instantly really holds for a test: campaigns by variant, and the addresses in them. */
async function reality(i: FakeInstantly, t: Test) {
  const variants = await all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY label', t.id);
  const names = variants.map((v) => campaignName(t.slug, v));
  const campaigns = [...i.campaigns.values()].filter((c) => names.includes(c.name));
  return { variants, campaigns, leads: campaigns.flatMap((c) => [...c.leads.keys()]) };
}

/** After a send has fully gone through, however many attempts it took. */
async function assertSentOnce(i: FakeInstantly, t: Test, size: number) {
  const msgs = await out(t);
  assert.equal(msgs.length, size);
  assert.ok(msgs.every((m) => m.status === 'sent' && m.sent_at && m.external_id), `all sent: ${msgs.map((m) => m.status)}`);
  const r = await reality(i, t);
  const used = r.variants.filter((v) => msgs.some((m) => m.variant_id === v.id));
  assert.equal(r.campaigns.length, used.length, 'one campaign per variant, never a second');
  assert.equal(new Set(r.campaigns.map((c) => c.name)).size, used.length);
  assert.equal(r.leads.length, size, 'every person is in a campaign');
  assert.equal(new Set(r.leads).size, size, 'and in exactly one, once');
  assert.ok(r.campaigns.every((c) => c.status === 1), 'every campaign is on');
  for (const m of msgs) {
    const p = await prospectRow(m.prospect_id!);
    assert.equal(p.status, 'contacted');
    const camp = r.campaigns.find((c) => c.leads.has(p.email!))!;
    assert.equal(m.external_id, `${camp.id}/${camp.leads.get(p.email!)!.id}`, 'the message points at its real lead');
  }
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'send.slot' AND status = 'done' AND test_id = ?", t.id), size, 'one slot under the cap per email, however often it was tried');
}

/** Run the stage until it hands on or pauses; a thrown error is an attempt that died. Returns the errors met on the way. */
async function runToEnd(stage: ReturnType<typeof makeSend>, t: Test, max = 6): Promise<{ result: StageResult; errors: unknown[] }> {
  const errors: unknown[] = [];
  for (let i = 0; i < max; i++) {
    try {
      const result = await stage(await sendCtx(t));
      if (result.next !== 'send' || result.pause) return { result, errors };
    } catch (e) {
      errors.push(e);
    }
  }
  throw new Error(`the send did not finish in ${max} attempts: ${errors.map(String).join(' | ')}`);
}

test('send refuses without an approved batch', async () => {
  const instantly = fakeInstantly();
  const stage = live(instantly);
  const none = await seedTest();
  const pending = await draftBatch(3, { decision: null });
  const rejected = await draftBatch(3, { decision: 'rejected' });
  for (const t of [none.test, pending.t, rejected.t]) await assert.rejects(stage(await sendCtx(t)), /no approved send batch/);
  assert.equal(instantly.calls.length, 0);
  await allHeld(pending.t);
  assert.ok((await statuses(rejected.t)).every((s) => s === 'cancelled'));
});

test('a dry run makes zero outside calls, marks every message dry_run, and says what to set to send for real', async () => {
  const dry: OutboundSettings = { ...SETTINGS, sendMode: 'dry_run', instantlySendingAccount: '', senderName: '' };
  const { t } = await draftBatch(4, { settings: dry, page: true });
  const instantly = fakeInstantly();
  const [before, slots] = [await sentToday(), await sendSlotsUsedToday()];
  const stage = makeSend({ instantly, settings: dry });
  const res = await stage(await sendCtx(t));

  assert.equal(instantly.calls.length, 0, 'no outside call at all');
  const msgs = await out(t);
  assert.equal(msgs.length, 4);
  assert.ok(msgs.every((m) => m.status === 'dry_run' && m.sent_at === null && m.external_id === null));
  assert.equal(await sentToday(), before, 'a dry run does not count as sent');
  assert.equal(await sendSlotsUsedToday(), slots, 'and takes no place under the cap');
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ? AND kind <> 'apollo.reveal'", t.id), 0, 'nothing for the ledger');
  for (const m of msgs) assert.equal((await prospectRow(m.prospect_id!)).status, 'found', 'nobody was contacted');
  assert.equal(res.next, 'learn');
  for (const re of [/dry run/i, /nothing was sent/, /PIVOT_SEND_MODE/, /INSTANTLY_SENDING_ACCOUNT/, /SENDER_NAME/]) assert.match(res.pause ?? '', re);

  // The process died after recording: the next run says the same and changes nothing.
  const again = await stage(await sendCtx(t));
  assert.deepEqual([again.next, again.pause], ['learn', res.pause]);
  assert.equal(instantly.calls.length, 0);
});

test('nothing is sent, and the test pauses with the reason, when live sending is not set up, the mailbox is paused or missing, or the key is refused', async () => {
  const notReady = await draftBatch(2);
  const instantly = fakeInstantly();
  const res = await makeSend({ instantly, settings: { ...LIVE, postalAddress: '', senderName: '' } })(await sendCtx(notReady.t));
  assert.equal(instantly.calls.length, 0);
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /OUTBOUND_POSTAL_ADDRESS.*SENDER_NAME/);
  await allHeld(notReady.t);

  for (const i of [fakeInstantly({ accountStatus: 2 }), fakeInstantly({ accountEmail: 'someone-else@send.pivot-test.dev' })]) {
    const { t } = await draftBatch(2);
    const r = await live(i)(await sendCtx(t));
    assert.deepEqual(i.calls.map((c) => c.method), ['listAccounts']);
    assert.equal(r.next, 'send');
    assert.match(r.pause ?? '', /Nothing was sent\. The sending account/);
    await allHeld(t);
  }

  const { t } = await draftBatch(2);
  const refused = fakeInstantly();
  refused.listAccounts = async () => {
    throw new InstantlyAuthError(401, 'Instantly refused the API key (401 on /accounts). INSTANTLY_API_KEY in .env is wrong, revoked, or lacks the scope for this call.');
  };
  const r = await live(refused)(await sendCtx(t));
  assert.equal(r.next, 'send');
  assert.match(r.pause ?? '', /INSTANTLY_API_KEY in \.env is wrong/);
  await allHeld(t);
});

test('a live send: one campaign per variant, leads added, switched on, everything marked, all through the ledger', async () => {
  const { t, page, approval } = await draftBatch(5, { page: true });
  const instantly = fakeInstantly();
  const at = new Date();
  const stage = live(instantly, { now: () => at });
  const res = await stage(await sendCtx(t));

  const perCampaign = ['findCampaignByName', 'createCampaign', 'listLeadStatuses', 'addLeads', 'listLeadStatuses', 'activateCampaign'];
  assert.deepEqual(instantly.calls.map((c) => c.method), ['listAccounts', ...perCampaign, ...perCampaign]);
  const variants = await all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY label', t.id);
  const specs = calls(instantly, 'createCampaign').map((c) => c.args[0] as CampaignSpec);
  assert.deepEqual(specs.map((s) => s.name).sort(), variants.map((v) => campaignName(t.slug, v)).sort());
  for (const s of specs) {
    assert.equal(s.sendingAccount, LIVE.instantlySendingAccount);
    assert.ok(s.dailyLimit >= 1 && s.dailyLimit <= LIVE.dailySendCap);
    for (const re of [/^Hi \{\{firstName\}\},/, /\{\{companyName\}\}/, /\{\{pivot_link\}\}/]) assert.match(s.body, re);
  }

  const leads = leadsAdded(instantly);
  assert.equal(leads.length, 5);
  for (const m of await out(t)) {
    const p = await prospectRow(m.prospect_id!);
    const lead = leads.find((l) => l.email === p.email)!;
    assert.deepEqual([lead.firstName, lead.company], [p.first_name, p.company]);
    assert.ok(m.body.includes(lead.customVariables!.pivot_link), 'the link Instantly fills in is the one in the approved text');
    assert.equal(lead.customVariables!.pivot_link, `https://pivot.example-tests.dev/r/${m.id}`);
    assert.equal(m.sent_at, at.toISOString());
  }
  await assertSentOnce(instantly, t, 5);
  assert.ok((await all<Variant>('SELECT * FROM variants WHERE test_id = ?', t.id)).every((v) => v.status === 'live'));
  assert.equal((await one<Page>('SELECT * FROM pages WHERE id = ?', page!.id))!.status, 'live');
  assert.deepEqual([res.next, res.pause, res.waitUntil], ['signal', undefined, new Date(at.getTime() + 3 * 3_600_000).toISOString()]);

  // The ledger names each action exactly, and holds no address.
  const ledger = await all<{ idempotency_key: string; status: string; request_json: string | null; response_json: string | null }>(
    "SELECT * FROM effects WHERE test_id = ? AND provider = 'instantly' ORDER BY created_at, id",
    t.id,
  );
  const keys = ledger.map((e) => e.idempotency_key);
  const r = await reality(instantly, t);
  for (const v of variants) assert.ok(keys.includes(`instantly.campaign.create:${t.id}:${v.id}`));
  for (const c of r.campaigns) {
    assert.ok(keys.includes(`instantly.campaign.activate:${c.id}:${approval.id}`));
    assert.ok(keys.some((k) => k.startsWith(`instantly.leads.add:${c.id}:`)));
  }
  assert.ok(ledger.every((e) => e.status === 'done'));
  assert.ok(ledger.every((e) => !/@/.test(`${e.request_json}${e.response_json}`)), 'no email address is written to the ledger');
  assert.deepEqual((await campaignIdsOf(t.id)).sort(), r.campaigns.map((c) => c.id).sort());

  // Running it again asks Instantly nothing and sends nothing more.
  const before = instantly.calls.length;
  assert.equal((await stage(await sendCtx(t))).next, 'signal');
  assert.equal(instantly.calls.length, before);
  await assertSentOnce(instantly, t, 5);
});

test('every guard is run again at send time: a message that fails is marked failed with the reason and is not sent', async () => {
  const { t } = await draftBatch(4);
  const msgs = await out(t);
  const optedOut = await prospectRow(msgs[0].prospect_id!);
  await suppress(optedOut.email!, 'unsubscribe', t.workspace_id); // after approval, before sending
  await run('UPDATE messages SET body = ? WHERE id = ?', `${msgs[1].body}\nPS see https://elsewhere.example.org`, msgs[1].id);

  const instantly = fakeInstantly();
  const used = await sendSlotsUsedToday();
  const res = await live(instantly)(await sendCtx(t));
  const after = await out(t);
  assert.equal(after[0].status, 'failed');
  assert.match(after[0].error ?? '', /suppression list/);
  assert.equal((await prospectRow(optedOut.id)).status, 'suppressed');
  assert.equal(after[1].status, 'failed');
  assert.match(after[1].error ?? '', /not a Company in a Box link/);
  assert.deepEqual(after.slice(2).map((m) => m.status), ['sent', 'sent']);
  const leads = leadsAdded(instantly);
  assert.equal(leads.length, 2);
  assert.ok(!leads.some((l) => l.email === optedOut.email));
  assert.equal(res.next, 'signal');
  assert.match(res.summary, /2 emails of this batch are sent.*2 were not sent/);
  assert.equal(await sendSlotsUsedToday(), used + 2, 'a refused email takes no place under the cap');
});

test('a link that only opens on this machine is not sent to a stranger', async () => {
  // Pages exist and the public address is still localhost, as it is before the server is put online.
  const local = { ...LIVE, publicBaseUrl: 'http://localhost:4747' };
  const { t } = await draftBatch(2, { page: true, settings: local });
  const instantly = fakeInstantly();
  const res = await makeSend({ instantly, settings: local })(await sendCtx(t));
  assert.ok((await out(t)).every((m) => m.status === 'failed' && /only opens on this machine/.test(m.error ?? '')));
  assert.equal(calls(instantly, 'addLeads').length + calls(instantly, 'createCampaign').length, 0);
  assert.equal(res.next, 'outreach');
  assert.match(res.pause ?? '', /Nothing was sent/);
});

test('a lead Instantly does not take is not counted as sent, and gives its slot back', async () => {
  const { t } = await draftBatch(3);
  const first = await prospectRow((await out(t))[0].prospect_id!);
  const used = await sendSlotsUsedToday();
  await live(fakeInstantly({ refuseLeads: [first.email!] }))(await sendCtx(t));
  const msgs = await out(t);
  assert.equal(msgs[0].status, 'failed');
  assert.match(msgs[0].error ?? '', /did not take this lead/);
  assert.equal((await prospectRow(first.id)).status, 'dropped');
  assert.deepEqual(msgs.slice(1).map((m) => m.status), ['sent', 'sent']);
  assert.equal(await sendSlotsUsedToday(), used + 2);
});

// ---------------------------------------------------------------------------
// The daily cap

test('the daily cap holds: what does not fit stays approved and held, and goes the next day', async () => {
  const cap = { ...LIVE, dailySendCap: (await sendSlotsUsedToday()) + 3 };
  const { t } = await draftBatch(6, { settings: cap });
  const instantly = fakeInstantly();
  const today = new Date();
  const res = await makeSend({ instantly, settings: cap, now: () => today })(await sendCtx(t));
  const howMany = async (s: string) => (await statuses(t)).filter((x) => x === s).length;
  assert.equal(await howMany('sent'), 3);
  assert.equal(await howMany('held'), 3, 'over the cap is not a failure: the approval still stands');
  assert.equal(leadsAdded(instantly).length, 3);
  assert.deepEqual([res.next, res.pause], ['send', undefined]);
  assert.match(res.summary, /3 approved emails wait for tomorrow/);
  assert.ok(res.waitUntil! > today.toISOString() && res.waitUntil!.slice(11, 16) === '00:05');
  assert.equal(await sendSlotsUsedToday(), cap.dailySendCap);

  // Later the same day: still full, nothing more goes, nothing is asked of Instantly beyond the account check.
  const before = calls(instantly, 'addLeads').length;
  await makeSend({ instantly, settings: cap, now: () => today })(await sendCtx(t));
  assert.equal(calls(instantly, 'addLeads').length, before);
  assert.equal(await howMany('sent'), 3);

  // The next day there is room again, in the same campaigns.
  const tomorrow = new Date(today.getTime() + 86_400_000);
  assert.equal((await makeSend({ instantly, settings: { ...cap, dailySendCap: 3 }, now: () => tomorrow })(await sendCtx(t))).next, 'signal');
  assert.ok((await statuses(t)).every((s) => s === 'sent'));
  const r = await reality(instantly, t);
  assert.equal(r.campaigns.length, 2);
  assert.equal(new Set(r.leads).size, 6);
});

test('many tests sending at once never pass the cap between them', async () => {
  const batches = [];
  for (let i = 0; i < 6; i++) batches.push(await draftBatch(4));
  const room = 10;
  const cap = { ...LIVE, dailySendCap: (await sendSlotsUsedToday()) + room };
  const instantly = fakeInstantly();
  // Six workers, six tests, 24 approved emails, room for 10.
  const results = await Promise.all(batches.map(async (b) => makeSend({ instantly, settings: cap })(await sendCtx(b.t))));
  const every = (await Promise.all(batches.map((b) => statuses(b.t)))).flat();
  assert.equal(every.filter((s) => s === 'sent').length, room, 'exactly the room there was');
  assert.equal(every.filter((s) => s === 'held').length, 24 - room);
  assert.equal([...instantly.campaigns.values()].reduce((n, c) => n + c.leads.size, 0), room, 'and Instantly holds no more than that');
  assert.equal(await sendSlotsUsedToday(), cap.dailySendCap);
  assert.ok(results.some((r) => r.next === 'send'));
});

// ---------------------------------------------------------------------------
// Running again after a failure or a crash

test('a refusal or an outage at any single call: the next attempt picks up where it stopped, and nothing is done twice', async () => {
  const size = 4;
  // Every outside call a clean live send makes, as (method, nth of that method).
  const clean = await draftBatch(size);
  const probe = fakeInstantly();
  await live(probe)(await sendCtx(clean.t));
  const seen: Record<string, number> = {};
  const plan = probe.calls.map((c) => ({ method: c.method, nth: (seen[c.method] = (seen[c.method] ?? 0) + 1) }));
  assert.ok(plan.length >= 13);

  for (const fault of ['refuse', 'lost-before'] as Fault[]) {
    for (const at of plan) {
      // A lost write is the uncertain case, tested on its own below.
      if (fault === 'lost-before' && ['createCampaign', 'addLeads'].includes(at.method)) continue;
      const { t } = await draftBatch(size);
      const instantly = fakeInstantly({ fault: once(at.method, at.nth, fault) });
      const { result, errors } = await runToEnd(live(instantly), t);
      const where = `${fault} at ${at.method} #${at.nth}`;
      assert.equal(result.next, 'signal', where);
      assert.ok(errors.length <= 1, where);
      assert.ok(!errors.some((e) => e instanceof UncertainEffectError), `${where}: a clean failure is not an unknown outcome`);
      await assertSentOnce(instantly, t, size);
      assert.equal(calls(instantly, 'createCampaign').length - (fault === 'refuse' && at.method === 'createCampaign' ? 1 : 0), 2, where);
    }
  }
});

test('a call that took effect but was never answered: the campaign and its leads are found, not made again', async () => {
  for (const method of ['createCampaign', 'addLeads', 'activateCampaign']) {
    for (const nth of [1, 2]) {
      const { t } = await draftBatch(4);
      const instantly = fakeInstantly({ fault: once(method, nth, 'lost-after') });
      const { result, errors } = await runToEnd(live(instantly), t);
      const where = `lost after ${method} #${nth}`;
      assert.equal(result.next, 'signal', where);
      assert.ok(!errors.some((e) => e instanceof UncertainEffectError), `${where}: looking it up settled it`);
      await assertSentOnce(instantly, t, 4);
      assert.equal(calls(instantly, 'createCampaign').length, 2, where);
    }
  }
});

test('a write whose outcome cannot be told stops the test untouched, and is not repeated until a person has looked', async () => {
  for (const method of ['createCampaign', 'addLeads']) {
    const { t } = await draftBatch(4);
    // The call never arrived, and no answer came: afterwards Instantly shows nothing, which proves nothing.
    const instantly = fakeInstantly({ fault: once(method, 1, 'lost-before') });
    const stage = live(instantly);
    await assert.rejects(stage(await sendCtx(t)), UncertainEffectError, method);
    const tries = calls(instantly, method).length;
    await assert.rejects(stage(await sendCtx(t)), UncertainEffectError, `${method}: still stopped`);
    assert.equal(calls(instantly, method).length, tries, `${method} was not sent again`);
    await allHeld(t);

    // A person checks Instantly, sees it did not happen, and says so. The send then completes, once.
    await resolveEffect(await uncertainKey(t), 'failed');
    assert.equal((await runToEnd(stage, t)).result.next, 'signal');
    await assertSentOnce(instantly, t, 4);
  }
});

test('a worker that died inside a call: the action is uncertain; once resolved, find-or-create reconciles with what is really there', async () => {
  const { t } = await draftBatch(4);
  const instantly = fakeInstantly();
  const stage = live(instantly);
  // Let the first attempt create one campaign and add its leads, then die before the answer was recorded.
  await refusedAtActivation(instantly, stage, t);
  const long = new Date(Date.now() - 3_600_000).toISOString();
  const lost = await run("UPDATE effects SET status = 'pending', response_json = NULL, finished_at = NULL, created_at = ? WHERE test_id = ? AND kind IN ('instantly.campaign.create', 'instantly.leads.add')", long, t.id);
  assert.equal(lost, 2);
  await run('UPDATE messages SET external_id = NULL WHERE test_id = ?', t.id);
  const campaignsBefore = instantly.campaigns.size;
  assert.ok([...instantly.campaigns.values()].reduce((n, c) => n + c.leads.size, 0) > 0);

  // The person does not know either way and lets Company in a Box look: "failed" means "run the action again".
  for (const kind of [/instantly\.campaign\.create/, /instantly\.leads\.add/]) {
    await assert.rejects(stage(await sendCtx(t)), (e: Error) => e instanceof UncertainEffectError && kind.test(e.message));
    await resolveEffect(await uncertainKey(t), 'failed');
  }

  assert.equal((await runToEnd(stage, t)).result.next, 'signal');
  await assertSentOnce(instantly, t, 4);
  assert.equal(calls(instantly, 'createCampaign').length, 2, 'the campaign that already existed was found by name, not created again');
  assert.ok(instantly.campaigns.size >= campaignsBefore);
  const added = leadsAdded(instantly).map((l) => l.email);
  assert.equal(new Set(added).size, added.length, 'no address was ever handed to Instantly twice');
});

test('dying between adding the leads and writing that down: the ledger says who is in, and they are sent whatever changed since', async () => {
  const { t } = await draftBatch(4);
  const instantly = fakeInstantly();
  const stage = live(instantly);
  await refusedAtActivation(instantly, stage, t);
  // As if the process died right after Instantly took the leads: the messages were never marked.
  await run('UPDATE messages SET external_id = NULL WHERE test_id = ?', t.id);
  const inCampaign = [...instantly.campaigns.values()].flatMap((c) => [...c.leads.keys()]);
  assert.ok(inCampaign.length > 0);
  // Meanwhile one of them unsubscribed from another test. Their lead is already in the campaign: the honest record is "sent".
  await suppress(inCampaign[0], 'unsubscribe', t.workspace_id);
  const adds = calls(instantly, 'addLeads').length;
  const slots = await sendSlotsUsedToday();

  assert.equal((await runToEnd(stage, t)).result.next, 'signal');
  await assertSentOnce(instantly, t, 4);
  assert.equal(calls(instantly, 'addLeads').length, adds + 1, 'only the other variant still had leads to add');
  assert.equal(await sendSlotsUsedToday(), slots, 'all four held a slot from the first attempt; none was counted again');
});

test('a campaign holding someone Company in a Box has no cleared email for is never switched on', async () => {
  const { t } = await draftBatch(2);
  const instantly = fakeInstantly();
  const stage = live(instantly);
  await refusedAtActivation(instantly, stage, t);
  // Someone ends up in the first campaign whom this test never approved (added by hand, or left from an attempt that was then refused).
  const [first] = [...instantly.campaigns.values()];
  first.leads.set('stranger@not-ours.test', { id: 'lead_x', state: 'active', lead: { email: 'stranger@not-ours.test' } });
  const res = await stage(await sendCtx(t));
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /holds 1 address that Company in a Box has no approved, cleared email for/);
  assert.deepEqual([first.status, first.activations], [0, 0], 'still off');
  // Removed by a person, the send finishes.
  first.leads.delete('stranger@not-ours.test');
  assert.equal((await runToEnd(stage, t)).result.next, 'signal');
  await assertSentOnce(instantly, t, 2);
});

test('a second batch for the same variants goes into the same campaigns: no second campaign, nobody added twice', async () => {
  const { t, hypothesis } = await draftBatch(4);
  const instantly = fakeInstantly();
  const stage = live(instantly);
  assert.equal((await stage(await sendCtx(t))).next, 'signal');

  await seedProspects(t, hypothesis, 4);
  const gen = fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
  await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...LIVE, batchSize: 4 } })(await ctxFor(t));
  assert.equal(gen.calls.length, 0, 'the variants are kept');
  await decide((await pendingApprovals(t.id))[0].id, 'approved');
  assert.equal((await stage(await sendCtx(t))).next, 'signal');

  assert.equal(calls(instantly, 'createCampaign').length, 2);
  await assertSentOnce(instantly, t, 8);
  const activations = await count("SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ? AND kind = 'instantly.campaign.activate' AND status = 'done'", t.id);
  assert.equal(activations, 4, 'each approved batch switches its campaigns on under its own key');
});

test('switching to dry run with part of a batch already in a campaign records nothing and says why', async () => {
  const { t } = await draftBatch(2);
  const instantly = fakeInstantly();
  await refusedAtActivation(instantly, live(instantly), t);
  const res = await live(instantly, { settings: { ...LIVE, sendMode: 'dry_run' } })(await sendCtx(t));
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /already placed in an Instantly campaign/);
  await allHeld(t);
});

// ---------------------------------------------------------------------------
// The stop switch

test('the stop switch is read before every step that changes Instantly: set part way, the send stops there with nothing failed', async () => {
  const WRITES = ['createCampaign', 'addLeads', 'activateCampaign'];
  // Stop sending the moment the nth check is made: before the 1st campaign, its leads, its activation, the 2nd campaign, ...
  for (let stopAt = 1; stopAt <= 6; stopAt++) {
    const { t } = await draftBatch(4);
    const instantly = fakeInstantly();
    let checks = 0;
    let stoppedFor: string | null = null;
    // The first read is the one at the start of the stage; the six after it guard the six writes.
    const stopped = async () => (++checks > stopAt ? (stoppedFor = 'bounce spike') : stoppedFor);
    const used = await sendSlotsUsedToday();
    const res = await live(instantly, { stopped })(await sendCtx(t));
    const where = `stopped at check ${stopAt}`;

    assert.equal(res.next, 'send', where);
    assert.match(res.pause ?? '', /All sending is stopped: bounce spike.*nothing was lost/, where);
    const writes = instantly.calls.filter((c) => WRITES.includes(c.method)).map((c) => c.method);
    assert.deepEqual(writes, [...WRITES, ...WRITES].slice(0, stopAt - 1), `${where}: not one write after the stop`);
    const msgs = await out(t);
    assert.equal(msgs.filter((m) => m.status === 'failed').length, 0, `${where}: a stop is not a failure`);
    const sent = msgs.filter((m) => m.status === 'sent').length;
    assert.equal(sent, stopAt > 3 ? 2 : 0, where);
    assert.equal(msgs.filter((m) => m.status === 'held').length, 4 - sent);
    assert.equal(await sendSlotsUsedToday(), used + 4, 'the held emails keep their place under the cap');
    for (const m of msgs.filter((x) => x.status === 'held')) assert.notEqual((await prospectRow(m.prospect_id!)).status, 'contacted');

    // Still stopped: resuming does nothing more.
    const before = instantly.calls.length;
    assert.match((await live(instantly, { stopped: async () => 'bounce spike' })(await sendCtx(t))).pause ?? '', /All sending is stopped/);
    assert.equal(instantly.calls.length, before);

    // Allowed again and resumed: it finishes from where it stopped, with nothing done twice.
    assert.equal((await runToEnd(live(instantly, { stopped: async () => null }), t)).result.next, 'signal', where);
    await assertSentOnce(instantly, t, 4);
    assert.equal(calls(instantly, 'createCampaign').length, 2, where);
  }
});
