// Specialist action dispatcher and autonomous company heartbeat runner.
//
// Bridges the company agent layer (swipe_items, company_agents) directly into the core
// outbound execution pipeline (prospects -> variants -> messages -> send_batch approval -> send stage).
// There is intentionally NO second email sender here: every outbound email goes through the same
// suppression list, approval gate, per-company autonomy policy, and idempotent send stage.

import { all, getTest, insert, insertIfAbsent, isSuppressed, newId, now, one, update } from '../core/db';
import { decide, requestApproval } from '../core/gate';
import { enqueueStage } from '../core/jobs';
import { log } from '../core/log';
import { considerAutoApproval } from '../core/policy';
import { normEmail } from '../core/guards';
import { sharedSuppression } from '../core/suppression';
import { BudgetSpentError } from './cost';
import { executeCompanyAgent } from './architect';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_DISPATCH_KINDS = new Set(['email_outreach', 'free_work_gift', 'reply_booking']);

export interface DispatchResult {
  itemId: string;
  dispatched: boolean;
  alreadyDispatched?: boolean;
  dispatchKind?: 'send_batch' | 'operator_task' | 'suppressed';
  approvalId?: string;
  messageId?: string;
  taskId?: string;
  queuedForSend?: boolean;
  reason?: string;
}

function parsePayload(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Idempotently dispatch one approved swipe_items record through the existing engine pipeline.
 * - Email actions with a valid recipient email enter prospects -> variants -> messages (held) ->
 *   approvals (send_batch). When explicitly approved by an operator, the batch is approved and
 *   the send stage is enqueued. When auto-approved by an agent, considerAutoApproval() decides
 *   (which enforces per-company autonomy_mode = 'review').
 * - Non-email actions (social posts, contact forms, code releases) queue an operator_task.
 */
export async function dispatchApprovedSwipeItem(
  itemId: string,
  opts: { operatorApproved?: boolean; actor?: string } = {},
): Promise<DispatchResult> {
  const item = await one<{
    id: string;
    workspace_id: string;
    test_id: string;
    agent_id: string | null;
    approval_id: string | null;
    kind: string;
    channel: string;
    recipient: string | null;
    title: string;
    body: string;
    why: string | null;
    evidence_url: string | null;
    payload_json: string | null;
    status: string;
    edited_body: string | null;
  }>('SELECT * FROM swipe_items WHERE id = ?', itemId);

  if (!item) return { itemId, dispatched: false, reason: 'swipe item not found' };
  if (item.status !== 'approved') return { itemId, dispatched: false, reason: `status is ${item.status}` };

  const payload = parsePayload(item.payload_json);
  if (typeof payload.dispatchedAt === 'string' && payload.dispatchedAt.length > 0) {
    return {
      itemId,
      dispatched: false,
      alreadyDispatched: true,
      dispatchKind: payload.dispatchKind as DispatchResult['dispatchKind'],
      approvalId: typeof payload.approvalId === 'string' ? payload.approvalId : undefined,
      messageId: typeof payload.messageId === 'string' ? payload.messageId : undefined,
      taskId: typeof payload.taskId === 'string' ? payload.taskId : undefined,
    };
  }

  const finalBody = (item.edited_body?.trim() || item.body).trim();
  const recipientEmail = item.recipient ? normEmail(item.recipient) : '';
  const isEmailAction = EMAIL_DISPATCH_KINDS.has(item.kind) && EMAIL_RE.test(recipientEmail);

  if (isEmailAction) {
    if ((await isSuppressed(recipientEmail)) || (await sharedSuppression(recipientEmail))) {
      const updatedPayload = { ...payload, dispatchedAt: now(), dispatchKind: 'suppressed', reason: 'recipient is on global suppression list' };
      await update('swipe_items', item.id, { payload_json: JSON.stringify(updatedPayload) });
      return { itemId, dispatched: false, dispatchKind: 'suppressed', reason: 'recipient is suppressed' };
    }

    const ts = now();
    // Reuse an existing prospect for this test + email if one already exists.
    let prospect = await one<{ id: string }>(
      'SELECT id FROM prospects WHERE test_id = ? AND lower(email) = ? LIMIT 1',
      item.test_id,
      recipientEmail,
    );
    if (!prospect) {
      const pid = newId('p');
      await insert('prospects', {
        id: pid,
        test_id: item.test_id,
        source: 'agent_dispatch',
        source_id: `swp:${item.id}`,
        email: recipientEmail,
        first_name: recipientEmail.split('@')[0] || 'there',
        status: 'queued',
        created_at: ts,
      });
      prospect = { id: pid };
    }

    const variantId = newId('v');
    await insert('variants', {
      id: variantId,
      test_id: item.test_id,
      label: 'AGENT',
      angle: item.kind,
      subject: item.title.slice(0, 180),
      body: finalBody,
      created_at: ts,
    });

    const messageId = newId('m');
    await insertIfAbsent('messages', {
      id: messageId,
      test_id: item.test_id,
      variant_id: variantId,
      prospect_id: prospect.id,
      direction: 'out',
      channel: 'email',
      subject: item.title.slice(0, 180),
      body: finalBody,
      status: 'held',
      classification: null,
      external_id: null,
      error: null,
      sent_at: null,
      created_at: ts,
    });

    const approval = await requestApproval({
      workspaceId: item.workspace_id,
      testId: item.test_id,
      kind: 'send_batch',
      summary: `Agent dispatch (${item.kind}) to ${recipientEmail}: "${item.title.slice(0, 100)}"`,
      payload: {
        messageIds: [messageId],
        variantIds: [variantId],
        count: 1,
        policyClass: 'agent-dispatch',
        swipeItemId: item.id,
      },
    });

    let queuedForSend = false;
    if (opts.operatorApproved) {
      await decide(approval.id, 'approved', 'Approved via CompanyOS review swipe', opts.actor ?? 'operator');
      await update('tests', item.test_id, { stage: 'send', updated_at: now() });
      await enqueueStage(item.test_id);
      queuedForSend = true;
    } else {
      const decision = await considerAutoApproval(approval.id);
      if (decision.approved) {
        await update('tests', item.test_id, { stage: 'send', updated_at: now() });
        await enqueueStage(item.test_id);
        queuedForSend = true;
      }
    }

    const updatedPayload = {
      ...payload,
      dispatchedAt: now(),
      dispatchKind: 'send_batch',
      approvalId: approval.id,
      messageId,
      queuedForSend,
    };
    await update('swipe_items', item.id, {
      approval_id: approval.id,
      payload_json: JSON.stringify(updatedPayload),
    });

    log.info('dispatched swipe email through send_batch pipeline', {
      item: item.id,
      test: item.test_id,
      approval: approval.id,
      queuedForSend,
    });

    return {
      itemId,
      dispatched: true,
      dispatchKind: 'send_batch',
      approvalId: approval.id,
      messageId,
      queuedForSend,
    };
  }

  // Non-email actions (social posts, contact forms, code releases, or drafts without an email recipient)
  // are queued as tracked operator_tasks so nothing disappears into a dead table.
  const taskId = newId('opt');
  const ts = now();
  await insert('operator_tasks', {
    id: taskId,
    workspace_id: item.workspace_id,
    test_id: item.test_id,
    connector_id: null,
    kind: item.kind,
    title: item.title.slice(0, 160),
    target_url: item.evidence_url || 'about:blank',
    instructions: [
      `Channel: ${item.channel}`,
      item.recipient ? `Recipient: ${item.recipient}` : null,
      item.why ? `Why: ${item.why}` : null,
      '',
      finalBody,
    ]
      .filter((x) => x !== null)
      .join('\n'),
    allowed_domains_json: '[]',
    status: 'queued',
    live_view_note: `Dispatched from approved swipe item ${item.id}.`,
    result_json: null,
    created_at: ts,
    updated_at: ts,
  });

  const updatedPayload = { ...payload, dispatchedAt: ts, dispatchKind: 'operator_task', taskId };
  await update('swipe_items', item.id, { payload_json: JSON.stringify(updatedPayload) });

  return { itemId, dispatched: true, dispatchKind: 'operator_task', taskId };
}

/** Dispatch any approved swipe_items that have not yet been dispatched. */
export async function dispatchApprovedSwipeItems(opts: { workspaceId?: string; limit?: number } = {}): Promise<DispatchResult[]> {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 25));
  const rows = opts.workspaceId
    ? await all<{ id: string }>(
        `SELECT id FROM swipe_items
          WHERE workspace_id = ?
            AND status = 'approved'
            AND (payload_json IS NULL OR payload_json NOT LIKE '%"dispatchedAt"%')
          ORDER BY COALESCE(decided_at, created_at) ASC
          LIMIT ?`,
        opts.workspaceId,
        limit,
      )
    : await all<{ id: string }>(
        `SELECT id FROM swipe_items
          WHERE status = 'approved'
            AND (payload_json IS NULL OR payload_json NOT LIKE '%"dispatchedAt"%')
          ORDER BY COALESCE(decided_at, created_at) ASC
          LIMIT ?`,
        limit,
      );

  const results: DispatchResult[] = [];
  for (const row of rows) {
    try {
      results.push(await dispatchApprovedSwipeItem(row.id, { operatorApproved: false }));
    } catch (err) {
      log.warn('swipe dispatch failed', { item: row.id, error: err instanceof Error ? err.message : String(err) });
      results.push({ itemId: row.id, dispatched: false, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

export interface HeartbeatSummary {
  ran: number;
  skippedBudget: number;
  errors: number;
  dispatched: number;
  agentIds: string[];
}

/**
 * Find enabled specialist agents on active companies with heartbeat_enabled = 1 whose last run
 * is older than their company's heartbeat_minutes (or who have never run), execute them under
 * atomic budgets, and dispatch any auto-approved actions.
 */
export async function runDueCompanyHeartbeats(
  opts: {
    limit?: number;
    nowMs?: number;
    executeAgent?: typeof executeCompanyAgent;
  } = {},
): Promise<HeartbeatSummary> {
  const limit = Math.max(1, Math.min(25, opts.limit ?? 5));
  const currentMs = opts.nowMs ?? Date.now();
  const runAgent = opts.executeAgent ?? executeCompanyAgent;

  const candidates = await all<{
    agent_id: string;
    test_id: string;
    slug: string;
    heartbeat_minutes: number;
    last_run_at: string | null;
  }>(
    `SELECT a.id AS agent_id,
            a.test_id,
            a.slug,
            b.heartbeat_minutes,
            (SELECT MAX(r.created_at) FROM company_agent_runs r WHERE r.agent_id = a.id) AS last_run_at
       FROM company_agents a
       JOIN company_blueprints b ON b.test_id = a.test_id
       JOIN tests t ON t.id = a.test_id
      WHERE t.status = 'active'
        AND b.heartbeat_enabled = 1
        AND a.enabled = 1
        AND a.spent_usd < a.budget_usd
        AND t.spent_usd < t.budget_usd
      ORDER BY last_run_at ASC NULLS FIRST, a.created_at ASC
      LIMIT ?`,
    limit * 3,
  );

  const due = candidates.filter((c) => {
    if (!c.last_run_at) return true;
    const intervalMs = Math.max(5, Number(c.heartbeat_minutes) || 60) * 60_000;
    const lastMs = Date.parse(c.last_run_at);
    return Number.isNaN(lastMs) || currentMs - lastMs >= intervalMs;
  });

  let ran = 0;
  let skippedBudget = 0;
  let errors = 0;
  const agentIds: string[] = [];

  for (const c of due.slice(0, limit)) {
    const test = await getTest(c.test_id);
    if (!test || test.status !== 'active') continue;
    try {
      await runAgent(c.test_id, c.agent_id, {
        directive: 'Scheduled autonomous heartbeat: review fresh signals and CRM state, and propose the highest-leverage next action.',
      });
      ran++;
      agentIds.push(c.agent_id);
    } catch (err) {
      if (err instanceof BudgetSpentError) {
        skippedBudget++;
      } else {
        errors++;
        log.warn('company heartbeat agent run failed', {
          test: c.test_id,
          agent: c.slug,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const dispatchedList = await dispatchApprovedSwipeItems({ limit: 25 });
  const dispatched = dispatchedList.filter((d) => d.dispatched).length;

  return { ran, skippedBudget, errors, dispatched, agentIds };
}
