import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb, getTest, insert, newId, now, one, run, update } from './db';
import { decide, getApproval } from './gate';
import { POLICY_ID, batchClass, classStanding, considerAutoApproval, inControl, policySettings, type BatchPayload, type PolicySettings } from './policy';
import { currentPlaybook, savePlaybookVersion } from '../model/playbooks';
import type { Approval, Test } from './types';
import { seedProspects, seedTest } from '../stages/outbound-testkit';

after(() => closeDb());

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
let k = 0;
/** A class of its own for each test, so they do not see each other's batches. */
const newClass = () => `outreach:test${++k}${newId('c').slice(2, 8)}`;

interface BatchOpts {
  size?: number;
  status?: 'pending' | 'approved' | 'rejected';
  by?: string;
  /** Hours ago it was decided and its emails went. Older than the 72 hour window means its results are in. */
  hoursAgo?: number;
  sent?: boolean;
  bounces?: number;
  stops?: number;
  workspaceId?: string;
  stage?: Test['stage'];
}

/** One batch as the stages would have left it: a test, its emails, what came back, and the approval that covers them. */
async function batch(cls: string, o: BatchOpts = {}): Promise<{ approval: Approval; t: Test }> {
  const { size = 10, hoursAgo = 200, status = 'approved', bounces = 0, stops = 0 } = o;
  const { test: t, hypothesis } = await seedTest(1, { stage: o.stage ?? 'signal', ...(o.workspaceId ? { workspace_id: o.workspaceId } : {}) });
  const sent = o.sent ?? status === 'approved';
  const messageIds: string[] = [];
  for (const [i, p] of (await seedProspects(t, hypothesis, size, { status: 'contacted' })).entries()) {
    const id = newId('m');
    messageIds.push(id);
    await insert('messages', {
      id, test_id: t.id, prospect_id: p.id, direction: 'out', body: 'Hi', status: sent ? 'sent' : status === 'rejected' ? 'cancelled' : 'held',
      sent_at: sent ? ago(hoursAgo) : null, created_at: ago(hoursAgo + 1),
    });
    const back = i < bounces ? 'bounce' : i < bounces + stops ? 'unsubscribe' : null;
    if (back) {
      await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: p.id, direction: 'in', body: 'x', status: 'received', classification: back, external_id: newId('x'), created_at: ago(hoursAgo - 1) });
    }
  }
  const payload: BatchPayload = { messageIds, variantIds: [], pageId: null, policyClass: cls };
  const approval = await insert<Approval>('approvals', {
    id: newId('a'), workspace_id: o.workspaceId ?? 'ws_default', test_id: t.id, kind: 'send_batch', summary: `${size} emails`, payload_json: JSON.stringify(payload),
    status, note: null, decided_by: status === 'pending' ? null : (o.by ?? 'person'), created_at: ago(hoursAgo + 1), decided_at: status === 'pending' ? null : ago(hoursAgo),
  });
  return { approval, t };
}
const clean = async (cls: string, n: number, o: BatchOpts = {}) => {
  for (let i = 0; i < n; i++) await batch(cls, o);
};
/** A freshly filed batch, as the outreach stage leaves it: held emails, a pending approval, the test waiting. */
const pending = (cls: string, o: BatchOpts = {}) => batch(cls, { status: 'pending', hoursAgo: 0, stage: 'awaiting_approval', ...o });

const ON = { minBatches: 3, controlShare: 0 };
const standing = (cls: string, now?: Date) => classStanding(cls, 'ws_default', { settings: ON, now });
const consider = (id: string, settings: Partial<PolicySettings> = ON) => considerAutoApproval(id, { settings });
const statusOf = async (id: string) => (await getApproval(id))!.status;

beforeEach(() => {
  process.env.PIVOT_AUTO_APPROVE = 'earned';
});
afterEach(() => {
  for (const name of ['PIVOT_AUTO_APPROVE', 'PIVOT_AUTO_APPROVE_MIN_BATCHES', 'PIVOT_AUTO_APPROVE_CONTROL_SHARE']) delete process.env[name];
});

test('off by default: with nothing set, a class that has earned everything still has every batch held', async () => {
  delete process.env.PIVOT_AUTO_APPROVE;
  assert.equal(policySettings().mode, 'off');
  const cls = newClass();
  await clean(cls, 12);
  assert.equal((await standing(cls)).earned, true, 'the standing is there');
  const { approval, t } = await pending(cls);
  for (const value of [undefined, '', 'true', '1', 'on', 'yes', 'always']) {
    if (value === undefined) delete process.env.PIVOT_AUTO_APPROVE;
    else process.env.PIVOT_AUTO_APPROVE = value;
    const d = await consider(approval.id, { minBatches: 1, controlShare: 0 });
    assert.equal(d.approved, false, `PIVOT_AUTO_APPROVE=${value}`);
    assert.match(d.reason, /off/);
  }
  const a = (await getApproval(approval.id))!;
  assert.deepEqual([a.status, a.decided_by, a.decided_at], ['pending', null, null], 'nothing changed');
  assert.equal((await getTest(t.id))!.stage, 'awaiting_approval');
  assert.equal(await one('SELECT 1 AS x FROM jobs WHERE test_id = ?', t.id), undefined);
});

test('the defaults are cautious: ten clean batches, a fifth held as a control; the class follows the playbook in force', async () => {
  const s = policySettings();
  assert.deepEqual([s.mode, s.minBatches, s.controlShare, s.maturityHours], ['earned', 10, 0.2, 72]);
  const withEnv = (min: string, share: string) => {
    process.env.PIVOT_AUTO_APPROVE_MIN_BATCHES = min;
    process.env.PIVOT_AUTO_APPROVE_CONTROL_SHARE = share;
    return [policySettings().minBatches, policySettings().controlShare];
  };
  assert.deepEqual(withEnv('25', '0.5'), [25, 0.5]);
  assert.deepEqual(withEnv('0', '7'), [1, 1], 'never fewer than one batch, never more than every batch held');
  const before = await batchClass('outreach');
  assert.match(before, /^outreach:[0-9a-f]{16}$/);
  assert.equal(await batchClass('outreach'), before, 'the same until the playbook changes');
  // An approved change to the playbook is a new class: what the old text earned does not carry over.
  await savePlaybookVersion('outreach', `${await currentPlaybook('outreach')}\n\nOne more rule.`, { note: 'test' });
  assert.notEqual(await batchClass('outreach'), before);
});

test("not earned below the threshold; earned at it, and then the decision is recorded as the policy's", async () => {
  const cls = newClass();
  await clean(cls, 2);
  const first = await pending(cls);
  const held = await consider(first.approval.id);
  assert.equal(held.approved, false);
  assert.match(held.reason, /2 of 3 batches approved by a person, sent and settled clean/);
  assert.equal(await statusOf(first.approval.id), 'pending');

  await clean(cls, 1);
  const second = await pending(cls);
  const d = await consider(second.approval.id);
  assert.deepEqual([d.approved, d.by], [true, POLICY_ID]);
  const a = (await getApproval(second.approval.id))!;
  assert.equal(a.status, 'approved');
  assert.equal(a.decided_by, POLICY_ID, 'the audit trail shows who decided');
  assert.match(a.note ?? '', /3 clean batches .* were approved by a person/);
  assert.ok(a.decided_at);
  // decide() did what it does for a person: the test moves to sending and its job is queued.
  assert.equal((await getTest(second.t.id))!.stage, 'send');
  assert.ok(await one("SELECT 1 AS x FROM jobs WHERE test_id = ? AND status = 'queued'", second.t.id));
  // Asked again about the same batch: the answer stands, and nothing is decided twice.
  const again = await consider(second.approval.id);
  assert.deepEqual([again.approved, again.by], [true, POLICY_ID]);
  // The earlier batch, held when the class had not earned it, can be looked at again now.
  assert.equal((await consider(first.approval.id)).approved, true);
});

test('only batches a person approved, that were sent, and whose results are in, count', async () => {
  const cls = newClass();
  await clean(cls, 2);
  await clean(cls, 5, { by: POLICY_ID }); // the policy's own approvals prove nothing about the policy
  await clean(cls, 5, { hoursAgo: 10 }); // sent, but the 72 hour window is still open
  await clean(cls, 5, { sent: false }); // approved in a dry run: nothing went
  await clean(cls, 5, { status: 'pending', hoursAgo: 0 });
  const s = await standing(cls);
  assert.deepEqual([s.cleanBatches, s.earned, s.sent], [2, false, 20]);
  // Time passes: the open windows close, and those batches now count.
  const later = await standing(cls, new Date(Date.now() + 80 * HOUR));
  assert.deepEqual([later.cleanBatches, later.earned], [7, true]);
});

test('a batch that names no class, or another class, or is in another workspace, is held: standing is not shared', async () => {
  const cls = newClass();
  await clean(cls, 5);
  assert.equal((await consider((await pending(newClass())).approval.id)).approved, false);
  const none = await pending(cls);
  await update('approvals', none.approval.id, { payload_json: JSON.stringify({ messageIds: [], variantIds: [], pageId: null }) });
  const d = await consider(none.approval.id);
  assert.equal(d.approved, false);
  assert.match(d.reason, /names no class/);
  await insert('workspaces', { id: 'ws_policy', name: 'Other', created_at: now() });
  assert.equal((await consider((await pending(cls, { workspaceId: 'ws_policy' })).approval.id)).approved, false);
  assert.equal((await consider((await pending(cls)).approval.id)).approved, true);
});

test('a fixed share of an earned class is still held for a person, chosen by a hash, the same every time', async () => {
  const cls = newClass();
  await clean(cls, 3);
  const settings = { minBatches: 3, controlShare: 0.3 };
  let heldAsControl = 0;
  const total = 60;
  for (let i = 0; i < total; i++) {
    const { approval } = await pending(cls, { size: 1 });
    const expectControl = inControl(approval.id, cls, 0.3);
    const d = await consider(approval.id, settings);
    assert.equal(d.approved, !expectControl);
    if (!expectControl) continue;
    heldAsControl++;
    assert.match(d.reason, /held for a person as a control \(30%/);
    assert.equal(await statusOf(approval.id), 'pending');
    // Asking again, or after a restart, does not let it through: the choice is not a coin tossed each time.
    assert.equal((await consider(approval.id, settings)).approved, false);
  }
  assert.ok(heldAsControl >= 8 && heldAsControl <= 30, `about 30% of ${total} are held, got ${heldAsControl}`);

  const everything = await pending(cls);
  assert.equal((await consider(everything.approval.id, { minBatches: 3, controlShare: 1 })).approved, false, 'a share of 1 holds every batch');
  assert.equal(inControl('a_anything', cls, 0), false);
  // A control batch that a person then approves is evidence like any other.
  await decide(everything.approval.id, 'approved');
  assert.equal((await getApproval(everything.approval.id))!.decided_by, 'person');
});

test('a rejection revokes it: the class starts again from zero, counting only what a person approves afterwards', async () => {
  const cls = newClass();
  await clean(cls, 6, { hoursAgo: 400 });
  assert.equal((await standing(cls)).earned, true);

  // A person looks at a control batch and turns it down.
  const control = await pending(cls);
  await decide(control.approval.id, 'rejected', 'this reads like a sales pitch');
  const s = await standing(cls);
  assert.equal(s.earned, false);
  assert.equal(s.cleanBatches, 0, 'the six from before no longer count');
  assert.match(s.revokedWhy ?? '', /a person rejected batch/);
  const next = await pending(cls);
  const d = await consider(next.approval.id);
  assert.equal(d.approved, false);
  assert.match(d.reason, /0 of 3 .* since it was revoked/);
  assert.equal(await statusOf(next.approval.id), 'pending');

  // Earned again only by fresh approvals, sent and settled, after the rejection.
  for (let i = 0; i < 3; i++) {
    const b = await batch(cls, { hoursAgo: 0 });
    await run('UPDATE approvals SET decided_at = ? WHERE id = ?', new Date(Date.now() + (i + 1) * HOUR).toISOString(), b.approval.id);
  }
  assert.equal((await standing(cls)).earned, false, 'not until their windows have closed');
  const again = await standing(cls, new Date(Date.now() + 500 * HOUR));
  assert.deepEqual([again.cleanBatches, again.earned], [3, true]);
});

test('a governor trip revokes it, whoever approved the batch that tripped', async () => {
  for (const by of ['person', POLICY_ID]) {
    const cls = newClass();
    await clean(cls, 6, { hoursAgo: 400 });
    assert.equal((await standing(cls)).earned, true);
    // Two people ask us to stop in one test: the governor's limit.
    await batch(cls, { by, hoursAgo: 100, stops: 2 });
    const s = await standing(cls);
    assert.deepEqual([s.earned, s.cleanBatches], [false, 0], by);
    assert.match(s.revokedWhy ?? '', /governor's limits were passed .* asked us to stop/);
    const next = await pending(cls);
    assert.equal((await consider(next.approval.id)).approved, false);
    assert.equal(await statusOf(next.approval.id), 'pending');
  }
  // Bounces over 5% of at least 20 sent in one test trip it too.
  const cls = newClass();
  await clean(cls, 6, { hoursAgo: 400 });
  await batch(cls, { size: 20, hoursAgo: 100, bounces: 2 });
  const s = await standing(cls);
  assert.equal(s.earned, false);
  assert.match(s.revokedWhy ?? '', /2 of 20 emails bounced/);
});

test("rates over the governor's limits across the class keep it from being earned, even with no single test tripping", async () => {
  const cls = newClass();
  // Five batches of 10, one bounce in each of four: 4 of 50 is 8%, and no test alone reaches 20 sent.
  await clean(cls, 4, { bounces: 1 });
  await clean(cls, 1);
  const s = await standing(cls);
  assert.deepEqual([s.revokedAt, s.cleanBatches, s.earned], [null, 5, false]);
  assert.match(s.short.join(' '), /bounce rate 8\.0%, over the 5% limit/);
  // One opt-out in each of six batches of 5: no test trips (the limit is two), but 6 of 30 is over the tolerated rate.
  const cls2 = newClass();
  await clean(cls2, 6, { size: 5, stops: 1 });
  const s2 = await standing(cls2);
  assert.equal(s2.earned, false);
  assert.match(s2.short.join(' '), /opt-out rate 20\.0%/);
});

test('a person who decides in the same moment wins; the policy never overrules them', async () => {
  const cls = newClass();
  await clean(cls, 3);
  // Approving at the same moment: one decision is recorded, and the policy reports whose it was.
  for (let i = 0; i < 5; i++) {
    const { approval } = await pending(cls);
    const [policy] = await Promise.all([consider(approval.id), decide(approval.id, 'approved').catch(() => null)]);
    const a = (await getApproval(approval.id))!;
    assert.equal(a.status, 'approved');
    assert.ok(['person', POLICY_ID].includes(a.decided_by!));
    assert.deepEqual([policy.approved, policy.by], [true, a.decided_by]);
  }
  // Rejecting at the same moment: if the person got there first, the batch stays rejected and the class is revoked with it.
  const { approval } = await pending(cls);
  const [policy] = await Promise.all([consider(approval.id), decide(approval.id, 'rejected', 'no').catch(() => null)]);
  const a = (await getApproval(approval.id))!;
  assert.equal(policy.approved, a.status === 'approved');
  if (a.status === 'rejected') {
    assert.equal(a.decided_by, 'person');
    assert.equal((await standing(cls)).earned, false);
  }
});
