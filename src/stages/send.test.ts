import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, count, one, run, suppress } from '../db';
import { UncertainEffectError, resolveEffect } from '../effects';
import { decide, pendingApprovals } from '../gate';
import { sendSlotsUsedToday, type OutboundSettings } from '../guards';
import { sentToday } from '../metrics';
import { InstantlyAuthError, type CampaignSpec, type InstantlyLead } from '../tools/instantly';
import type { Page, StageResult, Test, Variant } from '../types';
import { makeOutreach } from './outreach';
import { campaignIdsOf, campaignName, makeSend } from './send';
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
import { closeDb as closeDbAfterTests } from '../db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

// Live settings. The link base must be a public address, or the live guard refuses the link.
const LIVE: OutboundSettings = { ...SETTINGS, sendMode: 'instantly', dailySendCap: 100_000, publicBaseUrl: 'https://pivot.example-tests.dev' };
const draftBatch = (n: number, opts: Parameters<typeof draft>[1] = {}) => draft(n, { settings: LIVE, ...opts });
const calls = (i: FakeInstantly, method: string) => i.calls.filter((c) => c.method === method);
const sendCtx = (t: Test) => ctxFor(t, 'send');

/** What Instantly really holds for a test: campaigns by variant, and how often each address is in them. */
async function reality(i: FakeInstantly, t: Test) {
  const variants = await all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY label', t.id);
  const names = variants.map((v) => campaignName(t.slug, v));
  const campaigns = [...i.campaigns.values()].filter((c) => names.includes(c.name));
  const leads = campaigns.flatMap((c) => [...c.leads.keys()]);
  return { variants, names, campaigns, leads };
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

test('send refuses without an approved batch', async () => {
  const instantly = fakeInstantly();
  const stage = makeSend({ instantly, settings: LIVE });

  const none = await seedTest();
  await assert.rejects(stage(await sendCtx(none.test)), /no approved send batch/);

  const pending = await draftBatch(3, { decision: null });
  await assert.rejects(stage(await sendCtx(pending.t)), /no approved send batch/);

  const rejected = await draftBatch(3, { decision: 'rejected' });
  await assert.rejects(stage(await sendCtx(rejected.t)), /no approved send batch/);

  assert.equal(instantly.calls.length, 0);
  assert.ok((await out(pending.t)).every((m) => m.status === 'held'));
  assert.ok((await out(rejected.t)).every((m) => m.status === 'cancelled'));
});

test('a dry run makes zero outside calls, marks every message dry_run, and says what to set to send for real', async () => {
  const dry: OutboundSettings = { ...SETTINGS, sendMode: 'dry_run', instantlySendingAccount: '', senderName: '' };
  const { t } = await draftBatch(4, { settings: dry, page: true });
  const instantly = fakeInstantly();
  const before = await sentToday();
  const slots = await sendSlotsUsedToday();
  const stage = makeSend({ instantly, settings: dry });
  const res = await stage(await sendCtx(t));

  assert.equal(instantly.calls.length, 0, 'no outside call at all');
  const msgs = await out(t);
  assert.equal(msgs.length, 4);
  assert.ok(msgs.every((m) => m.status === 'dry_run' && m.sent_at === null && m.external_id === null));
  assert.equal(await sentToday(), before, 'a dry run does not count as sent');
  assert.equal(await sendSlotsUsedToday(), slots, 'and takes no place under the cap');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ?', t.id) - (await count("SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ? AND kind = 'apollo.reveal'", t.id)), 0, 'nothing for the ledger');
  for (const m of msgs) assert.equal((await prospectRow(m.prospect_id!)).status, 'found', 'nobody was contacted');
  assert.equal(res.next, 'learn');
  assert.match(res.pause ?? '', /dry run/i);
  assert.match(res.pause ?? '', /nothing was sent/);
  for (const name of ['PIVOT_SEND_MODE', 'INSTANTLY_SENDING_ACCOUNT', 'SENDER_NAME']) assert.match(res.pause ?? '', new RegExp(name));

  // The process died after recording: the next run says the same and changes nothing.
  const again = await stage(await sendCtx(t));
  assert.equal(again.next, 'learn');
  assert.equal(again.pause, res.pause);
  assert.equal(instantly.calls.length, 0);
});

test('in instantly mode with sending not set up, nothing is sent and the test pauses with the reasons', async () => {
  const { t } = await draftBatch(2);
  const instantly = fakeInstantly();
  const res = await makeSend({ instantly, settings: { ...LIVE, postalAddress: '', senderName: '' } })(await sendCtx(t));
  assert.equal(instantly.calls.length, 0);
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /OUTBOUND_POSTAL_ADDRESS/);
  assert.match(res.pause ?? '', /SENDER_NAME/);
  assert.ok((await out(t)).every((m) => m.status === 'held'));
});

test('a sending account that is paused or missing in Instantly sends nothing', async () => {
  for (const instantly of [fakeInstantly({ accountStatus: 2 }), fakeInstantly({ accountEmail: 'someone-else@send.pivot-test.dev' })]) {
    const { t } = await draftBatch(2);
    const res = await makeSend({ instantly, settings: LIVE })(await sendCtx(t));
    assert.deepEqual(instantly.calls.map((c) => c.method), ['listAccounts']);
    assert.equal(res.next, 'send');
    assert.match(res.pause ?? '', /Nothing was sent\. The sending account/);
    assert.ok((await out(t)).every((m) => m.status === 'held'));
  }
});

test('a key Instantly refuses pauses the send with what to fix; the emails stay held', async () => {
  const { t } = await draftBatch(2);
  const instantly = fakeInstantly();
  instantly.listAccounts = async () => {
    throw new InstantlyAuthError(401, 'Instantly refused the API key (401 on /accounts). INSTANTLY_API_KEY in .env is wrong, revoked, or lacks the scope for this call.');
  };
  const res = await makeSend({ instantly, settings: LIVE })(await sendCtx(t));
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /INSTANTLY_API_KEY in \.env is wrong/);
  assert.ok((await out(t)).every((m) => m.status === 'held'));
});

test('a live send: one campaign per variant, leads added, switched on, everything marked, all through the ledger', async () => {
  const { t, page, approval } = await draftBatch(5, { page: true });
  const instantly = fakeInstantly();
  const at = new Date();
  const stage = makeSend({ instantly, settings: LIVE, now: () => at });
  const res = await stage(await sendCtx(t));

  const perCampaign = ['findCampaignByName', 'createCampaign', 'listLeadStatuses', 'addLeads', 'listLeadStatuses', 'activateCampaign'];
  assert.deepEqual(instantly.calls.map((c) => c.method), ['listAccounts', ...perCampaign, ...perCampaign]);
  const variants = await all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY label', t.id);
  const specs = calls(instantly, 'createCampaign').map((c) => c.args[0] as CampaignSpec);
  assert.deepEqual(specs.map((s) => s.name).sort(), variants.map((v) => campaignName(t.slug, v)).sort());
  for (const s of specs) {
    assert.equal(s.sendingAccount, LIVE.instantlySendingAccount);
    assert.ok(s.dailyLimit >= 1 && s.dailyLimit <= LIVE.dailySendCap);
    assert.match(s.body, /^Hi \{\{firstName\}\},/);
    assert.match(s.body, /\{\{companyName\}\}/);
    assert.match(s.body, /\{\{pivot_link\}\}/);
  }

  const msgs = await out(t);
  const leads = calls(instantly, 'addLeads').flatMap((c) => c.args[1] as InstantlyLead[]);
  assert.equal(leads.length, 5);
  for (const m of msgs) {
    const p = await prospectRow(m.prospect_id!);
    const lead = leads.find((l) => l.email === p.email)!;
    assert.equal(lead.firstName, p.first_name);
    assert.equal(lead.company, p.company);
    assert.ok(m.body.includes(lead.customVariables!.pivot_link), 'the link Instantly fills in is the one in the approved text');
    assert.equal(lead.customVariables!.pivot_link, `https://pivot.example-tests.dev/r/${m.id}`);
    assert.equal(m.sent_at, at.toISOString());
  }
  await assertSentOnce(instantly, t, 5);
  assert.ok(variants.every((v) => v.status === 'live'));
  assert.equal((await one<Page>('SELECT * FROM pages WHERE id = ?', page!.id))!.status, 'live');
  assert.equal(res.next, 'signal');
  assert.equal(res.pause, undefined);
  assert.equal(res.waitUntil, new Date(at.getTime() + 3 * 3_600_000).toISOString());

  // The ledger names each action exactly, and holds no address.
  const ledger = await all<{ idempotency_key: string; kind: string; status: string; request_json: string | null; response_json: string | null }>(
    "SELECT * FROM effects WHERE test_id = ? AND provider = 'instantly' ORDER BY created_at, id",
    t.id,
  );
  const r = await reality(instantly, t);
  for (const v of variants) assert.ok(ledger.some((e) => e.idempotency_key === `instantly.campaign.create:${t.id}:${v.id}`));
  for (const c of r.campaigns) {
    assert.ok(ledger.some((e) => e.idempotency_key === `instantly.campaign.activate:${c.id}:${approval.id}`));
    assert.ok(ledger.some((e) => e.idempotency_key.startsWith(`instantly.leads.add:${c.id}:`)));
  }
  assert.ok(ledger.every((e) => e.status === 'done'));
  assert.ok(ledger.every((e) => !/@/.test(`${e.request_json}${e.response_json}`)), 'no email address is written to the ledger');
  assert.deepEqual((await campaignIdsOf(t.id)).sort(), r.campaigns.map((c) => c.id).sort());

  // Running it again asks Instantly nothing and sends nothing more.
  const before = instantly.calls.length;
  const again = await stage(await sendCtx(t));
  assert.equal(instantly.calls.length, before);
  assert.equal(again.next, 'signal');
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
  const res = await makeSend({ instantly, settings: LIVE })(await sendCtx(t));
  const after = await out(t);
  assert.equal(after[0].status, 'failed');
  assert.match(after[0].error ?? '', /suppression list/);
  assert.equal((await prospectRow(optedOut.id)).status, 'suppressed');
  assert.equal(after[1].status, 'failed');
  assert.match(after[1].error ?? '', /not a Pivot link/);
  assert.deepEqual(after.slice(2).map((m) => m.status), ['sent', 'sent']);
  const leads = calls(instantly, 'addLeads').flatMap((c) => c.args[1] as InstantlyLead[]);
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
  assert.equal(calls(instantly, 'addLeads').length, 0);
  assert.equal(calls(instantly, 'createCampaign').length, 0);
  assert.equal(res.next, 'outreach');
  assert.match(res.pause ?? '', /Nothing was sent/);
});

test('a lead Instantly does not take is not counted as sent, and gives its slot back', async () => {
  const { t } = await draftBatch(3);
  const first = await prospectRow((await out(t))[0].prospect_id!);
  const instantly = fakeInstantly({ refuseLeads: [first.email!] });
  const used = await sendSlotsUsedToday();
  await makeSend({ instantly, settings: LIVE })(await sendCtx(t));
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
  let msgs = await out(t);
  assert.equal(msgs.filter((m) => m.status === 'sent').length, 3);
  assert.equal(msgs.filter((m) => m.status === 'held').length, 3, 'over the cap is not a failure: the approval still stands');
  assert.equal(calls(instantly, 'addLeads').flatMap((c) => c.args[1] as InstantlyLead[]).length, 3);
  assert.equal(res.next, 'send');
  assert.equal(res.pause, undefined);
  assert.match(res.summary, /3 approved emails wait for tomorrow/);
  assert.ok(res.waitUntil! > today.toISOString() && res.waitUntil!.slice(11, 16) === '00:05');
  assert.equal(await sendSlotsUsedToday(), cap.dailySendCap);

  // Later the same day: still full, nothing more goes, nothing is asked of Instantly beyond the account check.
  const before = calls(instantly, 'addLeads').length;
  await makeSend({ instantly, settings: cap, now: () => today })(await sendCtx(t));
  assert.equal(calls(instantly, 'addLeads').length, before);
  assert.equal((await out(t)).filter((m) => m.status === 'sent').length, 3);

  // The next day there is room again, in the same campaigns.
  const tomorrow = new Date(today.getTime() + 86_400_000);
  const next = await makeSend({ instantly, settings: { ...cap, dailySendCap: 3 }, now: () => tomorrow })(await sendCtx(t));
  assert.equal(next.next, 'signal');
  msgs = await out(t);
  assert.ok(msgs.every((m) => m.status === 'sent'));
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
  let sent = 0;
  let held = 0;
  for (const b of batches) {
    const msgs = await out(b.t);
    sent += msgs.filter((m) => m.status === 'sent').length;
    held += msgs.filter((m) => m.status === 'held').length;
  }
  assert.equal(sent, room, 'exactly the room there was');
  assert.equal(held, 24 - room);
  assert.equal([...instantly.campaigns.values()].reduce((n, c) => n + c.leads.size, 0), room, 'and Instantly holds no more than that');
  assert.equal(await sendSlotsUsedToday(), cap.dailySendCap);
  assert.ok(results.some((r) => r.next === 'send'));
});

// ---------------------------------------------------------------------------
// Running again after a failure or a crash

/** Every outside call a clean live send makes, as (method, nth of that method). */
async function cleanCallPlan(size: number): Promise<{ method: string; nth: number }[]> {
  const { t } = await draftBatch(size);
  const instantly = fakeInstantly();
  await makeSend({ instantly, settings: LIVE })(await sendCtx(t));
  const seen: Record<string, number> = {};
  return instantly.calls.map((c) => ({ method: c.method, nth: (seen[c.method] = (seen[c.method] ?? 0) + 1) }));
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

test('a refusal or an outage at any single call: the next attempt picks up where it stopped, and nothing is done twice', async () => {
  const size = 4;
  const plan = await cleanCallPlan(size);
  assert.ok(plan.length >= 13);
  for (const fault of ['refuse', 'lost-before'] as Fault[]) {
    for (const at of plan) {
      // A lost write is the uncertain case, tested on its own below.
      if (fault === 'lost-before' && ['createCampaign', 'addLeads'].includes(at.method)) continue;
      const { t } = await draftBatch(size);
      let armed = true;
      const instantly = fakeInstantly({ fault: (m, nth) => (armed && m === at.method && nth === at.nth ? ((armed = false), fault) : null) });
      const { result, errors } = await runToEnd(makeSend({ instantly, settings: LIVE }), t);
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
  const size = 4;
  for (const method of ['createCampaign', 'addLeads', 'activateCampaign']) {
    for (const nth of [1, 2]) {
      const { t } = await draftBatch(size);
      let armed = true;
      const instantly = fakeInstantly({ fault: (m, n) => (armed && m === method && n === nth ? ((armed = false), 'lost-after' as Fault) : null) });
      const { result, errors } = await runToEnd(makeSend({ instantly, settings: LIVE }), t);
      const where = `lost after ${method} #${nth}`;
      assert.equal(result.next, 'signal', where);
      assert.ok(!errors.some((e) => e instanceof UncertainEffectError), `${where}: looking it up settled it`);
      await assertSentOnce(instantly, t, size);
      assert.equal(calls(instantly, 'createCampaign').length, 2, where);
    }
  }
});

test('a write whose outcome cannot be told stops the test untouched, and is not repeated until a person has looked', async () => {
  const size = 4;
  for (const method of ['createCampaign', 'addLeads']) {
    const { t } = await draftBatch(size);
    let armed = true;
    // The call never arrived, and no answer came: afterwards Instantly shows nothing, which proves nothing.
    const instantly = fakeInstantly({ fault: (m, n) => (armed && m === method && n === 1 ? ((armed = false), 'lost-before' as Fault) : null) });
    const stage = makeSend({ instantly, settings: LIVE });
    await assert.rejects(stage(await sendCtx(t)), UncertainEffectError, method);
    const tries = calls(instantly, method).length;
    await assert.rejects(stage(await sendCtx(t)), UncertainEffectError, `${method}: still stopped`);
    assert.equal(calls(instantly, method).length, tries, `${method} was not sent again`);
    assert.ok((await out(t)).every((m) => m.status === 'held'), 'nothing is called sent');

    // A person checks Instantly, sees it did not happen, and says so. The send then completes, once.
    const uncertain = await one<{ idempotency_key: string }>("SELECT idempotency_key FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id);
    await resolveEffect(uncertain!.idempotency_key, 'failed');
    const { result } = await runToEnd(stage, t);
    assert.equal(result.next, 'signal');
    await assertSentOnce(instantly, t, size);
  }
});

test('a worker that died inside a call: the action is uncertain; once resolved, find-or-create reconciles with what is really there', async () => {
  const size = 4;
  const { t } = await draftBatch(size);
  const instantly = fakeInstantly();
  const stage = makeSend({ instantly, settings: LIVE });
  // Let the first attempt get as far as creating one campaign and adding its leads, then die before the answer was recorded.
  instantly.fault = (m, n) => (m === 'activateCampaign' && n === 1 ? 'refuse' : null);
  await assert.rejects(stage(await sendCtx(t)), /refused/);
  instantly.fault = null;
  const long = new Date(Date.now() - 3_600_000).toISOString();
  const lost = await run("UPDATE effects SET status = 'pending', response_json = NULL, finished_at = NULL, created_at = ? WHERE test_id = ? AND kind IN ('instantly.campaign.create', 'instantly.leads.add')", long, t.id);
  assert.equal(lost, 2);
  await run('UPDATE messages SET external_id = NULL WHERE test_id = ?', t.id);
  const campaignsBefore = instantly.campaigns.size;
  const leadsBefore = [...instantly.campaigns.values()].reduce((n, c) => n + c.leads.size, 0);
  assert.ok(leadsBefore > 0);

  await assert.rejects(stage(await sendCtx(t)), (e: Error) => e instanceof UncertainEffectError && /instantly\.campaign\.create/.test(e.message));
  // The person does not know either way and lets Pivot look: "failed" means "run the action again".
  await resolveEffect((await one<{ idempotency_key: string }>("SELECT idempotency_key FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id))!.idempotency_key, 'failed');
  await assert.rejects(stage(await sendCtx(t)), (e: Error) => e instanceof UncertainEffectError && /instantly\.leads\.add/.test(e.message));
  await resolveEffect((await one<{ idempotency_key: string }>("SELECT idempotency_key FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id))!.idempotency_key, 'failed');

  const { result } = await runToEnd(stage, t);
  assert.equal(result.next, 'signal');
  await assertSentOnce(instantly, t, size);
  assert.equal(calls(instantly, 'createCampaign').length, 2, 'the campaign that already existed was found by name, not created again');
  assert.ok(instantly.campaigns.size >= campaignsBefore);
  const added = calls(instantly, 'addLeads').flatMap((c) => c.args[1] as InstantlyLead[]).map((l) => l.email);
  assert.equal(new Set(added).size, added.length, 'no address was ever handed to Instantly twice');
});

test('dying between adding the leads and writing that down: the ledger says who is in, and they are sent whatever changed since', async () => {
  const size = 4;
  const { t } = await draftBatch(size);
  const instantly = fakeInstantly();
  const stage = makeSend({ instantly, settings: LIVE });
  instantly.fault = (m) => (m === 'activateCampaign' ? 'refuse' : null);
  await assert.rejects(stage(await sendCtx(t)), /refused/);
  instantly.fault = null;
  // As if the process died right after Instantly took the leads: the messages were never marked.
  await run('UPDATE messages SET external_id = NULL WHERE test_id = ?', t.id);
  const inCampaign = [...instantly.campaigns.values()].flatMap((c) => [...c.leads.keys()]);
  assert.ok(inCampaign.length > 0);
  // Meanwhile one of them unsubscribed from another test. Their lead is already in the campaign: the honest record is "sent".
  await suppress(inCampaign[0], 'unsubscribe', t.workspace_id);
  const adds = calls(instantly, 'addLeads').length;
  const slots = await sendSlotsUsedToday();

  const { result } = await runToEnd(stage, t);
  assert.equal(result.next, 'signal');
  await assertSentOnce(instantly, t, size);
  assert.equal(calls(instantly, 'addLeads').length, adds + 1, 'only the other variant still had leads to add');
  assert.equal(await sendSlotsUsedToday(), slots, 'all four held a slot from the first attempt; none was counted again');
});

test('a campaign holding someone Pivot has no cleared email for is never switched on', async () => {
  const { t } = await draftBatch(2);
  const instantly = fakeInstantly();
  const stage = makeSend({ instantly, settings: LIVE });
  instantly.fault = (m) => (m === 'activateCampaign' ? 'refuse' : null);
  await assert.rejects(stage(await sendCtx(t)), /refused/);
  instantly.fault = null;
  // Someone ends up in the first campaign whom this test never approved (added by hand, or left from an attempt that was then refused).
  const [first] = [...instantly.campaigns.values()];
  first.leads.set('stranger@not-ours.test', { id: 'lead_x', state: 'active', lead: { email: 'stranger@not-ours.test' } });
  const res = await stage(await sendCtx(t));
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /holds 1 address that Pivot has no approved, cleared email for/);
  assert.equal(first.status, 0, 'still off');
  assert.equal(first.activations, 0);
  // Removed by a person, the send finishes.
  first.leads.delete('stranger@not-ours.test');
  const { result } = await runToEnd(stage, t);
  assert.equal(result.next, 'signal');
  await assertSentOnce(instantly, t, 2);
});

test('a second batch for the same variants goes into the same campaigns: no second campaign, nobody added twice', async () => {
  const { t, hypothesis } = await draftBatch(4);
  const instantly = fakeInstantly();
  const stage = makeSend({ instantly, settings: LIVE });
  assert.equal((await stage(await sendCtx(t))).next, 'signal');

  await seedProspects(t, hypothesis, 4);
  const gen = fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
  await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...LIVE, batchSize: 4 } })(await ctxFor(t));
  assert.equal(gen.calls.length, 0, 'the variants are kept');
  const [second] = await pendingApprovals(t.id);
  await decide(second.id, 'approved');
  assert.equal((await stage(await sendCtx(t))).next, 'signal');

  assert.equal(calls(instantly, 'createCampaign').length, 2);
  await assertSentOnce(instantly, t, 8);
  const activations = await count("SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ? AND kind = 'instantly.campaign.activate' AND status = 'done'", t.id);
  assert.equal(activations, 4, 'each approved batch switches its campaigns on under its own key');
});

test('switching to dry run with part of a batch already in a campaign records nothing and says why', async () => {
  const { t } = await draftBatch(2);
  const instantly = fakeInstantly();
  instantly.fault = (m) => (m === 'activateCampaign' ? 'refuse' : null);
  await assert.rejects(makeSend({ instantly, settings: LIVE })(await sendCtx(t)), /refused/);
  const res = await makeSend({ instantly, settings: { ...LIVE, sendMode: 'dry_run' } })(await sendCtx(t));
  assert.equal(res.next, 'send');
  assert.match(res.pause ?? '', /already placed in an Instantly campaign/);
  assert.ok((await out(t)).every((m) => m.status === 'held'));
});

// ---------------------------------------------------------------------------
// The stop switch

test('the stop switch is read before every step that changes Instantly: set part way, the send stops there with nothing failed', async () => {
  // Stop sending the moment the nth check is made: before the 1st campaign, its leads, its activation, the 2nd campaign, ...
  for (let stopAt = 1; stopAt <= 6; stopAt++) {
    const { t } = await draftBatch(4);
    const instantly = fakeInstantly();
    let checks = 0;
    let stoppedFor: string | null = null;
    // The first read is the one at the start of the stage; the six after it guard the six writes.
    const stopped = async () => (++checks > stopAt ? (stoppedFor = 'bounce spike') : stoppedFor);
    const used = await sendSlotsUsedToday();
    const res = await makeSend({ instantly, settings: LIVE, stopped })(await sendCtx(t));
    const where = `stopped at check ${stopAt}`;

    assert.equal(res.next, 'send', where);
    assert.match(res.pause ?? '', /All sending is stopped: bounce spike/, where);
    assert.match(res.pause ?? '', /nothing was lost/);
    const writes = instantly.calls.filter((c) => ['createCampaign', 'addLeads', 'activateCampaign'].includes(c.method)).map((c) => c.method);
    assert.deepEqual(writes, ['createCampaign', 'addLeads', 'activateCampaign', 'createCampaign', 'addLeads', 'activateCampaign'].slice(0, stopAt - 1), `${where}: not one write after the stop`);
    const msgs = await out(t);
    assert.equal(msgs.filter((m) => m.status === 'failed').length, 0, `${where}: a stop is not a failure`);
    const sent = msgs.filter((m) => m.status === 'sent').length;
    assert.equal(sent, stopAt > 3 ? 2 : 0, where);
    assert.equal(msgs.filter((m) => m.status === 'held').length, 4 - sent);
    assert.equal(await sendSlotsUsedToday(), used + 4, 'the held emails keep their place under the cap');
    for (const m of msgs.filter((x) => x.status === 'held')) assert.notEqual((await prospectRow(m.prospect_id!)).status, 'contacted');

    // Still stopped: resuming does nothing more.
    const before = instantly.calls.length;
    const still = await makeSend({ instantly, settings: LIVE, stopped: async () => 'bounce spike' })(await sendCtx(t));
    assert.match(still.pause ?? '', /All sending is stopped/);
    assert.equal(instantly.calls.length, before);

    // Allowed again and resumed: it finishes from where it stopped, with nothing done twice.
    const { result } = await runToEnd(makeSend({ instantly, settings: LIVE, stopped: async () => null }), t);
    assert.equal(result.next, 'signal', where);
    await assertSentOnce(instantly, t, 4);
    assert.equal(calls(instantly, 'createCampaign').length, 2, where);
  }
});
