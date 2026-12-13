// Earned automatic approval. At thousands of tests a person cannot approve every batch, so a class of batch
// can earn the right to go without one: requires standing from clean person-approved batches, holds a fixed
// deterministic control share for human review, and trips a send breaker that only new approvals can close.
//
// The rules:
//   - OFF unless PIVOT_AUTO_APPROVE=earned. Off, nothing here decides anything: every batch waits for a person.
//   - A class is the hash of the outreach playbook in force that drafted the batch. A changed playbook starts from nothing.
//   - A class has earned it when at least N batches of it were approved by a person, sent, had their signal
//     window close, and came back clean: no governor trip, bounce and opt-out rates under the governor's limits.
//   - A fixed share of batches is still held for a person as a control, chosen by a hash of the approval (never
//     by chance), so the same batch always lands on the same side. Those a person approves keep the evidence fresh.
//   - Any rejection of a batch of the class, and any governor trip in a test that sent one, revokes it: only
//     batches a person approves after that moment count.
//
// Standing is computed from the approvals and messages tables every time; no state is kept that could drift.
// An automatic decision goes through decide() in gate.ts with this policy's id, so the audit trail shows who decided.

import { createHash } from 'node:crypto';
import { config } from './config';
import { all, one } from './db';
import { decide, getApproval } from './gate';
import { BOUNCE_LIMIT, BOUNCE_MIN_SENT, STOP_LIMIT, governorTrips } from './guards';
import { currentPlaybook } from '../model/playbooks';
import { log } from './log';
import type { SendBatchPayload } from './types';

export const POLICY_ID = 'policy:earned-v1';

/** Opt-outs per email sent that the governor tolerates: its own limit over its own minimum sample. */
export const STOP_RATE_LIMIT = STOP_LIMIT / BOUNCE_MIN_SENT;

/** A send_batch payload, with the class the policy judges it by. */
export interface BatchPayload extends SendBatchPayload {
  policyClass?: string;
}

export interface PolicySettings {
  mode: 'off' | 'earned' | 'auto';
  /** Clean, person-approved batches a class needs before any batch goes by itself. */
  minBatches: number;
  /** The share of batches of an earned class still held for a person. */
  controlShare: number;
  /** A batch's results count once this long has passed since its last email went. */
  maturityHours: number;
}

const envNum = (name: string, fallback: number, min: number, max: number): number => {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
};

/** Read from the environment each time, so the owner's switch takes effect without a restart of anything else. */
export function policySettings(over: Partial<PolicySettings> = {}): PolicySettings {
  const raw = process.env.PIVOT_AUTO_APPROVE?.trim().toLowerCase();
  const mode: PolicySettings['mode'] = raw === 'auto' || raw === 'full' ? 'auto' : raw === 'earned' ? 'earned' : 'off';
  return {
    mode,
    minBatches: Math.round(envNum('PIVOT_AUTO_APPROVE_MIN_BATCHES', 10, 1, 10_000)),
    controlShare: envNum('PIVOT_AUTO_APPROVE_CONTROL_SHARE', 0.2, 0, 1),
    maturityHours: config.signalWindowHours,
    ...over,
  };
}

/** The class of the batches outreach files now: the playbook in force today. An approved change is a new class. */
export async function batchClass(playbook = 'outreach'): Promise<string> {
  return `${playbook}:${createHash('sha256').update(await currentPlaybook(playbook)).digest('hex').slice(0, 16)}`;
}

/** Whether a batch is held as a control: the first four bytes of a hash, against the share. Repeatable. */
export function inControl(approvalId: string, cls: string, share: number): boolean {
  return share > 0 && createHash('sha256').update(`control|${cls}|${approvalId}`).digest().readUInt32BE(0) / 2 ** 32 < share;
}

export interface Standing {
  class: string;
  earned: boolean;
  /** Clean, matured batches a person approved since the last revocation. */
  cleanBatches: number;
  needed: number;
  sent: number;
  bounces: number;
  stops: number;
  /** When the class last lost its standing, and why. Null if it never did. */
  revokedAt: string | null;
  revokedWhy: string | null;
  /** In plain words, what is still missing; empty when earned. */
  short: string[];
  line: string;
}

interface Counts {
  sent: number;
  bounces: number;
  stops: number;
}
interface BatchRow extends Counts {
  id: string;
  test_id: string | null;
  status: 'pending' | 'approved' | 'rejected';
  decided_by: string | null;
  decided_at: string | null;
  last_sent: string | null;
}
interface TestRow extends Counts {
  test_id: string;
  last_safety: string | null;
}

/** The most recent batches of a class that are looked at. Standing is about recent behaviour. */
const LOOKBACK = 500;

const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}%` : 'none');
const sum = (rows: Counts[], k: keyof Counts) => rows.reduce((n, r) => n + Number(r[k]), 0);

/** Where a class stands against the bar, counted from what was approved, sent and came back. */
export async function classStanding(cls: string, workspaceId = 'ws_default', opts: { now?: Date; settings?: Partial<PolicySettings> } = {}): Promise<Standing> {
  const s = policySettings(opts.settings);
  const now = opts.now ?? new Date();

  // The emails of a batch that were really sent, and how many of the people they went to bounced or opted out.
  const SENT = "m.test_id = a.test_id AND m.direction = 'out' AND m.status = 'sent' AND m.id IN (SELECT jsonb_array_elements_text(a.payload_json::jsonb -> 'messageIds'))";
  const back = (c: string) =>
    `(SELECT COUNT(DISTINCT r.prospect_id)::int FROM messages r WHERE r.test_id = a.test_id AND r.direction = 'in' AND r.classification = '${c}'
        AND r.prospect_id IN (SELECT m.prospect_id FROM messages m WHERE ${SENT}))`;
  const batches = await all<BatchRow>(
    `SELECT a.id, a.test_id, a.status, a.decided_by, a.decided_at,
            (SELECT COUNT(*)::int FROM messages m WHERE ${SENT}) AS sent,
            (SELECT MAX(m.sent_at) FROM messages m WHERE ${SENT}) AS last_sent,
            ${back('bounce')} AS bounces, ${back('unsubscribe')} AS stops
     FROM approvals a
     WHERE a.workspace_id = ? AND a.kind = 'send_batch' AND a.payload_json::jsonb ->> 'policyClass' = ?
     ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
    workspaceId,
    cls,
    LOOKBACK,
  );

  // The governor works per test. A test it would stop, having sent a batch of this class, counts against the class.
  const testIds = [...new Set(batches.filter((b) => b.test_id && b.sent > 0).map((b) => b.test_id!))];
  const people = (c: string) => `(COUNT(DISTINCT COALESCE(m.prospect_id, m.id)) FILTER (WHERE m.direction = 'in' AND m.classification = '${c}'))::int`;
  const tests = testIds.length
    ? await all<TestRow>(
        `SELECT m.test_id, (COUNT(*) FILTER (WHERE m.direction = 'out' AND m.status = 'sent'))::int AS sent,
                ${people('bounce')} AS bounces, ${people('unsubscribe')} AS stops,
                MAX(m.created_at) FILTER (WHERE m.direction = 'in' AND m.classification IN ('bounce', 'unsubscribe')) AS last_safety
         FROM messages m WHERE m.test_id IN (${testIds.map(() => '?').join(', ')}) GROUP BY m.test_id`,
        ...testIds,
      )
    : [];

  let revokedAt: string | null = null;
  let revokedWhy: string | null = null;
  const revoke = (at: string | null, why: string) => {
    const t = at ?? now.toISOString();
    if (!revokedAt || t > revokedAt) [revokedAt, revokedWhy] = [t, why];
  };
  const tripped = new Set<string>();
  for (const t of tests) {
    const trips = governorTrips({ sent: Number(t.sent), bounces: Number(t.bounces), stops: Number(t.stops) });
    if (!trips.length) continue;
    tripped.add(t.test_id);
    revoke(t.last_safety, `the governor's limits were passed in test ${t.test_id}: ${trips.join('; ')}`);
  }
  for (const b of batches) if (b.status === 'rejected') revoke(b.decided_at, `a person rejected batch ${b.id}`);

  const cutoff = new Date(now.getTime() - s.maturityHours * 3_600_000).toISOString();
  const since = revokedAt ?? '';
  const counted = batches.filter(
    (b) =>
      b.status === 'approved' && b.decided_by === 'person' && (b.decided_at ?? '') > since && b.sent > 0 &&
      !!b.last_sent && b.last_sent <= cutoff && b.stops < STOP_LIMIT && !(b.test_id && tripped.has(b.test_id)),
  );
  const [sent, bounces, stops] = [sum(counted, 'sent'), sum(counted, 'bounces'), sum(counted, 'stops')];

  const short: string[] = [];
  if (counted.length < s.minBatches) {
    short.push(`${counted.length} of ${s.minBatches} batches approved by a person, sent and settled clean${revokedAt ? ' since it was revoked' : ''}`);
  }
  if (sent && bounces / sent > BOUNCE_LIMIT) short.push(`bounce rate ${pct(bounces, sent)}, over the ${BOUNCE_LIMIT * 100}% limit`);
  if (sent && stops / sent > STOP_RATE_LIMIT) short.push(`opt-out rate ${pct(stops, sent)}, over the ${STOP_RATE_LIMIT * 100}% limit`);

  const earned = !short.length;
  return {
    class: cls, earned, cleanBatches: counted.length, needed: s.minBatches, sent, bounces, stops, revokedAt, revokedWhy, short,
    line:
      `${cls}: ${counted.length} of ${s.minBatches} clean batches approved by a person (${sent} emails, ${bounces} bounced, ${stops} opted out); ` +
      `${earned ? 'earned' : `not earned (${short.join('; ')})`}${revokedAt ? `; last revoked ${revokedAt}: ${revokedWhy}` : ''}`,
  };
}

export interface PolicyDecision {
  /** True when the batch is approved (by this policy now, or by anyone earlier). */
  approved: boolean;
  /** Who decided: this policy's id, or whoever had already decided. Null while it is held. */
  by: string | null;
  /** In plain words, why it went or why it is held for a person. */
  reason: string;
  standing?: Standing;
}

const held = (reason: string, standing?: Standing): PolicyDecision => ({ approved: false, by: null, reason, standing });
const alreadyDecided = (a: { status: string; decided_by: string | null }, standing?: Standing): PolicyDecision => ({
  approved: a.status === 'approved',
  by: a.decided_by,
  reason: `already ${a.status} by ${a.decided_by ?? 'someone'}`,
  standing,
});

/**
 * The one function outreach calls after it files a send_batch approval. It either approves the batch through
 * decide(), as this policy, or leaves it exactly as it is for a person. Safe to call again for the same
 * approval: the choice is the same every time, and only one decision wins.
 */
export async function considerAutoApproval(approvalId: string, opts: { now?: Date; settings?: Partial<PolicySettings> } = {}): Promise<PolicyDecision> {
  const s = policySettings(opts.settings);
  if (s.mode === 'off') return held('automatic approval is off (PIVOT_AUTO_APPROVE is not "earned" or "auto"); held for a person');

  const approval = await getApproval(approvalId);
  if (!approval || approval.kind !== 'send_batch') return held('not a send batch');
  if (approval.status !== 'pending') return alreadyDecided(approval);

  // Per-company autonomy policy always overrides global auto-approval.
  // If a company is explicitly set to "review", never auto-approve its outbound batches.
  if (approval.test_id) {
    const bp = await one<{ autonomy_mode: string }>(
      'SELECT autonomy_mode FROM company_blueprints WHERE test_id = ?',
      approval.test_id,
    );
    if (bp && bp.autonomy_mode === 'review') {
      return held('company autonomy_mode is "review"; held for a person');
    }
  }

  if (s.mode === 'auto') {
    const autoId = 'policy:auto-v1';
    const note = 'Approved by policy:auto-v1 (full-autonomy throwaway mode).';
    try {
      await decide(approval.id, 'approved', note, autoId);
    } catch (err) {
      const after = await getApproval(approval.id);
      if (after && after.status !== 'pending') return alreadyDecided(after);
      throw err;
    }
    log.info('batch auto-approved', { approval: approval.id, test: approval.test_id, policy: autoId });
    return { approved: true, by: autoId, reason: note };
  }

  let cls: string | undefined;
  try {
    cls = (JSON.parse(approval.payload_json) as BatchPayload).policyClass;
  } catch {
    cls = undefined;
  }
  if (!cls) return held('the batch names no class, so nothing vouches for it; held for a person');

  const standing = await classStanding(cls, approval.workspace_id, opts);
  if (!standing.earned) return held(`held for a person: ${standing.line}`, standing);
  if (inControl(approval.id, cls, s.controlShare)) {
    return held(`held for a person as a control (${Math.round(s.controlShare * 100)}% of batches of an earned class are)`, standing);
  }

  const note = `Approved by ${POLICY_ID}: ${standing.cleanBatches} clean batches of ${cls} were approved by a person (${standing.sent} emails, ${standing.bounces} bounced, ${standing.stops} opted out).`;
  try {
    await decide(approval.id, 'approved', note, POLICY_ID);
  } catch (err) {
    // A person decided in the same moment. Theirs stands.
    const after = await getApproval(approval.id);
    if (after && after.status !== 'pending') return alreadyDecided(after, standing);
    throw err;
  }
  log.info('batch approved by policy', { approval: approval.id, test: approval.test_id, policy: POLICY_ID, class: cls, cleanBatches: standing.cleanBatches });
  return { approved: true, by: POLICY_ID, reason: note, standing };
}
