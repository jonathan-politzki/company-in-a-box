// Sending identities: every test sends from its own mailbox, on a domain no other active test uses, so bounces
// and complaints only hurt that test's domain. The rules:
//   - Company in a Box never creates a mailbox; syncIdentities() reads Instantly (one read-only call).
//   - Ready only when Instantly says active and the warm-up score is at least READY_WARMUP_SCORE.
//   - A mailbox on a protected domain (PIVOT_PROTECTED_DOMAINS, and subdomains) is never ready or assigned, and the
//     send guard refuses it (guards.senderAddressProblem).
//   - One test per domain: test_senders has a unique index on domain, and assignment runs under one lock.
//   - A concluded test releases its mailbox; if it sent, the domain cools down for DOMAIN_COOLDOWN_DAYS. Every
//     release is recorded (sender_releases).
//   - No mailbox of its own: nothing is sent, unless PIVOT_SHARED_SENDER=allow (INSTANTLY_SENDING_ACCOUNT).
// No provider call inside a transaction.

import { config } from '../core/config';
import { all, count, getTest, insertIfAbsent, newId, one, run, tx, update } from '../core/db';
import { domainOf, identityTag, normEmail, outboundSettings, protectedDomainOf, senderAddressProblem, type OutboundSettings } from '../core/guards';
import { log } from '../core/log';
import { instantly as defaultInstantly, type InstantlyAccount, type InstantlyClient } from '../tools/instantly';
import type { BatchSender, IdentityStatus, SenderRelease, SendingIdentity, Test, TestSender } from '../core/types';

/** A mailbox is ready for cold email only at or above this warm-up score (Instantly's, 0 to 100). */
export const READY_WARMUP_SCORE = 80;
/** After a test that sent from a domain lets it go, no other test gets that domain for this many days. */
export const DOMAIN_COOLDOWN_DAYS = 14;
/** The day's limit for a mailbox when the provider reports none. */
export const DEFAULT_IDENTITY_DAILY_LIMIT = 20;

const DAY_MS = 86_400_000;
const lock = () => one('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', 'pivot.senders');

/** The commands a person runs to give a test a mailbox, for the messages that tell them to. */
export function addMailboxSteps(testRef: string): string {
  return (
    `In Instantly, add a mailbox on a domain no other test uses (never your own company's domain), turn warm-up on and wait until its warm-up score is at least ${READY_WARMUP_SCORE}. ` +
    `Then run \`pivot senders sync\` and \`pivot senders assign ${testRef}\` (or use Sending mailboxes in System), and resume the test.`
  );
}

/** The status a provider's account earns, before Company in a Box's own holds (retired, paused by Company in a Box) are applied. */
export function statusFromProvider(
  a: Pick<InstantlyAccount, 'email' | 'status' | 'statusText' | 'warmupScore' | 'warmupStatus'>,
  protectedDomains: string[],
): { status: IdentityStatus; providerStatus: string } {
  const score = a.warmupScore;
  const providerStatus = `${a.statusText}; warm-up ${a.warmupStatus === 1 ? 'on' : a.warmupStatus === 0 ? 'off' : 'unknown'}, score ${score ?? 'none'}`;
  const hit = protectedDomainOf(domainOf(a.email), protectedDomains);
  if (hit) return { status: 'paused', providerStatus: `${providerStatus}; on the protected domain ${hit}, never used` };
  if (a.status !== 1) return { status: 'paused', providerStatus };
  return { status: score === null || score < READY_WARMUP_SCORE ? 'warming' : 'ready', providerStatus };
}

export interface SyncResult {
  added: string[];
  updated: number;
  /** Mailboxes Company in a Box knew of that Instantly no longer lists. They are paused. */
  missing: string[];
  ready: number;
}

/** Read every mailbox from Instantly and record it. Company in a Box's own retire or pause wins over what Instantly says. */
export async function syncIdentities(opts: { workspaceId?: string; instantly?: InstantlyClient; now?: Date; protectedDomains?: string[] } = {}): Promise<SyncResult> {
  const ws = opts.workspaceId ?? 'ws_default';
  const protectedDomains = opts.protectedDomains ?? config.protectedDomains;
  const stamp = (opts.now ?? new Date()).toISOString();
  const accounts = (await (opts.instantly ?? defaultInstantly).listAccounts()).filter((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email));

  const result = await tx(async () => {
    await lock();
    const added: string[] = [];
    let updated = 0;
    const seen = new Set<string>();
    for (const a of accounts) {
      const email = normEmail(a.email);
      if (seen.has(email)) continue;
      seen.add(email);
      const { status, providerStatus } = statusFromProvider(a, protectedDomains);
      const synced = { daily_limit: a.dailyLimit, warmup_score: a.warmupScore, provider_status: providerStatus, last_synced_at: stamp };
      const row = { id: newId('si'), workspace_id: ws, provider: 'instantly', email, domain: domainOf(email), status, pause_reason: null, created_at: stamp, notes: null };
      if (await insertIfAbsent('sending_identities', { ...row, ...synced })) {
        added.push(email);
        continue;
      }
      const known = (await identityByEmail(email))!;
      await update('sending_identities', known.id, { status: known.status === 'retired' ? 'retired' : known.pause_reason ? 'paused' : status, ...synced });
      updated++;
    }
    // Known here, gone from Instantly: paused, not retired, in case it comes back.
    const missing: string[] = [];
    for (const row of await all<SendingIdentity>("SELECT * FROM sending_identities WHERE workspace_id = ? AND provider = 'instantly' AND status <> 'retired'", ws)) {
      if (seen.has(row.email)) continue;
      missing.push(row.email);
      await update('sending_identities', row.id, { status: 'paused', provider_status: 'not in Instantly any more', last_synced_at: stamp });
    }
    const ready = await count("SELECT COUNT(*)::int AS n FROM sending_identities WHERE workspace_id = ? AND status = 'ready'", ws);
    return { added, updated, missing, ready };
  });
  log.info('sending identities synced', { workspace: ws, added: result.added.length, updated: result.updated, missing: result.missing.length, ready: result.ready });
  return result;
}

export const identityById = (id: string) => one<SendingIdentity>('SELECT * FROM sending_identities WHERE id = ?', id);
export const identityByEmail = (email: string) => one<SendingIdentity>('SELECT * FROM sending_identities WHERE email = ?', normEmail(email));

/** The identity a test holds now, with the hold. */
export async function heldBy(testId: string): Promise<{ hold: TestSender; identity: SendingIdentity } | null> {
  const hold = await one<TestSender>('SELECT * FROM test_senders WHERE test_id = ?', testId);
  const identity = hold && (await identityById(hold.identity_id));
  return hold && identity ? { hold, identity } : null;
}

/** Send slots taken under the cap from one identity: by one test, and/or since a day. */
const slotsFrom = (identityId: string, by: { testId?: string; since?: string }) =>
  count(
    `SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'send.slot' AND status = 'done' AND (?::text IS NULL OR test_id = ?)
     AND (?::text IS NULL OR created_at >= ?) AND position(? in COALESCE(request_json, '')) > 0`,
    by.testId ?? null, by.testId ?? null, by.since ?? null, by.since ?? null, identityTag(identityId),
  );

const holderOf = (domain: string) => one<{ slug: string }>('SELECT t.slug FROM test_senders s JOIN tests t ON t.id = s.test_id WHERE s.domain = ?', domain);
const lastReleaseOf = (testId: string) =>
  one<SenderRelease & { email: string; status: IdentityStatus }>(
    'SELECT r.*, i.email, i.status FROM sender_releases r JOIN sending_identities i ON i.id = r.identity_id WHERE r.test_id = ? ORDER BY r.released_at DESC, r.id DESC LIMIT 1',
    testId,
  );

/**
 * The test lets its mailbox go. If it sent anything from it, the domain cools down for `cooldownDays`. Records why.
 * Joins a surrounding transaction; safe to call twice.
 */
export async function releaseSender(testId: string, reason: string, opts: { now?: Date; cooldownDays?: number } = {}): Promise<SenderRelease | null> {
  const at = opts.now ?? new Date();
  const days = opts.cooldownDays ?? DOMAIN_COOLDOWN_DAYS;
  return tx(async () => {
    const hold = await one<TestSender>('SELECT * FROM test_senders WHERE test_id = ? FOR UPDATE', testId);
    if (!hold) return null;
    const sent = await slotsFrom(hold.identity_id, { testId });
    const release: SenderRelease = {
      id: newId('sr'),
      test_id: testId,
      identity_id: hold.identity_id,
      domain: hold.domain,
      assigned_at: hold.assigned_at,
      released_at: at.toISOString(),
      cooldown_until: new Date(at.getTime() + (sent > 0 ? days * DAY_MS : 0)).toISOString(),
      sent,
      reason: reason.trim().slice(0, 500) || 'released',
    };
    await insertIfAbsent('sender_releases', release);
    await run('DELETE FROM test_senders WHERE test_id = ?', testId);
    log.info('sending identity released', { test: testId, identity: hold.identity_id, domain: hold.domain, sent, cooldownUntil: release.cooldown_until });
    return release;
  });
}

/** Why a domain cannot be given to a test right now, or null. Reads inside the caller's transaction. */
async function domainBlocked(domain: string, at: string, protectedDomains: string[]): Promise<string | null> {
  const hit = protectedDomainOf(domain, protectedDomains);
  if (hit) return `${domain} is protected (${hit} is in PIVOT_PROTECTED_DOMAINS)`;
  const holder = await holderOf(domain);
  if (holder) return `${domain} is held by the test ${holder.slug}`;
  const cooling = await one<{ until: string; reason: string }>(
    'SELECT cooldown_until AS until, reason FROM sender_releases WHERE domain = ? AND cooldown_until > ? ORDER BY cooldown_until DESC LIMIT 1',
    domain,
    at,
  );
  if (cooling) return `${domain} is cooling down until ${cooling.until.slice(0, 10)} after a test sent from it (${cooling.reason})`;
  const burned = await one<{ email: string; pause_reason: string }>('SELECT email, pause_reason FROM sending_identities WHERE domain = ? AND pause_reason IS NOT NULL LIMIT 1', domain);
  return burned ? `${domain} has a mailbox Company in a Box paused (${burned.email}: ${burned.pause_reason})` : null;
}

/** Why an identity cannot be assigned at all, apart from its domain, or null. */
function identityUnusable(i: SendingIdentity, protectedDomains: string[]): string | null {
  const hit = protectedDomainOf(i.domain, protectedDomains);
  if (hit) return `${i.email} is on the protected domain ${hit}`;
  if (i.status === 'retired') return `${i.email} is retired`;
  if (i.pause_reason) return `${i.email} was paused by Company in a Box: ${i.pause_reason}`;
  if (i.status !== 'ready') {
    return `${i.email} is ${i.status} (${i.provider_status ?? 'not synced yet'}); a mailbox is ready when Instantly says it is active and its warm-up score is at least ${READY_WARMUP_SCORE}`;
  }
  return null;
}

export type AssignResult =
  | { ok: true; identity: SendingIdentity; hold: TestSender; /** False when the test already held it. */ fresh: boolean }
  | { ok: false; reason: string };

/**
 * Give a test its own mailbox: the one it holds, or the best ready mailbox on a free domain (not held, not cooling
 * down, not protected, nothing paused on it), preferring a domain never sent from, then the one released longest
 * ago, then the higher warm-up score. `email` asks for one by name. One lock serialises every assignment and the
 * unique index refuses a second test on a domain.
 */
export async function assignSender(testId: string, opts: { email?: string; by?: 'pivot' | 'person'; now?: Date; protectedDomains?: string[] } = {}): Promise<AssignResult> {
  const at = (opts.now ?? new Date()).toISOString();
  const protectedDomains = opts.protectedDomains ?? config.protectedDomains;
  const wanted = opts.email ? normEmail(opts.email) : null;
  return tx(async (): Promise<AssignResult> => {
    await lock();
    const test = await getTest(testId);
    if (!test) return { ok: false, reason: `No test ${testId}` };
    if (test.status === 'concluded') return { ok: false, reason: `${test.slug} is concluded; a concluded test holds no mailbox` };

    const current = await heldBy(test.id);
    if (current) {
      if (wanted && wanted !== current.identity.email) {
        return { ok: false, reason: `${test.slug} already sends from ${current.identity.email}. Release it first: pivot senders release ${test.slug}` };
      }
      return { ok: true, identity: current.identity, hold: current.hold, fresh: false };
    }

    // A hold left by a test that has since concluded is released here, so it can never keep a domain.
    for (const stale of await all<{ test_id: string }>("SELECT s.test_id FROM test_senders s JOIN tests t ON t.id = s.test_id WHERE t.status = 'concluded'")) {
      await releaseSender(stale.test_id, 'the test was concluded', { now: new Date(at) });
    }
    const why = async (i: SendingIdentity) => identityUnusable(i, protectedDomains) ?? (await domainBlocked(i.domain, at, protectedDomains));

    let pick: SendingIdentity | null = null;
    if (wanted) {
      const i = await identityByEmail(wanted);
      if (!i || i.workspace_id !== test.workspace_id) return { ok: false, reason: `No mailbox ${wanted} is known in this workspace. Add it in Instantly, then run pivot senders sync` };
      const no = await why(i);
      if (no) return { ok: false, reason: no };
      pick = i;
    } else {
      const ready = await all<SendingIdentity>(
        `SELECT i.*,
                (SELECT COUNT(*)::int FROM sender_releases r WHERE r.domain = i.domain AND r.sent > 0) AS used,
                (SELECT MAX(r.released_at) FROM sender_releases r WHERE r.domain = i.domain) AS last_release
           FROM sending_identities i
          WHERE i.workspace_id = ? AND i.status = 'ready' AND i.pause_reason IS NULL
            AND NOT EXISTS (SELECT 1 FROM test_senders s WHERE s.domain = i.domain)
          ORDER BY used ASC, last_release ASC NULLS FIRST, COALESCE(i.warmup_score, 0) DESC, i.email ASC`,
        test.workspace_id,
      );
      const refusals: string[] = [];
      for (const i of ready) {
        const no = await why(i);
        if (!no) {
          pick = i;
          break;
        }
        if (refusals.length < 3) refusals.push(no);
      }
      if (!pick) {
        const known = await count("SELECT COUNT(*)::int AS n FROM sending_identities WHERE workspace_id = ? AND status <> 'retired'", test.workspace_id);
        const reason = !known
          ? 'Company in a Box knows no sending mailbox yet'
          : !ready.length
            ? `none of the ${known} known mailbox${known === 1 ? ' is' : 'es are'} both ready and on a free domain`
            : `no ready mailbox is on a free domain (${refusals.join('; ')})`;
        return { ok: false, reason };
      }
    }

    const hold: TestSender = { test_id: test.id, identity_id: pick.id, domain: pick.domain, assigned_by: opts.by ?? 'pivot', assigned_at: at };
    // The unique index on domain is the last word: if another test got here first, nothing is written.
    if (!(await insertIfAbsent('test_senders', hold))) {
      const other = await holderOf(pick.domain);
      return { ok: false, reason: `${pick.domain} was just taken${other ? ` by ${other.slug}` : ''}` };
    }
    log.info('sending identity assigned', { test: test.id, identity: pick.id, domain: pick.domain, by: hold.assigned_by });
    return { ok: true, identity: pick, hold, fresh: true };
  });
}

/** Take a mailbox out of use for good. A test holding it lets it go (and the domain cools down if it sent). */
export async function retireIdentity(email: string, reason: string, opts: { now?: Date } = {}): Promise<{ identity: SendingIdentity; released: SenderRelease | null } | null> {
  return tx(async () => {
    await lock();
    const i = await identityByEmail(email);
    if (!i) return null;
    const holder = await one<{ test_id: string }>('SELECT test_id FROM test_senders WHERE identity_id = ?', i.id);
    const released = holder ? await releaseSender(holder.test_id, `the mailbox was retired: ${reason}`, opts) : null;
    await update('sending_identities', i.id, { status: 'retired', notes: `retired ${(opts.now ?? new Date()).toISOString().slice(0, 10)}: ${reason}`.slice(0, 1000) });
    return { identity: (await identityById(i.id))!, released };
  });
}

/**
 * The governor tripped: the test's mailbox is paused in Company in a Box, and no test sends from it (or gets its domain) until
 * a person runs `pivot senders resume`. Returns the mailbox, or null if it had none.
 */
export async function pauseIdentityOfTest(testId: string, reason: string): Promise<SendingIdentity | null> {
  const held = await heldBy(testId);
  if (!held) return null;
  if (held.identity.pause_reason) return held.identity;
  await update('sending_identities', held.identity.id, { status: 'paused', pause_reason: reason.slice(0, 500) });
  log.warn('sending identity paused', { test: testId, identity: held.identity.id, domain: held.identity.domain });
  return (await identityById(held.identity.id))!;
}

/** A person has looked: lift Company in a Box's own pause. Not ready until the next sync says Instantly agrees. */
export async function resumeIdentity(email: string): Promise<SendingIdentity | null> {
  const i = await identityByEmail(email);
  if (!i) return null;
  if (i.status === 'retired') throw new Error(`${i.email} is retired and stays retired`);
  await update('sending_identities', i.id, { pause_reason: null, status: i.pause_reason ? 'warming' : i.status });
  return (await identityById(i.id))!;
}

export type SenderResolution =
  | {
      ok: true;
      sender: BatchSender;
      /** Null for the shared mailbox. */
      identity: SendingIdentity | null;
      /** The mailbox's own limit for a day, when it has one. */
      dailyLimit: number | null;
    }
  | { ok: false; reason: string };

const ownSender = (i: SendingIdentity): BatchSender => ({ email: i.email, domain: i.domain, identityId: i.id, shared: false });
const sharedEmail = (s: OutboundSettings): string | null => (s.sharedSender === 'allow' && s.instantlySendingAccount.trim() ? normEmail(s.instantlySendingAccount) : null);
const sharedSender = (email: string): BatchSender => ({ email, domain: domainOf(email), identityId: null, shared: true });
const ownProblem = (i: SendingIdentity, s: OutboundSettings) => senderAddressProblem(i.email, s) ?? identityUnusable(i, s.protectedDomains);

/** Where this test's email goes from: its own mailbox, or the shared one only when allowed. `assign`: get one now. */
export async function senderForTest(test: Pick<Test, 'id' | 'slug'>, over: Partial<OutboundSettings> = {}, opts: { assign?: boolean; now?: Date } = {}): Promise<SenderResolution> {
  const s = outboundSettings(over);
  let held = await heldBy(test.id);
  let why: string | null = null;
  if (!held && opts.assign) {
    const r = await assignSender(test.id, { by: 'pivot', now: opts.now, protectedDomains: s.protectedDomains });
    if (r.ok) held = { hold: r.hold, identity: r.identity };
    else why = r.reason;
  }
  if (held) {
    const i = held.identity;
    const problem = ownProblem(i, s);
    if (problem) return { ok: false, reason: `This test's mailbox cannot send: ${problem}.` };
    return { ok: true, sender: ownSender(i), identity: i, dailyLimit: i.daily_limit ?? DEFAULT_IDENTITY_DAILY_LIMIT };
  }
  const shared = sharedEmail(s);
  if (shared) {
    const problem = senderAddressProblem(shared, s);
    if (problem) return { ok: false, reason: `The shared mailbox cannot send: ${problem}.` };
    return { ok: true, sender: sharedSender(shared), identity: null, dailyLimit: null };
  }
  return {
    ok: false,
    reason:
      `This test has no sending mailbox of its own${why ? ` (${why})` : ''}, and the shared mailbox is not allowed (PIVOT_SHARED_SENDER is not "allow"), so nothing can go from it. ` +
      addMailboxSteps(test.slug),
  };
}

/** One line for a person: where a batch goes from. */
export function senderLine(sender: BatchSender | null | undefined): string {
  if (!sender) return 'no sending mailbox';
  return sender.shared ? `${sender.email} (the shared mailbox, INSTANTLY_SENDING_ACCOUNT)` : `${sender.email} (this test's own mailbox, domain ${sender.domain})`;
}

export interface IdentityView {
  id: string;
  email: string;
  domain: string;
  status: IdentityStatus;
  /** On a protected domain right now (read from PIVOT_PROTECTED_DOMAINS as it is set now). */
  protected: boolean;
  warmupScore: number | null;
  dailyLimit: number;
  providerStatus: string | null;
  pauseReason: string | null;
  lastSyncedAt: string | null;
  notes: string | null;
  sentToday: number;
  heldBy: { testId: string; slug: string; idea: string; status: string; assignedAt: string; assignedBy: string } | null;
  /** When another test may have this domain, if it is cooling down. */
  cooldownUntil: string | null;
  /** Why it cannot be given to a test now; null when it can. */
  unavailable: string | null;
}

type ListRow = SendingIdentity & {
  test_id: string | null;
  slug: string | null;
  idea: string | null;
  test_status: string | null;
  assigned_at: string | null;
  assigned_by: string | null;
  cooldown_until: string | null;
};

export async function listIdentities(workspaceId = 'ws_default', opts: { now?: Date; protectedDomains?: string[] } = {}): Promise<IdentityView[]> {
  const stamp = (opts.now ?? new Date()).toISOString();
  const protectedDomains = opts.protectedDomains ?? config.protectedDomains;
  const rows = await all<ListRow>(
    `SELECT i.*, s.test_id, t.slug, t.idea, t.status AS test_status, s.assigned_at, s.assigned_by,
            (SELECT MAX(r.cooldown_until) FROM sender_releases r WHERE r.domain = i.domain AND r.cooldown_until > ?) AS cooldown_until
       FROM sending_identities i
       LEFT JOIN test_senders s ON s.identity_id = i.id
       LEFT JOIN tests t ON t.id = s.test_id
      WHERE i.workspace_id = ?
      ORDER BY (i.status = 'retired'), i.domain, i.email`,
    stamp,
    workspaceId,
  );
  const sentBy = new Map<string, number>();
  for (const r of await all<{ request_json: string | null }>("SELECT request_json FROM effects WHERE kind = 'send.slot' AND status = 'done' AND created_at >= ?", stamp.slice(0, 10))) {
    const m = /"identityId":"([^"]+)"/.exec(r.request_json ?? '');
    if (m) sentBy.set(m[1], (sentBy.get(m[1]) ?? 0) + 1);
  }
  const out: IdentityView[] = [];
  for (const r of rows) {
    const domainHolder = r.test_id ? null : await holderOf(r.domain);
    const unavailable =
      identityUnusable(r, protectedDomains) ??
      (r.test_id
        ? `held by ${r.slug}`
        : domainHolder
          ? `its domain is held by ${domainHolder.slug}`
          : r.cooldown_until
            ? `its domain cools down until ${r.cooldown_until.slice(0, 10)}`
            : null);
    const heldBy = r.test_id
      ? { testId: r.test_id, slug: r.slug ?? '', idea: r.idea ?? '', status: r.test_status ?? '', assignedAt: r.assigned_at ?? '', assignedBy: r.assigned_by ?? 'pivot' }
      : null;
    out.push({
      id: r.id,
      email: r.email,
      domain: r.domain,
      status: r.status,
      protected: !!protectedDomainOf(r.domain, protectedDomains),
      warmupScore: r.warmup_score,
      dailyLimit: r.daily_limit ?? DEFAULT_IDENTITY_DAILY_LIMIT,
      providerStatus: r.provider_status,
      pauseReason: r.pause_reason,
      lastSyncedAt: r.last_synced_at,
      notes: r.notes,
      sentToday: sentBy.get(r.id) ?? 0,
      heldBy,
      cooldownUntil: r.cooldown_until,
      unavailable,
    });
  }
  return out;
}

/** What a test sends from, for the test page: the mailbox it holds, or why it has none. */
export async function sendsFrom(test: Pick<Test, 'id' | 'slug'>, over: Partial<OutboundSettings> = {}): Promise<{
  sender: BatchSender | null;
  status: IdentityStatus | null;
  warmupScore: number | null;
  dailyLimit: number | null;
  sentToday: number;
  assignedAt: string | null;
  problem: string | null;
  lastRelease: { email: string; domain: string; releasedAt: string; cooldownUntil: string; reason: string } | null;
}> {
  const s = outboundSettings(over);
  const held = await heldBy(test.id);
  const r = await lastReleaseOf(test.id);
  const lastRelease = r ? { email: r.email, domain: r.domain, releasedAt: r.released_at, cooldownUntil: r.cooldown_until, reason: r.reason } : null;
  if (held) {
    const i = held.identity;
    return {
      sender: ownSender(i),
      status: i.status,
      warmupScore: i.warmup_score,
      dailyLimit: i.daily_limit ?? DEFAULT_IDENTITY_DAILY_LIMIT,
      sentToday: await slotsFrom(i.id, { since: new Date().toISOString().slice(0, 10) }),
      assignedAt: held.hold.assigned_at,
      problem: ownProblem(i, s),
      lastRelease,
    };
  }
  const shared = sharedEmail(s);
  return {
    sender: shared ? sharedSender(shared) : null,
    status: null,
    warmupScore: null,
    dailyLimit: null,
    sentToday: 0,
    assignedAt: null,
    problem: shared ? senderAddressProblem(shared, s) : `No sending mailbox of its own, and the shared mailbox is not allowed. ${addMailboxSteps(test.slug)}`,
    lastRelease,
  };
}

/** The sending identity a test used, for a graduated company: the one it holds, or the last it let go. */
export async function identityRecordOf(
  testId: string,
): Promise<{ email: string; domain: string; status: IdentityStatus; heldNow: boolean; assignedAt: string; releasedAt: string | null; sent: number | null } | null> {
  const held = await heldBy(testId);
  if (held) {
    const { identity: i, hold } = held;
    return { email: i.email, domain: i.domain, status: i.status, heldNow: true, assignedAt: hold.assigned_at, releasedAt: null, sent: await slotsFrom(i.id, { testId }) };
  }
  const r = await lastReleaseOf(testId);
  return r ? { email: r.email, domain: r.domain, status: r.status, heldNow: false, assignedAt: r.assigned_at, releasedAt: r.released_at, sent: r.sent } : null;
}
