import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentPlaybook, playbookHistory, rollbackPlaybook, shippedPlaybook } from './playbooks';
import { decide, getApproval, requestApproval } from '../core/gate';
import type { PlaybookChangePayload } from '../core/types';

test('an approved change takes force from the database; a rejected one does not', async () => {
  const shipped = shippedPlaybook('outreach');
  assert.equal(await currentPlaybook('outreach'), shipped);

  const rejected = await requestApproval({ testId: null, kind: 'playbook_change', summary: 's', payload: { playbook: 'outreach', reason: 'r', newContent: 'REJECTED TEXT' } });
  await decide(rejected.id, 'rejected');
  assert.equal(await currentPlaybook('outreach'), shipped);

  const a = await requestApproval({ testId: null, kind: 'playbook_change', summary: 's', payload: { playbook: 'outreach', reason: 'shorter emails got 2x replies (8/40 vs 4/40)', newContent: 'NEW TEXT' } });
  await decide(a.id, 'approved');
  assert.equal(await currentPlaybook('outreach'), 'NEW TEXT');
  // The replaced text is kept on the approval.
  const payload = JSON.parse((await getApproval(a.id))!.payload_json) as PlaybookChangePayload;
  assert.equal(payload.previousContent, shipped);
});

test('rollback restores the earlier text and only adds to the history', async () => {
  const before = (await playbookHistory('outreach')).length;
  await rollbackPlaybook('outreach');
  assert.equal(await currentPlaybook('outreach'), shippedPlaybook('outreach'));
  assert.equal((await playbookHistory('outreach')).length, before + 1);
  await rollbackPlaybook('outreach', 'shipped');
  assert.equal(await currentPlaybook('outreach'), shippedPlaybook('outreach'));
});

test('a change to a playbook that does not exist, or with a bad name, is refused', async () => {
  for (const playbook of ['no-such-playbook', '../etc/passwd']) {
    const a = await requestApproval({ testId: null, kind: 'playbook_change', summary: 's', payload: { playbook, reason: 'r', newContent: 'x' } });
    await assert.rejects(decide(a.id, 'approved'));
    assert.equal((await getApproval(a.id))!.status, 'pending', 'the decision rolled back with the failed change');
  }
});
