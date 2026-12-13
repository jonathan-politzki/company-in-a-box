import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { activatedCampaigns, pauseActiveCampaigns } from './campaigns';
import { allowSending, stopSending } from '../core/control';
import { closeDb, count } from '../core/db';
import { decide, pendingApprovals } from '../core/gate';
import type { OutboundSettings } from '../core/guards';
import { makeOutreach } from '../stages/outreach';
import { makeSend } from '../stages/send';
import { SETTINGS, ctxFor, draftBatch, fakeApollo, fakeGenerate, fakeInstantly, goodDrafts, httpLike, outMessages, seedProspects } from '../stages/outbound-testkit';

after(() => closeDb());

const LIVE: OutboundSettings = { ...SETTINGS, sendMode: 'instantly', dailySendCap: 100_000, publicBaseUrl: 'https://pivot.example-tests.dev' };
const pauses = (i: ReturnType<typeof fakeInstantly>) => i.calls.filter((c) => c.method === 'pauseCampaign').map((c) => c.args[0] as string);

test('every campaign Company in a Box switched on is paused, once each; a second call the same day asks Instantly nothing', async () => {
  const instantly = fakeInstantly();
  assert.deepEqual(await pauseActiveCampaigns({ instantly }), { paused: 0, failed: [] }, 'nothing was ever activated');

  const a = await draftBatch(4, { settings: LIVE });
  const b = await draftBatch(2, { settings: LIVE });
  const neverSent = await draftBatch(2, { settings: LIVE, decision: null });
  for (const x of [a, b]) await makeSend({ instantly, settings: LIVE })(await ctxFor(x.t, 'send'));
  // A campaign someone else made in the same Instantly account is not Company in a Box's to touch.
  const foreign = await instantly.createCampaign({ name: 'the sales team', subject: 's', body: 'b', sendingAccount: 'x@y.test', dailyLimit: 5 });
  await instantly.activateCampaign(foreign.id);
  const mine = [...instantly.campaigns.values()].filter((c) => c.id !== foreign.id);
  assert.equal(mine.length, 4);
  assert.ok(mine.every((c) => c.status === 1));
  assert.deepEqual((await activatedCampaigns()).map((c) => c.campaign).sort(), mine.map((c) => c.id).sort());

  const res = await pauseActiveCampaigns({ instantly });
  assert.deepEqual(res, { paused: 4, failed: [] });
  assert.ok(mine.every((c) => c.status === 2), 'all paused at Instantly');
  assert.equal(instantly.campaigns.get(foreign.id)!.status, 1);
  assert.deepEqual(pauses(instantly).sort(), mine.map((c) => c.id).sort());
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'instantly.campaign.pause' AND status = 'done'"), 4, 'each pause is in the ledger');
  assert.equal((await outMessages(neverSent.t)).every((m) => m.status === 'held'), true);

  const again = await pauseActiveCampaigns({ instantly });
  assert.deepEqual(again, { paused: 4, failed: [] });
  assert.equal(pauses(instantly).length, 4, 'not called again');
  // The next day it is a new action.
  await pauseActiveCampaigns({ instantly, now: () => new Date(Date.now() + 86_400_000) });
  assert.equal(pauses(instantly).length, 8);
});

test('a campaign that could not be paused is named, the rest are still paused, and the next call tries it again', async () => {
  const instantly = fakeInstantly();
  const { t } = await draftBatch(4, { settings: LIVE });
  await makeSend({ instantly, settings: LIVE })(await ctxFor(t, 'send'));
  const mine = [...instantly.campaigns.values()];
  const before = pauses(instantly).length;
  const real = instantly.pauseCampaign;
  let broken = true;
  instantly.pauseCampaign = async (id) => {
    if (broken && id === mine[0].id) {
      instantly.calls.push({ method: 'pauseCampaign', args: [id] });
      throw httpLike('instantly POST /campaigns/x/pause: timed out', false);
    }
    return real(id);
  };
  const res = await pauseActiveCampaigns({ instantly });
  assert.equal(res.failed.length, 1);
  assert.match(res.failed[0], new RegExp(`^${mine[0].id}: .*timed out`));
  assert.ok(res.paused >= 1);
  assert.equal(mine[1].status, 2);
  assert.equal(mine[0].status, 1, 'still sending, and the caller was told');

  broken = false;
  const retry = await pauseActiveCampaigns({ instantly });
  assert.deepEqual(retry.failed, []);
  assert.equal(mine[0].status, 2);
  assert.ok(pauses(instantly).length > before);
});

test('stopped, allowed, sent again, stopped again on the same day: the campaign switched back on is paused again', async () => {
  const instantly = fakeInstantly();
  const { t, hypothesis } = await draftBatch(2, { settings: LIVE });
  const stage = makeSend({ instantly, settings: LIVE });
  await stage(await ctxFor(t, 'send'));
  await stopSending('bounce spike');
  try {
    await pauseActiveCampaigns({ instantly });
    const mine = [...instantly.campaigns.values()];
    assert.ok(mine.every((c) => c.status === 2));

    // While stopped, an approved batch does not move: nothing is asked of Instantly and nothing is failed.
    await seedProspects(t, hypothesis, 2);
    const gen = fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
    await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...LIVE, batchSize: 2 } })(await ctxFor(t));
    await decide((await pendingApprovals(t.id))[0].id, 'approved');
    const callsBefore = instantly.calls.length;
    const halted = await stage(await ctxFor(t, 'send'));
    assert.equal(halted.next, 'send');
    assert.match(halted.pause ?? '', /All sending is stopped: bounce spike/);
    assert.equal(instantly.calls.length, callsBefore);
    assert.equal((await outMessages(t)).filter((m) => m.status === 'held').length, 2);
    assert.equal((await outMessages(t)).filter((m) => m.status === 'failed').length, 0);

    await allowSending();
    assert.equal((await stage(await ctxFor(t, 'send'))).next, 'signal');
    assert.ok(mine.every((c) => c.status === 1), 'the second batch switched them on again');

    await stopSending('again');
    const ids = mine.map((c) => c.id);
    const before = pauses(instantly).filter((id) => ids.includes(id)).length;
    // (The ledger also holds the campaigns of the earlier tests in this file; they are replayed, not called.)
    assert.deepEqual((await pauseActiveCampaigns({ instantly })).failed, []);
    assert.equal(pauses(instantly).filter((id) => ids.includes(id)).length, before + 2, 'a recorded pause from this morning does not stand in for this one');
    assert.ok(mine.every((c) => c.status === 2));
  } finally {
    await allowSending();
  }
});

test('with no Instantly key the caller is told every campaign is still sending', async () => {
  const instantly = fakeInstantly();
  const { t } = await draftBatch(2, { settings: LIVE });
  await makeSend({ instantly, settings: LIVE })(await ctxFor(t, 'send'));
  const dead = fakeInstantly();
  dead.pauseCampaign = async () => {
    throw Object.assign(new Error('INSTANTLY_API_KEY is not set. Put an Instantly API v2 key in .env and resume.'), { definite: true });
  };
  const res = await pauseActiveCampaigns({ instantly: dead, now: () => new Date(Date.now() + 5 * 86_400_000) });
  assert.equal(res.paused, 0);
  assert.ok(res.failed.length >= 2);
  assert.ok(res.failed.every((f) => /INSTANTLY_API_KEY is not set/.test(f)));
});
