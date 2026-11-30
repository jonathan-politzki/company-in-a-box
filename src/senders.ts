// Sending identities: every test sends from its own mailbox, on a domain no
// other active test uses. A test whose outreach earns bounces or complaints
// can then only hurt its own domain, never another idea and never the owner's
// own email.
//
// The rules, in one place:
//   - Pivot never creates a mailbox. A person adds one in Instantly and warms
//     it; syncIdentities() reads what is there (one read-only call).
//   - A mailbox is ready only when Instantly says it is active and its warm-up
//     score is at least READY_WARMUP_SCORE. Otherwise it is warming or paused.
//   - A mailbox on a protected domain (PIVOT_PROTECTED_DOMAINS, and every
//     subdomain of one) is never ready, never assigned, and the send guard
//     refuses it whatever else says (guards.senderAddressProblem).
//   - A domain is held by at most one test at a time. The database holds it:
//     test_senders has a unique index on domain, and a row exists only while a
//     test holds it. Assignment also runs under one lock, so concurrent tests
//     queue and each sees what the one before it took.
//   - A test that concludes releases its mailbox. If it sent anything, the
//     domain is not handed to another test for DOMAIN_COOLDOWN_DAYS, so a
//     domain one idea burned does not carry the damage into the next. Every
//     release is recorded with its reason (sender_releases).
//   - A test with no mailbox of its own sends nothing, unless the owner set
//     PIVOT_SHARED_SENDER=allow, which lets it fall back to the one shared
//     mailbox in INSTANTLY_SENDING_ACCOUNT.
//
// Nothing here calls a provider inside a transaction: the sync reads
// Instantly first, then writes.

import { config } from './config';
import { all, count, getTest, insertIfAbsent, newId, one, run, tx, update } from './db';
import { domainOf, identityTag, normEmail, outboundSettings, protectedDomainOf, senderAddressProblem, type OutboundSettings } from './guards';
import { log } from './log';
import { instantly as defaultInstantly, type InstantlyAccount, type InstantlyClient } from './tools/instantly';
import type { BatchSender, IdentityStatus, SenderRelease, SendingIdentity, Test, TestSender } from './types';

/** A mailbox is ready for cold email only at or above this warm-up score (Instantly's, 0 to 100). */
export const READY_WARMUP_SCORE = 80;
/** After a test that sent from a domain lets it go, no other test gets that domain for this many days. */
export const DOMAIN_COOLDOWN_DAYS = 14;
/** The day's limit for a mailbox when the provider reports none. One warmed mailbox carries about this many cold emails. */
export const DEFAULT_IDENTITY_DAILY_LIMIT = 20;

const DAY_MS = 86_400_000;
const LOCK = 'pivot.senders';

/** The commands a person runs to give a test a mailbox, for the messages that tell them to. */
export function addMailboxSteps(testRef: string): string {
  return (
    `In Instantly, add a mailbox on a domain no other test uses (never your own company's domain), turn warm-up on and wait until its warm-up score is at least ${READY_WARMUP_SCORE}. ` +
    `Then run \`pivot senders sync\` and \`pivot senders assign ${testRef}\` (or use Sending mailboxes in System), and resume the test.`
  );
}

// ---------------------------------------------------------------------------
// What the provider says, as a status.

/** The status a provider's account earns, before Pivot's own holds (retired, paused by Pivot) are applied. */
export function statusFromProvider(a: Pick<InstantlyAccount, 'email' | 'status' | 'statusText' | 'warmupScore' | 'warmupStatus'>, protectedDomains: string[]): { status: IdentityStatus; providerStatus: string } {
  const score = a.warmupScore;
  const warm = `warm-up ${a.warmupStatus === 1 ? 'on' : a.warmupStatus === 0 ? 'off' : 'unknown'}, score ${score ?? 'none'}`;
  const providerStatus = `${a.statusText}; ${warm}`;
  const hit = protectedDomainOf(domainOf(a.email), protectedDomains);
  if (hit) return { status: 'paused', providerStatus: `${providerStatus}; on the protected domain ${hit}, never used` };
  if (a.status !== 1) return { status: 'paused', providerStatus };
  if (score === null || score < READY_WARMUP_SCORE) return { status: 'warming', providerStatus };
  return { status: 'ready', providerStatus };
}

export interface SyncResult {
  added: string[];
  updated: number;
  /** Mailboxes Pivot knew of that Instantly no longer lists. They are paused. */
  missing: string[];
  ready: number;
}

/**
 * Read every mailbox from Instantly and record it. A read: nothing in
 * Instantly changes. A mailbox Pivot retired, or paused itself, keeps that
 * status whatever Instantly says; everything else follows the provider.
 */
export async function syncIdentities(
  opts: { workspaceId?: string; instantly?: InstantlyClient; now?: Date; protectedDomains?: string[] } = {},
): Promise<SyncResult> {
  const client = opts.instantly ?? defaultInstantly;
  const ws = opts.workspaceId ?? 'ws_default';
  const protectedDomains = opts.protectedDomains ?? config.protectedDomains;
  const stamp = (opts.now ?? new Date()).toISOString();
  // Outside the transaction: a provider call never holds the database.
  const accounts = (await client.listAccounts()).filter((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email));

  const result = await tx(async () => {
    await one('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', LOCK);
    const added: string[] = [];
    let updated = 0;
    const seen = new Set<string>();
    for (const a of accounts) {
      const email = normEmail(a.email);
      if (seen.has(email)) continue;
      seen.add(email);
      const { status, providerStatus } = statusFromProvider(a, protectedDomains);
      const made = await insertIfAbsent('sending_identities', {
        id: newId('si'),
        workspace_id: ws,
        provider: 'instantly',
        email,
        domain: domainOf(email),
        status,
        daily_limit: a.dailyLimit,
        warmup_score: a.warmupScore,
        provider_status: providerStatus,
        pause_reason: null,
        last_synced_at: stamp,
        created_at: stamp,
        notes: null,
      });
      if (made) {
        added.push(email);
        continue;
      }
      const row = (await one<SendingIdentity>('SELECT * FROM sending_identities WHERE email = ?', email))!;
      const keep = row.status === 'retired' ? 'retired' : row.pause_reason ? 'paused' : status;
      await update('sending_identities', row.id, { status: keep, daily_limit: a.dailyLimit, warmup_score: a.warmupScore, provider_status: providerStatus, last_synced_at: stamp });
      updated++;
    }
    // Known here, gone from Instantly: it cannot send. Paused, not retired, in case it comes back.
    const known = await all<SendingIdentity>("SELECT * FROM sending_identities WHERE workspace_id = ? AND provider = 'instantly' AND status <> 'retired'", ws);
    const missing: string[] = [];
    for (const row of known) {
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

// ---------------------------------------------------------------------------
// Holding and letting go.

export const identityById = (id: string) => one<SendingIdentity>('SELECT * FROM sending_identities WHERE id = ?', id);
export const identityByEmail = (email: string) => one<SendingIdentity>('SELECT * FROM sending_identities WHERE email = ?', normEmail(email));

/** The identity a test holds now, with the hold. */
export async function heldBy(testId: string): Promise<{ hold: TestSender; identity: SendingIdentity } | null> {
  const hold = await one<TestSender>('SELECT * FROM test_senders WHERE test_id = ?', testId);
  if (!hold) return null;
  const identity = await identityById(hold.identity_id);
  return identity ? { hold, identity } : null;
}

/** Emails a test sent (or holds a place to send) from one identity: its send slots under the cap. */
const sentFrom = (testId: string, identityId: string) =>
  count("SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'send.slot' AND status = 'done' AND test_id = ? AND position(? in COALESCE(request_json, '')) > 0", testId, identityTag(identityId));

/**
 * The test lets its mailbox go. If it sent anything from it, the domain cools
 * down for `cooldownDays` before another test may have it. Records why. Safe
 * inside another transaction (it joins it) and safe to call twice.
 */
export async function releaseSender(testId: string, reason: string, opts: { now?: Date; cooldownDays?: number } = {}): Promise<SenderRelease | null> {
  const at = opts.now ?? new Date();
  const days = opts.cooldownDays ?? DOMAIN_COOLDOWN_DAYS;
  return tx(async () => {
    const hold = await one<TestSender>('SELECT * FROM test_senders WHERE test_id = ? FOR UPDATE', testId);
    if (!hold) return null;
    const sent = await sentFrom(testId, hold.identity_id);
    const release: SenderRelease = {
      id: newId('sr'),
      test_id: testId,
      identity_id: hold.identity_id,
      domain: hold.domain,
      assigned_at: hold.assigned_at,
      released_at: at.toISOString(),
      cooldown_until: sent > 0 ? new Date(at.getTime() + days * DAY_MS).toISOString() : at.toISOString(),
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
  const holder = await one<{ slug: string }>('SELECT t.slug FROM test_senders s JOIN tests t ON t.id = s.test_id WHERE s.domain = ?', domain);
  if (holder) return `${domain} is held by the test ${holder.slug}`;
  const cooling = await one<{ until: string; reason: string }>(
    'SELECT cooldown_until AS until, reason FROM sender_releases WHERE domain = ? AND cooldown_until > ? ORDER BY cooldown_until DESC LIMIT 1',
    domain,
    at,
  );
  if (cooling) return `${domain} is cooling down until ${cooling.until.slice(0, 10)} after a test sent from it (${cooling.reason})`;
  const burned = await one<{ email: string; pause_reason: string }>('SELECT email, pause_reason FROM sending_identities WHERE domain = ? AND pause_reason IS NOT NULL LIMIT 1', domain);
  if (burned) return `${domain} has a mailbox Pivot paused (${burned.email}: ${burned.pause_reason})`;
  return null;
}

/** Why an identity cannot be assigned at all, apart from its domain, or null. */
function identityUnusable(i: SendingIdentity, protectedDomains: string[]): string | null {
  const hit = protectedDomainOf(i.domain, protectedDomains);
  if (hit) return `${i.email} is on the protected domain ${hit}`;
  if (i.status === 'retired') return `${i.email} is retired`;
  if (i.pause_reason) return `${i.email} was paused by Pivot: ${i.pause_reason}`;
  if (i.status !== 'ready') return `${i.email} is ${i.status} (${i.provider_status ?? 'not synced yet'}); a mailbox is ready when Instantly says it is active and its warm-up score is at least ${READY_WARMUP_SCORE}`;
  return null;
}

export type AssignResult =
  | { ok: true; identity: SendingIdentity; hold: TestSender; /** False when the test already held it. */ fresh: boolean }
  | { ok: false; reason: string };

/**
 * Give a test its own mailbox. If it has one, that is the answer. Otherwise
 * the best ready mailbox whose domain is free: no other test holds it, it is
 * not cooling down, not protected, and Pivot has paused nothing on it.
 * A domain no test has ever sent from is preferred over one that has cooled
 * down, then the higher warm-up score. `email` asks for one mailbox by name.
 *
 * One lock serialises every assignment, and the database refuses a second
 * test on a held domain, so two tests asking at once never share one.
 */
export async function assignSender(
  testId: string,
  opts: { email?: string; by?: 'pivot' | 'person'; now?: Date; protectedDomains?: string[] } = {},
): Promise<AssignResult> {
  const at = (opts.now ?? new Date()).toISOString();
  const protectedDomains = opts.protectedDomains ?? config.protectedDomains;
  const wanted = opts.email ? normEmail(opts.email) : null;
  return tx(async (): Promise<AssignResult> => {
    await one('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', LOCK);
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

    let pick: SendingIdentity | null = null;
    if (wanted) {
      const i = await identityByEmail(wanted);
      if (!i || i.workspace_id !== test.workspace_id) return { ok: false, reason: `No mailbox ${wanted} is known in this workspace. Add it in Instantly, then run pivot senders sync` };
      const why = identityUnusable(i, protectedDomains) ?? (await domainBlocked(i.domain, at, protectedDomains));
      if (why) return { ok: false, reason: why };
      pick = i;
    } else {
      const ready = await all<SendingIdentity & { used: number; last_release: string | null }>(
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
        const why = identityUnusable(i, protectedDomains) ?? (await domainBlocked(i.domain, at, protectedDomains));
        if (!why) {
          pick = i;
          break;
        }
        if (refusals.length < 3) refusals.push(why);
      }
      if (!pick) {
        const known = await count("SELECT COUNT(*)::int AS n FROM sending_identities WHERE workspace_id = ? AND status <> 'retired'", test.workspace_id);
        return {
          ok: false,
          reason: !known
            ? 'Pivot knows no sending mailbox yet'
            : !ready.length
              ? `none of the ${known} known mailbox${known === 1 ? ' is' : 'es are'} both ready and on a free domain`
              : `no ready mailbox is on a free domain (${refusals.join('; ')})`,
        };
      }
    }

    const hold: TestSender = { test_id: test.id, identity_id: pick.id, domain: pick.domain, assigned_by: opts.by ?? 'pivot', assigned_at: at };
    // The unique index on domain is the last word: if somehow another test got here first, nothing is written.
    if (!(await insertIfAbsent('test_senders', hold))) {
      const other = await one<{ slug: string }>('SELECT t.slug FROM test_senders s JOIN tests t ON t.id = s.test_id WHERE s.domain = ?', pick.domain);
      return { ok: false, reason: `${pick.domain} was just taken${other ? ` by ${other.slug}` : ''}` };
    }
    log.info('sending identity assigned', { test: test.id, identity: pick.id, domain: pick.domain, by: hold.assigned_by });
    return { ok: true, identity: pick, hold, fresh: true };
  });
}

/** Take a mailbox out of use for good. A test holding it lets it go (and the domain cools down if it sent). */
export async function retireIdentity(email: string, reason: string, opts: { now?: Date } = {}): Promise<{ identity: SendingIdentity; released: SenderRelease | null } | null> {
  return tx(async () => {
    await one('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', LOCK);
    const i = await identityByEmail(email);
    if (!i) return null;
    const holder = await one<{ test_id: string }>('SELECT test_id FROM test_senders WHERE identity_id = ?', i.id);
    const released = holder ? await releaseSender(holder.test_id, `the mailbox was retired: ${reason}`, opts) : null;
    await update('sending_identities', i.id, { status: 'retired', notes: `retired ${(opts.now ?? new Date()).toISOString().slice(0, 10)}: ${reason}`.slice(0, 1000) });
    return { identity: (await identityById(i.id))!, released };
  });
}

/**
 * The governor tripped for a test: its mailbox is paused in Pivot, so no test
 * sends from it again until a person looks (`pivot senders resume`). The
 * domain is not handed out either. Returns the mailbox, or null if it had none.
 */
export async function pauseIdentityOfTest(testId: string, reason: string): Promise<SendingIdentity | null> {
  const held = await heldBy(testId);
  if (!held) return null;
  if (held.identity.pause_reason) return held.identity;
  await update('sending_identities', held.identity.id, { status: 'paused', pause_reason: reason.slice(0, 500) });
  log.warn('sending identity paused', { test: testId, identity: held.identity.id, domain: held.identity.domain });
  return (await identityById(held.identity.id))!;
}

/** A person has looked: lift Pivot's own pause. The next sync sets the status from Instantly again. */
export async function resumeIdentity(email: string): Promise<SendingIdentity | null> {
  const i = await identityByEmail(email);
  if (!i) return null;
  if (i.status === 'retired') throw new Error(`${i.email} is retired and stays retired`);
  // Until the next sync it is not ready: only Instantly can say it is active and warm again.
  await update('sending_identities', i.id, { pause_reason: null, status: i.pause_reason ? 'warming' : i.status });
  return (await identityById(i.id))!;
}

// ---------------------------------------------------------------------------
// The mailbox a test's email goes from.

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

/**
 * Where this test's email goes from: its own mailbox, or, only when the owner
 * allowed it, the shared one. `assign`: give it a mailbox now if it has none.
 */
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
    const problem = senderAddressProblem(i.email, s) ?? identityUnusable(i, s.protectedDomains);
    if (problem) return { ok: false, reason: `This test's mailbox cannot send: ${problem}.` };
    return {
      ok: true,
      sender: { email: i.email, domain: i.domain, identityId: i.id, shared: false },
      identity: i,
      dailyLimit: i.daily_limit ?? DEFAULT_IDENTITY_DAILY_LIMIT,
    };
  }
  if (s.sharedSender === 'allow' && s.instantlySendingAccount.trim()) {
    const email = normEmail(s.instantlySendingAccount);
    const problem = senderAddressProblem(email, s);
    if (problem) return { ok: false, reason: `The shared mailbox cannot send: ${problem}.` };
    return { ok: true, sender: { email, domain: domainOf(email), identityId: null, shared: true }, identity: null, dailyLimit: null };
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

// ---------------------------------------------------------------------------
// The list a person reads.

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

export async function listIdentities(workspaceId = 'ws_default', opts: { now?: Date; protectedDomains?: string[] } = {}): Promise<IdentityView[]> {
  const at = opts.now ?? new Date();
  const stamp = at.toISOString();
  const day = stamp.slice(0, 10);
  const protectedDomains = opts.protectedDomains ?? config.protectedDomains;
  const rows = await all<
    SendingIdentity & { test_id: string | null; slug: string | null; idea: string | null; test_status: string | null; assigned_at: string | null; assigned_by: string | null; cooldown_until: string | null }
  >(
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
  const sentRows = await all<{ request_json: string | null }>("SELECT request_json FROM effects WHERE kind = 'send.slot' AND status = 'done' AND created_at >= ?", day);
  const sentBy = new Map<string, number>();
  for (const r of sentRows) {
    const m = /"identityId":"([^"]+)"/.exec(r.request_json ?? '');
    if (m) sentBy.set(m[1], (sentBy.get(m[1]) ?? 0) + 1);
  }
  const out: IdentityView[] = [];
  for (const r of rows) {
    const domainHolder = r.test_id ? null : await one<{ slug: string }>('SELECT t.slug FROM test_senders s JOIN tests t ON t.id = s.test_id WHERE s.domain = ?', r.domain);
    const unavailable =
      identityUnusable(r, protectedDomains) ??
      (r.test_id ? `held by ${r.slug}` : domainHolder ? `its domain is held by ${domainHolder.slug}` : r.cooldown_until ? `its domain cools down until ${r.cooldown_until.slice(0, 10)}` : null);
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
      heldBy: r.test_id ? { testId: r.test_id, slug: r.slug ?? '', idea: r.idea ?? '', status: r.test_status ?? '', assignedAt: r.assigned_at ?? '', assignedBy: r.assigned_by ?? 'pivot' } : null,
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
  const lastRelease = await one<SenderRelease & { email: string }>(
    'SELECT r.*, i.email FROM sender_releases r JOIN sending_identities i ON i.id = r.identity_id WHERE r.test_id = ? ORDER BY r.released_at DESC, r.id DESC LIMIT 1',
    test.id,
  );
  const last = lastRelease ? { email: lastRelease.email, domain: lastRelease.domain, releasedAt: lastRelease.released_at, cooldownUntil: lastRelease.cooldown_until, reason: lastRelease.reason } : null;
  if (held) {
    const i = held.identity;
    const problem = senderAddressProblem(i.email, s) ?? identityUnusable(i, s.protectedDomains);
    const sentToday = await count(
      "SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'send.slot' AND status = 'done' AND created_at >= ? AND position(? in COALESCE(request_json, '')) > 0",
      new Date().toISOString().slice(0, 10),
      identityTag(i.id),
    );
    return {
      sender: { email: i.email, domain: i.domain, identityId: i.id, shared: false },
      status: i.status,
      warmupScore: i.warmup_score,
      dailyLimit: i.daily_limit ?? DEFAULT_IDENTITY_DAILY_LIMIT,
      sentToday,
      assignedAt: held.hold.assigned_at,
      problem,
      lastRelease: last,
    };
  }
  const shared = s.sharedSender === 'allow' && s.instantlySendingAccount.trim() ? normEmail(s.instantlySendingAccount) : null;
  return {
    sender: shared ? { email: shared, domain: domainOf(shared), identityId: null, shared: true } : null,
    status: null,
    warmupScore: null,
    dailyLimit: null,
    sentToday: 0,
    assignedAt: null,
    problem: shared ? senderAddressProblem(shared, s) : `No sending mailbox of its own, and the shared mailbox is not allowed. ${addMailboxSteps(test.slug)}`,
    lastRelease: last,
  };
}

/** The sending identity a test used, for a graduated company: the one it holds, or the last it let go. */
export async function identityRecordOf(testId: string): Promise<{ email: string; domain: string; status: IdentityStatus; heldNow: boolean; assignedAt: string; releasedAt: string | null; sent: number | null } | null> {
  const held = await heldBy(testId);
  if (held) return { email: held.identity.email, domain: held.identity.domain, status: held.identity.status, heldNow: true, assignedAt: held.hold.assigned_at, releasedAt: null, sent: await sentFrom(testId, held.identity.id) };
  const r = await one<SenderRelease & { email: string; status: IdentityStatus }>(
    'SELECT r.*, i.email, i.status FROM sender_releases r JOIN sending_identities i ON i.id = r.identity_id WHERE r.test_id = ? ORDER BY r.released_at DESC, r.id DESC LIMIT 1',
    testId,
  );
  return r ? { email: r.email, domain: r.domain, status: r.status, heldNow: false, assignedAt: r.assigned_at, releasedAt: r.released_at, sent: r.sent } : null;
}
