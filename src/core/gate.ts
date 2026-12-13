// The approval gate. Anything that leaves the building (email to strangers, changes to Company in a Box's own
// playbooks, spending) is held here until it is decided. A decision and what follows from it
// (cancelling held messages, moving the test on, queueing its next job) commit together.

import { companySendBlock, expired } from '../company/runs/company-runtime';
import { config } from './config';
import { all, getTest, insert, newId, now, one, run, tx, update } from './db';
import { enqueueStage } from './jobs';
import { currentPlaybook, savePlaybookVersion } from '../model/playbooks';
import type { Approval, ApprovalKind, PlaybookChangePayload, SendBatchPayload } from './types';

type Decision = 'approved' | 'rejected';

export async function requestApproval(opts: {
  testId: string | null;
  kind: ApprovalKind;
  summary: string;
  payload: SendBatchPayload | PlaybookChangePayload | object;
  workspaceId?: string;
}): Promise<Approval> {
  const workspaceId = opts.workspaceId ?? (opts.testId ? (await getTest(opts.testId))?.workspace_id : undefined) ?? 'ws_default';
  const approval = await insert<Approval>('approvals', {
    id: newId('a'),
    workspace_id: workspaceId,
    test_id: opts.testId,
    kind: opts.kind,
    summary: opts.summary,
    payload_json: JSON.stringify(opts.payload),
    status: 'pending',
    note: null,
    decided_by: null,
    created_at: now(),
    decided_at: null,
  });
  await gateHooks.onRequested(approval).catch(() => {});
  return approval;
}

export const gateHooks = {
  /** Called when an approval is filed. Replace to tell the owner. Must not throw. */
  onRequested: async (_approval: Approval): Promise<void> => {},
  /** Inside the decision's transaction: database work only, no outside calls. A throw undoes the decision. */
  inDecision: async (_approval: Approval, _decision: Decision): Promise<void> => {},
  /** After the decision is committed: queue follow-up work. Must not throw. */
  afterDecision: async (_approval: Approval, _decision: Decision): Promise<void> => {},
};

export const getApproval = (id: string) => one<Approval>('SELECT * FROM approvals WHERE id = ?', id);

export const pendingApprovals = (testId?: string): Promise<Approval[]> =>
  testId
    ? all<Approval>("SELECT * FROM approvals WHERE status = 'pending' AND test_id = ? ORDER BY created_at", testId)
    : all<Approval>("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at");

/** The most recent approval of this kind for a test, decided or not. */
export const latestApproval = (testId: string, kind: ApprovalKind) =>
  one<Approval>('SELECT * FROM approvals WHERE test_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT 1', testId, kind);

/** Record a decision, for a person (dashboard or CLI) or, once earned, an approval policy named in decidedBy. No stage or model calls it. */
export async function decide(id: string, decision: Decision, note?: string, decidedBy = 'person'): Promise<Approval> {
  await tx(async () => {
    // Only one decision wins, even if two arrive at once.
    const changed = await run("UPDATE approvals SET status = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'", decision, note ?? null, decidedBy, now(), id);
    if (!changed) {
      const existing = await getApproval(id);
      throw new Error(existing ? `Approval ${id} was already ${existing.status}` : `No approval ${id}`);
    }
    const approval = (await getApproval(id))!;

    if (decision === 'approved' && approval.test_id) {
      if (await expired(approval.test_id)) throw new Error('Company run ended.');
      if (approval.kind === 'send_batch' && config.sendMode === 'instantly') {
        const reason = await companySendBlock(approval.test_id, JSON.parse(approval.payload_json).pageId);
        if (reason) throw new Error(reason);
      }
    }
    if (approval.kind === 'send_batch') {
      const { messageIds } = JSON.parse(approval.payload_json) as SendBatchPayload;
      if (decision === 'rejected') for (const mid of messageIds) await run("UPDATE messages SET status = 'cancelled' WHERE id = ? AND status = 'held'", mid);
      const test = approval.test_id ? await getTest(approval.test_id) : undefined;
      if (test && test.stage === 'awaiting_approval' && test.status !== 'concluded') {
        if (decision === 'approved') {
          await update('tests', test.id, { stage: 'send', updated_at: now() });
          if (test.status === 'active') await enqueueStage(test.id, { priority: 500 });
        } else {
          // The next outreach run reads the note on this approval and redrafts.
          const pause_reason = `You rejected the batch${note ? `: ${note}` : ''}. Resume to redraft.`;
          await update('tests', test.id, { stage: 'outreach', status: 'paused', pause_reason, updated_at: now() });
        }
      }
    }

    if (approval.kind === 'playbook_change' && decision === 'approved') {
      const p = JSON.parse(approval.payload_json) as PlaybookChangePayload;
      // The new version takes force in the decision's transaction, for every worker at once. The text it
      // replaces is kept on the approval, and in the version history, for rollback.
      const previousContent = await currentPlaybook(p.playbook);
      await savePlaybookVersion(p.playbook, p.newContent, { approvalId: id, note: p.reason });
      await update('approvals', id, { payload_json: JSON.stringify({ ...p, previousContent }) });
    }
    await gateHooks.inDecision((await getApproval(id))!, decision);
  });

  const decided = (await getApproval(id))!;
  await gateHooks.afterDecision(decided, decision).catch(() => {});
  return decided;
}

/** The batch a send may act on: the latest send_batch approval, only if it was approved. */
export async function approvedBatch(testId: string): Promise<{ approval: Approval; payload: SendBatchPayload } | null> {
  const approval = await latestApproval(testId, 'send_batch');
  return approval?.status === 'approved' ? { approval, payload: JSON.parse(approval.payload_json) as SendBatchPayload } : null;
}
