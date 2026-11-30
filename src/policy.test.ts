import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { getTest, insert, newId, now, one, run, update } from './db';
import { decide, getApproval, requestApproval } from './gate';
import { POLICY_ID, batchClass, classStanding, considerAutoApproval, inControl, policySettings, type BatchPayload } from './policy';
import { currentPlaybook, savePlaybookVersion } from './playbooks';
import type { Approval, Test } from './types';
import { seedProspects, seedTest } from './stages/outbound-testkit';
import { closeDb as closeDbAfterTests } from './db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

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
  const size = o.size ?? 10;
  const hoursAgo = o.hoursAgo ?? 200;
  const status = o.status ?? 'approved';
  const { test: t, hypothesis } = await seedTest(1, { stage: o.stage ?? 'signal', ...(o.workspaceId ? { workspace_id: o.workspaceId } : {}) });
  const people = await seedProspects(t, hypothesis, size, { status: 'contacted' });
  const messageIds: string[] = [];
  for (const [i, p] of people.entries()) {
    const id = newId('m');
    messageIds.push(id);
    const sent = (o.sent ?? status === 'approved') === true;
    await insert('messages', {
      id, test_id: t.id, prospect_id: p.id, direction: 'out', body: 'Hi', status: sent ? 'sent' : status === 'rejected' ? 'cancelled' : 'held',
      sent_at: sent ? ago(hoursAgo) : null, created_at: ago(hoursAgo + 1),
    });
    const cls2 = i < (o.bounces ?? 0) ? 'bounce' : i < (o.bounces ?? 0) + (o.stops ?? 0) ? 'unsubscribe' : null;
    if (cls2) {
      await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: p.id, direction: 'in', body: 'x', status: 'received', classification: cls2, external_id: newId('x'), created_at: ago(hoursAgo - 1) });
    }
  }
  const payload: BatchPayload = { messageIds, variantIds: [], pageId: null, policyClass: cls };
  const approval = await insert<Approval>('approvals', {
    id: newId('a'),
    workspace_id: o.workspaceId ?? 'ws_default',
    test_id: t.id,
    kind: 'send_batch',
    summary: `${size} emails`,
    payload_json: JSON.stringify(payload),
    status,
    note: null,
    decided_by: status === 'pending' ? null : (o.by ?? 'person'),
    created_at: ago(hoursAgo + 1),
    decided_at: status === 'pending' ? null : ago(hoursAgo),
  });
  return { approval, t };
}
const clean = async (cls: string, n: number, o: BatchOpts = {}) => {
  for (let i = 0; i < n; i++) await batch(cls, o);
};
/** A freshly filed batch, as the outreach stage leaves it: held emails, a pending approval, the test waiting. */
const pending = (cls: string, o: BatchOpts = {}) => batch(cls, { status: 'pending', hoursAgo: 0, stage: 'awaiting_approval', ...o });

const ON = { minBatches: 3, controlShare: 0 };
beforeEach(() => {
  process.env.PIVOT_AUTO_APPROVE = 'earned';
});
afterEach(() => {
  delete process.env.PIVOT_AUTO_APPROVE;
  delete process.env.PIVOT_AUTO_APPROVE_MIN_BATCHES;
  delete process.env.PIVOT_AUTO_APPROVE_CONTROL_SHARE;
});

test('off by default: with nothing set, a class that has earned everything still has every batch held', async () => {
  delete process.env.PIVOT_AUTO_APPROVE;
  assert.equal(policySettings().mode, 'off');
  const cls = newClass();
  await clean(cls, 12);
  assert.equal((await classStanding(cls, 'ws_default', { settings: ON })).earned, true, 'the standing is there');
  const { approval, t } = await pending(cls);
  for (const value of [undefined, '', 'true', '1', 'on', 'yes', 'always']) {
    if (value === undefined) delete process.env.PIVOT_AUTO_APPROVE;
    else process.env.PIVOT_AUTO_APPROVE = value;
    const d = await considerAutoApproval(approval.id, { settings: { minBatches: 1, controlShare: 0 } });
    assert.equal(d.approved, false, `PIVOT_AUTO_APPROVE=${value}`);
    assert.match(d.reason, /off/);
  }
  const after = (await getApproval(approval.id))!;
  assert.deepEqual([after.status, after.decided_by, after.decided_at], ['pending', null, null], 'nothing changed');
  assert.equal((await getTest(t.id))!.stage, 'awaiting_approval');
  assert.equal(await one("SELECT 1 AS x FROM jobs WHERE test_id = ?", t.id), undefined);
});

test('the defaults are cautious: ten clean batches, a fifth held as a control; the class follows the playbook in force', async () => {
  const s = policySettings();
  assert.deepEqual([s.mode, s.minBatches, s.controlShare, s.maturityHours], ['earned', 10, 0.2, 72]);
  process.env.PIVOT_AUTO_APPROVE_MIN_BATCHES = '25';
  process.env.PIVOT_AUTO_APPROVE_CONTROL_SHARE = '0.5';
  assert.deepEqual([policySettings().minBatches, policySettings().controlShare], [25, 0.5]);
  process.env.PIVOT_AUTO_APPROVE_MIN_BATCHES = '0';
  process.env.PIVOT_AUTO_APPROVE_CONTROL_SHARE = '7';
  assert.deepEqual([policySettings().minBatches, policySettings().controlShare], [1, 1], 'never fewer than one batch, never more than every batch held');
  const before = await batchClass('outreach');
  assert.match(before, /^outreach:[0-9a-f]{16}$/);
  assert.equal(await batchClass('outreach'), before, 'the same until the playbook changes');
  // An approved change to the playbook is a new class: what the old text earned does not carry over.
  await savePlaybookVersion('outreach', `${await currentPlaybook('outreach')}

One more rule.`, { note: 'test' });
  assert.notEqual(await batchClass('outreach'), before);
});

test('not earned below the threshold; earned at it, and then the decision is recorded as the policy\'s', async () => {
  const cls = newClass();
  await clean(cls, 2);
  const first = await pending(cls);
  const held = await considerAutoApproval(first.approval.id, { settings: ON });
  assert.equal(held.approved, false);
  assert.match(held.reason, /2 of 3 batches approved by a person, sent and settled clean/);
  assert.equal((await getApproval(first.approval.id))!.status, 'pending');

  await clean(cls, 1);
  const second = await pending(cls);
  const d = await considerAutoApproval(second.approval.id, { settings: ON });
  assert.equal(d.approved, true);
  assert.equal(d.by, POLICY_ID);
  const after = (await getApproval(second.approval.id))!;
  assert.equal(after.status, 'approved');
  assert.equal(after.decided_by, POLICY_ID, 'the audit trail shows who decided');
  assert.match(after.note ?? '', /3 clean batches .* were approved by a person/);
  assert.ok(after.decided_at);
  // decide() did what it does for a person: the test moves to sending and its job is queued.
  assert.equal((await getTest(second.t.id))!.stage, 'send');
  assert.ok(await one("SELECT 1 AS x FROM jobs WHERE test_id = ? AND status = 'queued'", second.t.id));

  // Asked again about the same batch: the answer stands, and nothing is decided twice.
  const again = await considerAutoApproval(second.approval.id, { settings: ON });
  assert.deepEqual([again.approved, again.by], [true, POLICY_ID]);
  // The earlier batch, held when the class had not earned it, can be looked at again now.
  assert.equal((await considerAutoApproval(first.approval.id, { settings: ON })).approved, true);
});

test('only batches a person approved, that were sent, and whose results are in, count', async () => {
  const cls = newClass();
  await clean(cls, 2);
  await clean(cls, 5, { by: POLICY_ID }); // the policy's own approvals prove nothing about the policy
  await clean(cls, 5, { hoursAgo: 10 }); // sent, but the 72 hour window is still open
  await clean(cls, 5, { sent: false }); // approved in a dry run: nothing went
  await clean(cls, 5, { status: 'pending', hoursAgo: 0 });
  const s = await classStanding(cls, 'ws_default', { settings: ON });
  assert.equal(s.cleanBatches, 2);
  assert.equal(s.earned, false);
  assert.equal(s.sent, 20);
  // Time passes: the open windows close, and those batches now count.
  const later = await classStanding(cls, 'ws_default', { settings: ON, now: new Date(Date.now() + 80 * HOUR) });
  assert.equal(later.cleanBatches, 7);
  assert.equal(later.earned, true);
});

test('a batch that names no class, or another class, is held: standing is not shared', async () => {
  const cls = newClass();
  await clean(cls, 5);
  const other = await pending(newClass());
  assert.equal((await considerAutoApproval(other.approval.id, { settings: ON })).approved, false);
  const none = await pending(cls);
  await update('approvals', none.approval.id, { payload_json: JSON.stringify({ messageIds: [], variantIds: [], pageId: null }) });
  const d = await considerAutoApproval(none.approval.id, { settings: ON });
  assert.equal(d.approved, false);
  assert.match(d.reason, /names no class/);
  // Another workspace has not seen this class behave.
  await insert('workspaces', { id: 'ws_policy', name: 'Other', created_at: now() });
  const foreign = await pending(cls, { workspaceId: 'ws_policy' });
  assert.equal((await considerAutoApproval(foreign.approval.id, { settings: ON })).approved, false);
  assert.equal((await considerAutoApproval((await pending(cls)).approval.id, { settings: ON })).approved, true);
});

test('a fixed share of an earned class is still held for a person, chosen by a hash, the same every time', async () => {
  const cls = newClass();
  await clean(cls, 3);
  const settings = { minBatches: 3, controlShare: 0.3 };
  let heldAsControl = 0;
  let approved = 0;
  const total = 60;
  for (let i = 0; i < total; i++) {
    const { approval } = await pending(cls, { size: 1 });
    const expectControl = inControl(approval.id, cls, 0.3);
    const d = await considerAutoApproval(approval.id, { settings });
    assert.equal(d.approved, !expectControl);
    if (expectControl) {
      heldAsControl++;
      assert.match(d.reason, /held for a person as a control \(30%/);
      assert.equal((await getApproval(approval.id))!.status, 'pending');
      // Asking again, or after a restart, does not let it through: the choice is not a coin tossed each time.
      assert.equal((await considerAutoApproval(approval.id, { settings })).approved, false);
    } else approved++;
  }
  assert.equal(heldAsControl + approved, total);
  assert.ok(heldAsControl >= 8 && heldAsControl <= 30, `about 30% of ${total} are held, got ${heldAsControl}`);

  const everything = await pending(cls);
  assert.equal((await considerAutoApproval(everything.approval.id, { settings: { minBatches: 3, controlShare: 1 } })).approved, false, 'a share of 1 holds every batch');
  assert.equal(inControl('a_anything', cls, 0), false);
  // A control batch that a person then approves is evidence like any other.
  await decide(everything.approval.id, 'approved');
  assert.equal((await getApproval(everything.approval.id))!.decided_by, 'person');
});

test('a rejection revokes it: the class starts again from zero, counting only what a person approves afterwards', async () => {
  const cls = newClass();
  await clean(cls, 6, { hoursAgo: 400 });
  assert.equal((await classStanding(cls, 'ws_default', { settings: ON })).earned, true);

  // A person looks at a control batch and turns it down.
  const control = await pending(cls);
  await decide(control.approval.id, 'rejected', 'this reads like a sales pitch');
  const s = await classStanding(cls, 'ws_default', { settings: ON });
  assert.equal(s.earned, false);
  assert.equal(s.cleanBatches, 0, 'the six from before no longer count');
  assert.match(s.revokedWhy ?? '', /a person rejected batch/);
  const next = await pending(cls);
  const d = await considerAutoApproval(next.approval.id, { settings: ON });
  assert.equal(d.approved, false);
  assert.match(d.reason, /0 of 3 .* since it was revoked/);
  assert.equal((await getApproval(next.approval.id))!.status, 'pending');

  // Earned again only by fresh approvals, sent and settled, after the rejection.
  const future = new Date(Date.now() + 500 * HOUR);
  for (let i = 0; i < 3; i++) {
    const b = await batch(cls, { hoursAgo: 0 });
    await run('UPDATE approvals SET decided_at = ? WHERE id = ?', new Date(Date.now() + (i + 1) * HOUR).toISOString(), b.approval.id);
  }
  assert.equal((await classStanding(cls, 'ws_default', { settings: ON })).earned, false, 'not until their windows have closed');
  const again = await classStanding(cls, 'ws_default', { settings: ON, now: future });
  assert.equal(again.cleanBatches, 3);
  assert.equal(again.earned, true);
});

test('a governor trip revokes it, whoever approved the batch that tripped', async () => {
  for (const by of ['person', POLICY_ID]) {
    const cls = newClass();
    await clean(cls, 6, { hoursAgo: 400 });
    assert.equal((await classStanding(cls, 'ws_default', { settings: ON })).earned, true);
    // Two people ask us to stop in one test: the governor's limit.
    await batch(cls, { by, hoursAgo: 100, stops: 2 });
    const s = await classStanding(cls, 'ws_default', { settings: ON });
    assert.equal(s.earned, false, by);
    assert.equal(s.cleanBatches, 0);
    assert.match(s.revokedWhy ?? '', /governor's limits were passed .* asked us to stop/);
    const next = await pending(cls);
    assert.equal((await considerAutoApproval(next.approval.id, { settings: ON })).approved, false);
    assert.equal((await getApproval(next.approval.id))!.status, 'pending');
  }

  // Bounces over 5% of at least 20 sent in one test trip it too.
  const cls = newClass();
  await clean(cls, 6, { hoursAgo: 400 });
  await batch(cls, { size: 20, hoursAgo: 100, bounces: 2 });
  const s = await classStanding(cls, 'ws_default', { settings: ON });
  assert.equal(s.earned, false);
  assert.match(s.revokedWhy ?? '', /2 of 20 emails bounced/);
});

test('rates over the governor\'s limits across the class keep it from being earned, even with no single test tripping', async () => {
  const cls = newClass();
  // Five batches of 10, one bounce in each of four: 4 of 50 is 8%, and no test alone reaches 20 sent.
  await clean(cls, 4, { bounces: 1 });
  await clean(cls, 1);
  const s = await classStanding(cls, 'ws_default', { settings: ON });
  assert.equal(s.revokedAt, null);
  assert.equal(s.cleanBatches, 5);
  assert.equal(s.earned, false);
  assert.match(s.short.join(' '), /bounce rate 8\.0%, over the 5% limit/);
  // One opt-out in each of six batches of 10: no test trips (the limit is two), but 6 of 50 is over the tolerated rate.
  const cls2 = newClass();
  await clean(cls2, 6, { size: 5, stops: 1 });
  const s2 = await classStanding(cls2, 'ws_default', { settings: ON });
  assert.equal(s2.earned, false);
  assert.match(s2.short.join(' '), /opt-out rate 20\.0%/);
});

test('a person who decides in the same moment wins; the policy never overrules them', async () => {
  const cls = newClass();
  await clean(cls, 3);
  // Approving at the same moment: one decision is recorded, and the policy reports whose it was.
  for (let i = 0; i < 5; i++) {
    const { approval } = await pending(cls);
    const [policy] = await Promise.all([considerAutoApproval(approval.id, { settings: ON }), decide(approval.id, 'approved').catch(() => null)]);
    const after = (await getApproval(approval.id))!;
    assert.equal(after.status, 'approved');
    assert.ok(['person', POLICY_ID].includes(after.decided_by!));
    assert.deepEqual([policy.approved, policy.by], [true, after.decided_by]);
  }
  // Rejecting at the same moment: if the person got there first, the batch stays rejected and the class is revoked with it.
  const { approval } = await pending(cls);
  const [policy] = await Promise.all([considerAutoApproval(approval.id, { settings: ON }), decide(approval.id, 'rejected', 'no').catch(() => null)]);
  const after = (await getApproval(approval.id))!;
  assert.equal(policy.approved, after.status === 'approved');
  if (after.status === 'rejected') {
    assert.equal(after.decided_by, 'person');
    assert.equal((await classStanding(cls, 'ws_default', { settings: ON })).earned, false);
  }
});
