// The guard rails for outreach. Each function returns a list of problems in
// plain words; an empty list means the thing may go. Nothing here calls the
// network. The outreach stage runs them when it drafts, and the send stage runs
// every one of them again on every message just before it sends.
//
// The daily cap is enforced by reserveSendSlots(): a send slot is a row in the
// effects ledger, taken under a database lock, so many workers sending for
// many tests can never pass the cap between them.
//
// Ported from the owner's engine (platform/marketing/outbound/guards.mjs and
// platform/core/engine/sending.mjs).

import { config, type SendMode, type SharedSender } from './config';
import { all, count, insertIfAbsent, isSuppressed, newId, one, run, tx } from './db';

/** The config values outreach depends on. Stages and tests pass overrides; the default is config. */
export interface OutboundSettings {
  sendMode: SendMode;
  /** The shared mailbox: only for a test with no identity of its own, and only when sharedSender is 'allow'. */
  instantlySendingAccount: string;
  sharedSender: SharedSender;
  /** Domains that never send (the owner's own), with every subdomain. */
  protectedDomains: string[];
  postalAddress: string;
  senderName: string;
  senderCompany: string;
  publicBaseUrl: string;
  dailySendCap: number;
  batchSize: number;
  signalWindowHours: number;
}

export function outboundSettings(over: Partial<OutboundSettings> = {}): OutboundSettings {
  return {
    sendMode: config.sendMode,
    instantlySendingAccount: config.instantlySendingAccount,
    sharedSender: config.sharedSender,
    protectedDomains: config.protectedDomains,
    postalAddress: config.postalAddress,
    senderName: config.senderName,
    senderCompany: config.senderCompany,
    publicBaseUrl: config.publicBaseUrl,
    dailySendCap: config.dailySendCap,
    batchSize: config.batchSize,
    signalWindowHours: config.signalWindowHours,
    ...over,
  };
}

/** The opt-out sentence every email must carry, word for word. */
export const OPT_OUT = 'If you would rather not hear from me, reply "no" and I will not write again.';

/** The most words an email may have, not counting the opt-out line and the postal address under it. */
export const MAX_WORDS = 120;

/** A person is not written to again, in any test, for this many days. */
export const RECONTACT_DAYS = 90;

/** Free and personal mailbox domains. Outreach goes to a work address only. */
export const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'hotmail.com', 'hotmail.co.uk',
  'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com',
  'pm.me', 'gmx.com', 'gmx.net', 'mail.com', 'yandex.com', 'yandex.ru', 'zoho.com', 'fastmail.com', 'hey.com',
  'qq.com', '163.com', '126.com', 'comcast.net', 'verizon.net', 'att.net', 'sbcglobal.net', 'web.de', 'tutanota.com',
]);

export const normEmail = (e: unknown): string => String(e ?? '').trim().toLowerCase();
export const domainOf = (e: unknown): string => normEmail(e).split('@')[1] ?? '';
export const isEmail = (e: unknown): boolean => /^[^\s@]+@[^\s@]+\.[a-z0-9-]{2,}$/i.test(String(e ?? '').trim());
export const isFreeMail = (e: unknown): boolean => {
  const d = domainOf(e);
  return FREE_MAIL.has(d) || /^(yahoo|hotmail|outlook|live)\.[a-z.]+$/.test(d);
};

const US_NAMES = new Set(['united states', 'united states of america', 'usa', 'us', 'u.s.', 'u.s', 'u.s.a.', 'u.s.a']);
export const isUnitedStates = (country: unknown): boolean => US_NAMES.has(String(country ?? '').trim().toLowerCase());

export const wordCount = (s: unknown): number =>
  String(s ?? '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** A postal address that is missing, still a placeholder, or too thin to be one. Returns a problem or null. */
export function postalAddressProblem(addr: unknown): string | null {
  const a = String(addr ?? '').trim();
  if (!a) {
    return 'no postal address: set OUTBOUND_POSTAL_ADDRESS (a real street or post office box address; United States law, CAN-SPAM, requires one in every commercial email)';
  }
  if (/\{\{|\}\}|placeholder|\btbd\b|\btodo\b|to be (filled|added|decided)|address here|your address|street address|123 main|example/i.test(a)) {
    return `the postal address "${a}" is still a placeholder`;
  }
  if (a.length < 12 || !/\d/.test(a)) return `the postal address "${a}" does not look like an address (it needs a number and a street or box)`;
  return null;
}

// A bare domain is read as a link when it ends in one of these. Anything with http(s):// or www. is a link whatever it ends in.
const TLDS =
  'com|net|org|io|ai|co|app|dev|xyz|info|biz|me|ly|gl|to|us|uk|de|fr|ca|eu|nl|es|it|so|sh|tv|cc|page|site|link|online|tech|ru|cn|in|au|br|jp|ch|se|no|pl|be|at|ws|im|is|gg|fm|pro|top|club|shop|store|live|click|cloud|fun|space|website|art|life|world|news|email|one';
const LINK = new RegExp(
  `https?://[^\\s<>"')\\]]+|\\bwww\\.[^\\s<>"')\\]]+|(?<![@\\w.-])(?:[a-z0-9-]+\\.)+(?:${TLDS})\\b(?:/[^\\s<>"')\\]]*)?`,
  'gi',
);
const HTML = /<\/?[a-z][a-z0-9]*\b[^<>]*>|&(?:nbsp|amp|lt|gt|quot|#\d+);/i;
// The shapes an unfilled merge tag or placeholder takes.
const MERGE = [
  /\{\{[^}]*\}\}|\{\{|\}\}/,
  /\{\s*[a-z_]+\s*\}|%[A-Z_]{3,}%/i,
  /\[[A-Z][A-Za-z ]{1,24}\]/,
  /\[(?:first ?name|last ?name|name|company|link|url|title|role)\]/i,
  /\b(?:LINK|XXX+|TODO|TBD|INSERT|PLACEHOLDER)\b/,
];

/** Every link-like thing in a text. */
export const linksIn = (text: string): string[] => [...text.matchAll(LINK)].map((m) => m[0].replace(/[.,;:!?]+$/, ''));

const isLocalUrl = (url: string): boolean => {
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '0.0.0.0' || h === '[::1]' || /^(127|10|192\.168)\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  } catch {
    return true;
  }
};

export interface MessageToCheck {
  subject: string | null;
  body: string;
}

/**
 * Problems with one rendered email. `live` adds the checks that only matter
 * when the email really goes to a stranger (a link they could not open).
 * `draft` is for the outreach stage only: see the postal address check below.
 */
export function messageProblems(
  msg: MessageToCheck,
  over: Partial<OutboundSettings> = {},
  opts: { live?: boolean; draft?: boolean } = {},
): string[] {
  const s = outboundSettings(over);
  const out: string[] = [];
  const subject = String(msg.subject ?? '');
  const body = String(msg.body ?? '');
  const text = `${subject}\n${body}`;
  const address = s.postalAddress.trim();

  if (!subject.trim()) out.push('no subject');
  if (!body.trim()) out.push('no body');
  if (!body.includes(OPT_OUT)) out.push(`the opt-out line is missing ("${OPT_OUT}")`);

  // While drafting with no address configured, the draft is still written so it can be read;
  // sendingReady() and the send-time check (never a draft check) keep it from going anywhere.
  const pa = postalAddressProblem(address);
  if (pa) {
    if (!opts.draft) out.push(pa);
  } else if (!body.includes(address)) out.push('the postal address is not in the body');

  if (HTML.test(text)) out.push('HTML in the text: an email to a person goes as plain text');
  for (const re of MERGE) {
    const m = text.match(re);
    if (m) {
      out.push(`a merge tag or placeholder is left unfilled: "${m[0]}"`);
      break;
    }
  }

  // The opt-out line and the address under it are fixed text; the limit is on what the person reads above them.
  const words = wordCount(body.split(OPT_OUT)[0]);
  if (words > MAX_WORDS) out.push(`${words} words, over the limit of ${MAX_WORDS}`);

  // The only link allowed is a Pivot link. The address is taken out first so a street name is not read as a domain.
  const base = s.publicBaseUrl.replace(/\/$/, '');
  const scan = address ? text.split(address).join(' ') : text;
  for (const link of new Set(linksIn(scan))) {
    if (!base || !(link === base || link.startsWith(`${base}/`))) {
      out.push(`a link that is not a Pivot link: ${link}`);
    } else if (opts.live && isLocalUrl(link)) {
      out.push(`the link ${link} only opens on this machine: set PUBLIC_BASE_URL to the public address before sending`);
    }
  }
  return out;
}

export interface ProspectToCheck {
  email: string | null;
  country: string | null;
}

/** Was this address sent an email, in any test, in the last 90 days? */
export async function recentlyContacted(email: string, now: Date = new Date()): Promise<boolean> {
  const cutoff = new Date(now.getTime() - RECONTACT_DAYS * 86_400_000).toISOString();
  return !!(await one(
    `SELECT 1 AS x FROM prospects p JOIN messages m ON m.prospect_id = p.id
     WHERE lower(p.email) = ? AND m.direction = 'out' AND m.status = 'sent' AND m.sent_at >= ? LIMIT 1`,
    normEmail(email),
    cutoff,
  ));
}

/** Problems with writing to this person at all. The suppression list is the workspace's. */
export async function prospectProblems(p: ProspectToCheck, opts: { now?: Date; workspaceId?: string } = {}): Promise<string[]> {
  const out: string[] = [];
  const email = normEmail(p.email);
  if (!email) out.push('no email address');
  else if (!isEmail(email)) out.push('not an email address');
  else {
    if (isFreeMail(email)) out.push(`a free or personal mailbox (${domainOf(email)}), not a work address`);
    if (await isSuppressed(email, opts.workspaceId)) out.push(SUPPRESSED_PROBLEM);
    if (await recentlyContacted(email, opts.now)) out.push(`already written to in the last ${RECONTACT_DAYS} days`);
  }
  const country = String(p.country ?? '').trim();
  if (!country) out.push('country unknown: only people in the United States are written to for now');
  else if (!isUnitedStates(country)) out.push(`in ${country}: only people in the United States are written to for now`);
  return out;
}

export const SUPPRESSED_PROBLEM = 'on the suppression list (opted out, bounced, or blocked by hand)';

// ---------------------------------------------------------------------------
// The daily cap

const SLOT_KIND = 'send.slot';
const slotKey = (messageId: string) => `${SLOT_KIND}:${messageId}`;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * How many of today's (UTC) send slots are taken, across every test: slots
 * reserved today, whether or not their email has gone yet, plus any email
 * marked sent today that never had a slot.
 */
export async function sendSlotsUsedToday(now: Date = new Date()): Promise<number> {
  const day = dayOf(now);
  const reserved = await count("SELECT COUNT(*)::int AS n FROM effects WHERE kind = ? AND status = 'done' AND created_at >= ?", SLOT_KIND, day);
  const unslotted = await count(
    `SELECT COUNT(*)::int AS n FROM messages m WHERE m.direction = 'out' AND m.status = 'sent' AND m.sent_at >= ?
       AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.idempotency_key = ? || m.id)`,
    day,
    `${SLOT_KIND}:`,
  );
  return reserved + unslotted;
}

/** How a slot's request_json names its identity. */
export const identityTag = (identityId: string): string => `"identityId":${JSON.stringify(identityId)}`;

/** Today's (UTC) send slots taken by one sending identity, across every test. */
export async function identitySlotsUsedToday(identityId: string, now: Date = new Date()): Promise<number> {
  return count(
    // A slot's request is written by reserveSendSlots as compact JSON, so the identity is matched as text:
    // no cast that a row written by anything else could make fail.
    "SELECT COUNT(*)::int AS n FROM effects WHERE kind = ? AND status = 'done' AND created_at >= ? AND position(? in COALESCE(request_json, '')) > 0",
    SLOT_KIND,
    dayOf(now),
    identityTag(identityId),
  );
}

export interface SlotReservation {
  /** Messages that hold a slot for today: they may go. */
  granted: string[];
  /** Messages the cap has no room for today. They stay held and nothing about them changed. */
  refused: string[];
  usedToday: number;
  cap: number;
  /** The sending identity's own count and limit, when one was given. */
  identity?: { id: string; usedToday: number; limit: number };
}

/**
 * Reserve a place under the daily cap for each message, atomically.
 *
 * One transaction takes a lock every sender shares, counts today's slots and
 * writes the new ones, so two workers can never both take the last place. A
 * slot is keyed by its message: asking again for a message that already holds
 * a slot for today takes nothing, so a stage that is retried never counts
 * against the cap twice. A slot left from an earlier day by a send that never
 * finished is moved to today, if today has room.
 */
export async function reserveSendSlots(
  messageIds: string[],
  opts: {
    cap?: number;
    testId?: string | null;
    runId?: string | null;
    now?: Date;
    /** The mailbox these go from. Its own daily limit is held under the same lock as the global cap. */
    identity?: { id: string; dailyLimit: number } | null;
  } = {},
): Promise<SlotReservation> {
  const cap = opts.cap ?? config.dailySendCap;
  const at = opts.now ?? new Date();
  const ids = [...new Set(messageIds)];
  const identity = opts.identity ?? null;
  return tx(async () => {
    // Held to the end of this transaction. Every reservation, for every test and every mailbox, queues here.
    await one("SELECT pg_advisory_xact_lock(hashtext('pivot.send-cap')) AS locked");
    const day = dayOf(at);
    const stamp = at.toISOString();
    const existing = ids.length
      ? await all<{ idempotency_key: string; status: string; created_at: string; request_json: string | null }>(
          `SELECT idempotency_key, status, created_at, request_json FROM effects WHERE idempotency_key IN (${ids.map(() => '?').join(', ')})`,
          ...ids.map(slotKey),
        )
      : [];
    const byKey = new Map(existing.map((r) => [r.idempotency_key, r]));
    let used = await sendSlotsUsedToday(at);
    let usedByIdentity = identity ? await identitySlotsUsedToday(identity.id, at) : 0;
    const request = (id: string) => JSON.stringify(identity ? { messageId: id, identityId: identity.id } : { messageId: id });
    const granted: string[] = [];
    const refused: string[] = [];
    for (const id of ids) {
      const row = byKey.get(slotKey(id));
      if (row && row.status === 'done' && row.created_at >= day) {
        granted.push(id); // already counted today
        continue;
      }
      if (used >= cap || (identity && usedByIdentity >= identity.dailyLimit)) {
        refused.push(id);
        continue;
      }
      if (row) {
        await run(
          "UPDATE effects SET status = 'done', error = NULL, created_at = ?, finished_at = ?, run_id = ?, request_json = ? WHERE idempotency_key = ?",
          stamp,
          stamp,
          opts.runId ?? null,
          request(id),
          slotKey(id),
        );
      } else {
        await insertIfAbsent('effects', {
          id: newId('e'),
          idempotency_key: slotKey(id),
          kind: SLOT_KIND,
          provider: 'pivot',
          test_id: opts.testId ?? null,
          run_id: opts.runId ?? null,
          status: 'done',
          request_json: request(id),
          cost_usd: 0,
          created_at: stamp,
          finished_at: stamp,
        });
      }
      used++;
      usedByIdentity++;
      granted.push(id);
    }
    return { granted, refused, usedToday: used, cap, ...(identity ? { identity: { id: identity.id, usedToday: usedByIdentity, limit: identity.dailyLimit } } : {}) };
  });
}

/**
 * Give a slot back: the message will not be sent after all (a guard refused
 * it, or the sending service would not take the address). A slot whose
 * message was sent is never given back.
 */
export async function releaseSendSlot(messageId: string, why: string): Promise<void> {
  await run(
    `UPDATE effects SET status = 'failed', error = ? WHERE idempotency_key = ? AND status = 'done'
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = ? AND m.status = 'sent')`,
    `released: ${why}`.slice(0, 500),
    slotKey(messageId),
    messageId,
  );
}

/**
 * The daily cap, as a plain check. `planned` is how many emails this run has
 * already decided to send; the next one is refused when it would pass the cap.
 * This only reads: a send must hold a slot from reserveSendSlots().
 */
export async function capProblems(planned = 0, over: Partial<OutboundSettings> = {}, usedTodayFn: () => Promise<number> | number = sendSlotsUsedToday): Promise<string[]> {
  const s = outboundSettings(over);
  const sent = await usedTodayFn();
  if (sent + planned + 1 > s.dailySendCap) {
    return [`the daily cap of ${s.dailySendCap} emails is reached (${sent} sent or reserved today${planned ? `, ${planned} more in this batch` : ''})`];
  }
  return [];
}

/** Every guard on one message to one person. Empty means it may go. */
export async function sendProblems(
  msg: MessageToCheck,
  prospect: ProspectToCheck,
  over: Partial<OutboundSettings> = {},
  opts: { now?: Date; live?: boolean; planned?: number; usedTodayFn?: () => Promise<number> | number; workspaceId?: string } = {},
): Promise<string[]> {
  return [
    ...messageProblems(msg, over, { live: opts.live }),
    ...(await prospectProblems(prospect, { now: opts.now, workspaceId: opts.workspaceId })),
    ...(await capProblems(opts.planned ?? 0, over, opts.usedTodayFn)),
  ];
}

/** Why live sending cannot happen at all. Empty means it can. */
export function sendingReady(over: Partial<OutboundSettings> = {}): string[] {
  const s = outboundSettings(over);
  const out: string[] = [];
  if (s.sendMode !== 'instantly') out.push('PIVOT_SEND_MODE is not "instantly" (it is dry_run, which sends nothing)');
  // Each test sends from its own mailbox (src/senders.ts); the shared one matters only when it is allowed.
  if (s.sharedSender === 'allow') {
    if (!s.instantlySendingAccount.trim()) out.push('PIVOT_SHARED_SENDER is "allow" but INSTANTLY_SENDING_ACCOUNT is not set (the shared mailbox in Instantly)');
    else {
      const p = senderAddressProblem(s.instantlySendingAccount, s);
      if (p) out.push(`INSTANTLY_SENDING_ACCOUNT: ${p}`);
    }
  }
  const pa = postalAddressProblem(s.postalAddress);
  if (pa) out.push(s.postalAddress.trim() ? `OUTBOUND_POSTAL_ADDRESS: ${pa}` : 'OUTBOUND_POSTAL_ADDRESS is not set (a real postal address; the law requires one in every email)');
  if (!s.senderName.trim()) out.push('SENDER_NAME is not set (the person the emails are from)');
  return out;
}

// ---------------------------------------------------------------------------
// Who it goes from.

/** The protected domain this domain is, or is under, or null. "mail.acme.com" is under "acme.com". */
export function protectedDomainOf(domain: string, protectedDomains: string[]): string | null {
  const d = String(domain ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!d) return null;
  for (const p of protectedDomains) if (p && (d === p || d.endsWith(`.${p}`))) return p;
  return null;
}

/**
 * Why this mailbox may not send cold email, or null. A mailbox on a protected
 * domain is refused here whatever else says it may go: no setting, flag or
 * assignment overrides it. Read on every send, so a domain added to
 * PIVOT_PROTECTED_DOMAINS takes effect at once.
 */
export function senderAddressProblem(email: string, over: Partial<OutboundSettings> = {}): string | null {
  const s = outboundSettings(over);
  const e = normEmail(email);
  if (!isEmail(e)) return `"${String(email ?? '').slice(0, 80)}" is not a mailbox address`;
  const hit = protectedDomainOf(domainOf(e), s.protectedDomains);
  if (hit) return `${e} is on ${hit}, a protected domain (PIVOT_PROTECTED_DOMAINS). Cold email never goes from it`;
  return null;
}

// ---------------------------------------------------------------------------
// The governor: when what came back says the outreach is doing harm.

/** The governor: more than this share of sent emails bouncing, once enough are sent, pauses the test. */
export const BOUNCE_LIMIT = 0.05;
export const BOUNCE_MIN_SENT = 20;
/** The governor: this many unsubscribes or requests to stop pauses the test. */
export const STOP_LIMIT = 2;

/** How a run that the governor stopped starts its summary. The next run reads it to know what a person has already seen. */
export const GOVERNOR_SUMMARY = 'Paused by the safety governor';

/** The governor's rule, in one place: the reasons these numbers stop outreach. Empty means carry on. */
export function governorTrips(n: { sent: number; bounces: number; stops: number }): string[] {
  const trips: string[] = [];
  if (n.sent >= BOUNCE_MIN_SENT && n.bounces / n.sent > BOUNCE_LIMIT) {
    trips.push(`${n.bounces} of ${n.sent} emails bounced (${((n.bounces / n.sent) * 100).toFixed(1)}%, over the ${BOUNCE_LIMIT * 100}% limit)`);
  }
  if (n.stops >= STOP_LIMIT) trips.push(`${n.stops} people unsubscribed or asked us to stop (the limit is ${STOP_LIMIT})`);
  return trips;
}
