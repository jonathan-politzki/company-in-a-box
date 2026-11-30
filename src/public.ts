// The public edge: landing pages, the sign-up form, tracked links and the
// provider webhook. Everything here is reachable by strangers, and it is the
// only part of Pivot that is.
//
// Nothing from a request is trusted. Ids are looked up, never echoed.
// Redirects go only to our own pages. Bodies are capped before they are
// parsed. Text is stored as data and escaped by the template wherever it is
// shown. Every response, errors included, carries the security headers.
//
// Hosts. A request whose Host is an active row in `domains` is on a test's own
// domain: GET / is that test's page, POST /signup its form, GET /r/:messageId
// its tracked links, and everything else is 404. On any other host the routes
// are /p/:slug, /p/:slug/signup, /r/:messageId and /webhooks/instantly.
//
// Proxies. Forwarded headers are believed only when PIVOT_TRUST_PROXY=1. That
// one switch decides the host (X-Forwarded-Host), the client address used for
// rate limits and visitor keys (X-Forwarded-For), and whether the connection
// counts as HTTPS (X-Forwarded-Proto) for the cookie's Secure attribute.
//
// Counting. The numbers a test is judged on cannot be inflated by reloading:
// one page_view per visitor per page per day, one link_click per message per
// day, one signup per email per page. A visitor is a hash of address and user
// agent under a salt that changes daily; no address is ever stored.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { config } from './config';
import { insert, insertIfAbsent, newId, now, one, run, tx } from './db';
import { pageUrl } from './links';
import { log } from './log';
import { ANSWER_MAX, EMAIL_MAX, HONEYPOT_FIELD, forOwnDomain, renderNotice } from './page-template';
import { rateLimiter, type RateLimiter, type RateRule } from './ratelimit';
import { ingestInbound, type InboundEvent } from './replies';
import type { EventKind, Message, Page, Variant } from './types';

const ATTRIBUTION_COOKIE = 'pivot_m';
const ATTRIBUTION_SECONDS = 30 * 60;
const SIGNUP_MAX_BYTES = 8 * 1024;
const WEBHOOK_MAX_BYTES = 512 * 1024;
const WEBHOOK_MAX_EVENTS = 100;
const REPLY_BODY_MAX = 20_000;
const UA_MAX = 400;
const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const SLUG_SHAPE = /^[a-z0-9][a-z0-9-]{0,120}$/;
const HOST_SHAPE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** Sign-up posts per address. */
const SIGNUP_RULE: RateRule = { limit: 10, windowMs: 10 * 60_000 };
/** New visitors counted per address. Past it pages are still served; the views are not counted. */
const VIEW_RULE: RateRule = { limit: 30, windowMs: 60 * 60_000 };
/** Webhook deliveries per address. */
const WEBHOOK_RULE: RateRule = { limit: 600, windowMs: 60_000 };
/** Webhook requests with a wrong or missing secret, per address. */
const WEBHOOK_AUTH_RULE: RateRule = { limit: 10, windowMs: 10 * 60_000 };

export interface PublicDeps {
  /** Stores a reply, bounce or unsubscribe once, however often it is delivered. */
  ingestInbound: (event: InboundEvent) => Promise<{ stored: boolean; testId: string | null }>;
  limiter: RateLimiter;
  /** Believe X-Forwarded-Host, -For and -Proto. Default: PIVOT_TRUST_PROXY=1. */
  trustProxy: () => boolean;
  /** The shared secret for /webhooks/instantly. Empty: the route does not exist. Default: PIVOT_WEBHOOK_SECRET. */
  webhookSecret: () => string;
  now: () => number;
  /** How long a hostname lookup is remembered. */
  domainCacheMs: number;
}

const defaultDeps: PublicDeps = {
  ingestInbound: (event) => ingestInbound(event),
  limiter: rateLimiter,
  trustProxy: () => process.env.PIVOT_TRUST_PROXY === '1',
  webhookSecret: () => process.env.PIVOT_WEBHOOK_SECRET?.trim() ?? '',
  now: Date.now,
  domainCacheMs: 30_000,
};

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** Error text for a log line, with anything that looks like an email address removed. */
const safeError = (e: unknown): string =>
  (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '[email]').slice(0, 300);

// ---------- headers ----------

const hashes = (html: string, tag: 'style' | 'script'): string =>
  [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`)
    .join(' ') || "'none'";

/**
 * A policy for one self-contained document: only the inline style and script
 * blocks that are in this exact HTML may run, nothing loads from anywhere,
 * and the form may only post back to us.
 */
export function contentSecurityPolicy(html: string): string {
  return [
    "default-src 'none'",
    `style-src ${hashes(html, 'style')}`,
    `script-src ${hashes(html, 'script')}`,
    'img-src data:',
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** What every response that is not one of our HTML documents is allowed to do: nothing. */
const LOCKED_POLICY = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// ---------- who is asking ----------

const BOT_UA =
  /bot|crawl|spider|slurp|preview|scan|fetch|monitor|check|facebookexternalhit|whatsapp|embedly|vkshare|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|pingdom|uptime|proofpoint|mimecast|barracuda|safelinks|urldefense|curl|wget|httpie|python|java\/|go-http|okhttp|axios|node|undici|ruby|perl|libwww|postman|insomnia/i;

/** Obvious automated requests: crawlers, link previewers, mail scanners, prefetches. */
export function isBot(req: { method: string; header(name: string): string | undefined }): boolean {
  if (req.method === 'HEAD') return true;
  const ua = (req.header('user-agent') ?? '').slice(0, UA_MAX);
  if (ua.length < 12 || BOT_UA.test(ua)) return true;
  const purpose = `${req.header('purpose') ?? ''} ${req.header('sec-purpose') ?? ''} ${req.header('x-purpose') ?? ''} ${req.header('x-moz') ?? ''}`.slice(0, 400);
  return /prefetch|prerender|preview/i.test(purpose);
}

/**
 * A network address in one canonical form, or null when it is not one. IPv4 as
 * it is; IPv6 as its /64, because one subscriber holds the whole /64 and could
 * otherwise use a fresh address for every request.
 */
export function addressKey(raw: unknown): string | null {
  let a = String(raw ?? '').trim().toLowerCase();
  if (!a || a.length > 64) return null;
  if (a.startsWith('[')) a = a.slice(1).split(']')[0];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(a)) a = a.split(':')[0];
  a = a.replace(/%.*$/, '');
  if (a.startsWith('::ffff:') && isIP(a.slice(7)) === 4) a = a.slice(7);
  const version = isIP(a);
  if (version === 4) return a;
  if (version !== 6) return null;
  const [head, tail] = a.split('::');
  const first = head ? head.split(':') : [];
  const last = tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last] : first;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** A hostname from a Host header: lower case, no port, no trailing dot. Null when it is not a hostname. */
export function cleanHost(raw: unknown): string | null {
  let h = String(raw ?? '').trim().toLowerCase();
  if (!h || h.length > 300 || h.startsWith('[')) return null;
  h = h.replace(/:\d{1,5}$/, '').replace(/\.$/, '');
  return h.length <= 253 && HOST_SHAPE.test(h) && !h.includes('..') ? h : null;
}

/** The last value of a forwarded header: the one the nearest proxy wrote. Earlier ones are whatever the client sent. */
const lastHop = (value: string | undefined): string => (value ?? '').slice(-600).split(',').at(-1)!.trim();

// ---------- sign-up input ----------

const EMAIL_SHAPE = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/;

/** A normalised (trimmed, NFKC, lower-cased) email address, or null when it is not one. */
export function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > EMAIL_MAX * 4) return null;
  const email = raw.normalize('NFKC').trim().toLowerCase();
  if (email.length < 6 || email.length > EMAIL_MAX) return null;
  if (INVISIBLE.test(email) || !EMAIL_SHAPE.test(email) || email.includes('..')) return null;
  const at = email.lastIndexOf('@');
  if (at > 64 || email.length - at - 1 > 253) return null;
  if (email.startsWith('.') || email[at - 1] === '.') return null;
  return email;
}

/**
 * What makes two addresses the same person for counting: the "+tag" is
 * dropped, and for Gmail the dots, so one inbox cannot sign up many times.
 * Used only as a key; the address is stored as it was typed.
 */
export function emailIdentity(email: string): string {
  const at = email.lastIndexOf('@');
  let local = email.slice(0, at).split('+')[0];
  let domain = email.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local || email.slice(0, at)}@${domain}`;
}

/** A stranger's free text: control characters removed, whitespace collapsed, length capped. Stored as data. */
export function cleanAnswer(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .slice(0, ANSWER_MAX * 8)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ANSWER_MAX);
}

/** The body as text, or null when it is larger than `max` bytes. Stops reading at the cap. */
async function readBody(c: Context, max: number): Promise<string | null> {
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  const stream = c.req.raw.body;
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseFields(c: Context, raw: string): Record<string, unknown> {
  if ((c.req.header('content-type') ?? '').slice(0, 200).includes('application/json')) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

// ---------- the Instantly webhook ----------

const INSTANTLY_KINDS: Record<string, InboundEvent['kind']> = {
  reply_received: 'reply',
  email_reply_received: 'reply',
  auto_reply_received: 'reply', // stored like any reply; triage marks it as automatic
  reply: 'reply',
  email_bounced: 'bounce',
  lead_bounced: 'bounce',
  bounced: 'bounce',
  bounce: 'bounce',
  lead_unsubscribed: 'unsubscribe',
  email_unsubscribed: 'unsubscribe',
  unsubscribed: 'unsubscribe',
  unsubscribe: 'unsubscribe',
};

/** A string field: no NUL or other control characters (Postgres refuses NUL), trimmed, capped. Newlines kept when asked. */
function field(v: unknown, max: number, multiline = false): string {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const s = String(v).slice(0, max * 4);
  return (multiline ? s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : s.replace(/[\u0000-\u001f\u007f]+/g, ' ')).trim().slice(0, max);
}

const textOfHtml = (html: string): string =>
  html
    .slice(0, 60_000)
    .replace(/<(br|\/p|\/div|\/li|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ');

export type ParsedWebhook = { event: InboundEvent } | { ignored: string; eventType: string };

/**
 * One Instantly webhook payload as an InboundEvent. Instantly sends a flat
 * object ("event_type", "lead_email", "campaign_id", "email_id",
 * "reply_subject", "reply_text", "timestamp", ...); its API's email objects
 * (body.text, from_address_email, timestamp_email) are accepted too, and a
 * "data" wrapper is looked into. Anything else is ignored with a reason.
 */
export function parseInstantlyEvent(payload: unknown): ParsedWebhook {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ignored: 'not an object', eventType: '' };
  const outer = payload as Record<string, unknown>;
  const inner = outer.data && typeof outer.data === 'object' && !Array.isArray(outer.data) ? (outer.data as Record<string, unknown>) : {};
  const p: Record<string, unknown> = { ...inner, ...outer };
  const pick = (...names: string[]) => names.map((n) => p[n]).find((v) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number');

  const eventType = field(pick('event_type', 'event', 'type'), 60).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const kind = Object.hasOwn(INSTANTLY_KINDS, eventType) ? INSTANTLY_KINDS[eventType] : undefined;
  if (!kind) return { ignored: 'event type not handled', eventType };

  const leadObject = p.lead && typeof p.lead === 'object' ? (p.lead as Record<string, unknown>).email : undefined;
  const fromEmail = [p.lead_email, p.lead, leadObject, p.email, p.from_address_email, p.from_email].map(cleanEmail).find(Boolean);
  if (!fromEmail) return { ignored: 'no valid lead email', eventType };

  const campaignId = field(pick('campaign_id', 'campaign'), 100) || undefined;
  const at = Date.parse(field(pick('timestamp', 'timestamp_email', 'timestamp_created', 'received_at'), 40));
  const receivedAt = Number.isFinite(at) && at > Date.UTC(2015, 0, 1) && at < Date.now() + 86_400_000 ? new Date(at).toISOString() : undefined;

  const bodyObject = p.body && typeof p.body === 'object' ? (p.body as Record<string, unknown>) : {};
  const html = [p.reply_html, bodyObject.html].find((v): v is string => typeof v === 'string' && v.trim() !== '');
  const body =
    field(pick('reply_text'), REPLY_BODY_MAX, true) ||
    field(bodyObject.text, REPLY_BODY_MAX, true) ||
    field(typeof p.body === 'string' ? p.body : pick('text'), REPLY_BODY_MAX, true) ||
    field(pick('reply_text_snippet'), REPLY_BODY_MAX, true) ||
    (html ? field(textOfHtml(html), REPLY_BODY_MAX, true) : '');
  const subject = field(kind === 'reply' ? pick('reply_subject', 'subject', 'email_subject') : pick('subject', 'email_subject'), 500);

  let externalId: string;
  if (kind === 'reply') {
    // The provider's id for the reply email, which is also what polling stores. Without one, an id
    // made from the event itself, so the same delivery always yields the same id.
    externalId =
      field(pick('email_id', 'reply_id', 'message_id', 'id'), 200) ||
      `instantly-webhook:${sha256([campaignId ?? '', fromEmail, receivedAt ?? '', subject, body].join('\n')).slice(0, 40)}`;
  } else {
    // A bounce or an unsubscribe is one fact per lead and campaign, however often it is reported.
    externalId = `instantly-${kind === 'bounce' ? 'bounced' : 'unsubscribed'}:${campaignId ?? ''}:${fromEmail}`;
  }

  return {
    event: {
      provider: 'instantly',
      externalId,
      kind,
      fromEmail,
      ...(campaignId ? { campaignId } : {}),
      ...(subject ? { subject } : {}),
      ...(body ? { body } : {}),
      ...(receivedAt ? { receivedAt } : {}),
    },
  };
}

function sameSecret(presented: string, secret: string): boolean {
  // Hashed first, so the comparison takes the same time whatever the lengths.
  return timingSafeEqual(createHash('sha256').update(presented).digest(), createHash('sha256').update(secret).digest());
}

// ---------- state shared by every app in this process ----------

const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);

const salts = new Map<string, string>();
/** The salt for a UTC day: made by whichever process asks first, the same for all of them. */
async function daySalt(day: string): Promise<string> {
  const known = salts.get(day);
  if (known) return known;
  await insertIfAbsent('edge_salts', { day, salt: randomBytes(32).toString('base64url'), created_at: now() });
  const row = await one<{ salt: string }>('SELECT salt FROM edge_salts WHERE day = ?', day);
  if (!row) throw new Error('no salt for today');
  if (salts.size > 3) salts.clear();
  salts.set(day, row.salt);
  return row.salt;
}

// Keys this process has already counted: a reload costs no query at all.
const counted = new Set<string>();
function remember(key: string): void {
  if (counted.size >= 50_000) counted.clear();
  counted.add(key);
}

/**
 * Delete what is no longer needed: yesterday's count-once keys and the salts
 * of days gone by (after which their visitor keys cannot be tied to anyone).
 * Sign-up keys are kept. Runs on its own every ten minutes of traffic.
 */
export async function sweepPublicState(at = Date.now()): Promise<void> {
  await run('DELETE FROM event_once WHERE expires_at IS NOT NULL AND expires_at < ?', new Date(at).toISOString());
  await run('DELETE FROM edge_salts WHERE day < ?', dayOf(at - 86_400_000));
}

/** For tests: forget everything this process remembers. */
export function resetPublicMemory(): void {
  salts.clear();
  counted.clear();
  rateLimiter.forget();
}

interface Attribution {
  message_id: string | null;
  variant_id: string | null;
  prospect_id: string | null;
}
const NONE: Attribution = { message_id: null, variant_id: null, prospect_id: null };

const idOrNull = (v: unknown): string | null => (typeof v === 'string' && ID_SHAPE.test(v) ? v : null);

const servablePage = async (slug: string): Promise<Page | undefined> =>
  SLUG_SHAPE.test(slug) ? one<Page>("SELECT * FROM pages WHERE slug = ? AND status != 'retired'", slug) : undefined;

const currentPageOfTest = (testId: string): Promise<Page | undefined> =>
  one<Page>("SELECT * FROM pages WHERE test_id = ? AND status != 'retired' ORDER BY created_at DESC, id DESC LIMIT 1", testId);

const outboundMessage = async (id: string | null): Promise<Message | undefined> =>
  id ? one<Message>("SELECT * FROM messages WHERE id = ? AND direction = 'out'", id) : undefined;

/** Attribution from the first candidate id that is a real outbound message of this test. */
async function attribution(testId: string, ...candidates: (string | null)[]): Promise<Attribution> {
  for (const id of new Set(candidates)) {
    const m = await outboundMessage(id);
    if (m && m.test_id === testId) return { message_id: m.id, variant_id: m.variant_id, prospect_id: m.prospect_id };
  }
  return NONE;
}

/** The page a message's link should land on: the current page for its hypothesis, else for its test. */
async function currentPageFor(message: Message): Promise<Page | undefined> {
  const variant = message.variant_id ? await one<Variant>('SELECT * FROM variants WHERE id = ?', message.variant_id) : undefined;
  const forHypothesis = variant?.hypothesis_id
    ? await one<Page>(
        "SELECT * FROM pages WHERE test_id = ? AND hypothesis_id = ? AND status != 'retired' ORDER BY created_at DESC, id DESC LIMIT 1",
        message.test_id,
        variant.hypothesis_id,
      )
    : undefined;
  return forHypothesis ?? currentPageOfTest(message.test_id);
}

/**
 * Write an event unless `onceKey` was already used. The key and the event
 * commit together, so two processes handling the same visitor write one event.
 */
async function recordOnce(
  onceKey: string,
  expiresAt: string | null,
  event: { kind: EventKind; testId: string; pageId: string | null; who: Attribution; data: unknown },
): Promise<boolean> {
  return tx(async () => {
    if (!(await insertIfAbsent('event_once', { key: onceKey, expires_at: expiresAt }))) return false;
    await insert('events', {
      id: newId('e'),
      test_id: event.testId,
      kind: event.kind,
      page_id: event.pageId,
      variant_id: event.who.variant_id,
      prospect_id: event.who.prospect_id,
      message_id: event.who.message_id,
      data_json: event.data === null ? null : JSON.stringify(event.data),
      created_at: now(),
    });
    return true;
  });
}

// ---------- the app ----------

type Handler = (c: Context) => Promise<Response> | Response;

export function createPublicApp(overrides: Partial<PublicDeps> = {}): Hono {
  const deps: PublicDeps = { ...defaultDeps, ...overrides };
  const { limiter } = deps;
  const domains = new Map<string, { testId: string | null; at: number }>();
  let lastSweep = deps.now();
  let warnedAboutProxy = false;

  // ----- the request, as far as it can be believed -----

  function requestHost(c: Context): string | null {
    const forwarded = deps.trustProxy() ? lastHop(c.req.header('x-forwarded-host')) : '';
    if (forwarded) return cleanHost(forwarded);
    const header = c.req.header('host');
    if (header !== undefined) return cleanHost(header);
    try {
      return cleanHost(new URL(c.req.url).host);
    } catch {
      return null;
    }
  }

  /** The address to rate-limit on. The socket's, or behind a trusted proxy the hop that proxy wrote, which the client cannot choose. */
  function clientAddress(c: Context): string {
    const socket = addressKey((c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress);
    const forwarded = c.req.header('x-forwarded-for');
    if (deps.trustProxy()) {
      const hop = addressKey(lastHop(forwarded));
      if (hop) return hop;
    } else if (forwarded && !warnedAboutProxy) {
      warnedAboutProxy = true;
      log.warn('X-Forwarded-For received but PIVOT_TRUST_PROXY is not 1: every client behind the proxy shares one address for rate limits and visitor counts');
    }
    return socket ?? 'unknown';
  }

  function isHttps(c: Context, ownDomain: boolean): boolean {
    if (deps.trustProxy()) return lastHop(c.req.header('x-forwarded-proto')).toLowerCase() !== 'http';
    return c.req.url.startsWith('https://') || (!ownDomain && config.publicBaseUrl.startsWith('https://'));
  }

  /** The test whose own domain this hostname is, or null. Remembered briefly, so a made-up Host costs one query, not one per request. */
  async function testOfHost(host: string): Promise<string | null> {
    const t = deps.now();
    const known = domains.get(host);
    if (known && t - known.at < deps.domainCacheMs) return known.testId;
    const row = await one<{ test_id: string }>("SELECT test_id FROM domains WHERE hostname = ? AND status = 'active'", host);
    const testId = row?.test_id ?? null;
    if (deps.domainCacheMs > 0) {
      if (domains.size >= 5000) domains.clear();
      domains.set(host, { testId, at: t });
    }
    return testId;
  }

  // ----- responses -----

  /** The headers every response carries. Set before the handler runs, so errors have them too. */
  function secure(c: Context, ownDomain = false): void {
    c.header('Content-Security-Policy', LOCKED_POLICY);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Cache-Control', 'no-store');
    if (isHttps(c, ownDomain)) c.header('Strict-Transport-Security', 'max-age=15552000');
  }

  function sendHtml(c: Context, html: string, status: 200 | 400 | 403 | 404 | 413 | 429 = 200): Response {
    c.header('Content-Security-Policy', contentSecurityPolicy(html));
    c.header('Referrer-Policy', 'same-origin');
    return c.html(html, status);
  }

  const notFound = (c: Context): Response => c.text('Not found', 404);

  /** Run a handler with the headers set and with any failure turned into a plain 500 that says nothing about why. */
  const guard =
    (handler: Handler, ownDomain = false): Handler =>
    async (c) => {
      secure(c, ownDomain);
      try {
        return await handler(c);
      } catch (e) {
        log.error('public request failed', { method: c.req.method, route: c.req.routePath, error: safeError(e) });
        c.header('Content-Security-Policy', LOCKED_POLICY);
        return c.text('Something went wrong. Try again in a moment.', 500);
      }
    };

  function rememberMessage(c: Context, messageId: string, ownDomain: boolean): void {
    setCookie(c, ATTRIBUTION_COOKIE, messageId, {
      path: '/',
      maxAge: ATTRIBUTION_SECONDS,
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttps(c, ownDomain),
    });
  }

  // ----- counting -----

  function maybeSweep(): void {
    const t = deps.now();
    if (t - lastSweep < 10 * 60_000) return;
    lastSweep = t;
    void sweepPublicState(t).catch((e) => log.warn('public sweep failed', { error: safeError(e) }));
  }

  /** A stand-in for the client's address that can be stored: a hash under today's salt. */
  async function addressToken(c: Context): Promise<string> {
    return sha256(`${await daySalt(dayOf(deps.now()))}\naddr\n${clientAddress(c)}`).slice(0, 40);
  }

  const endOfDay = (t: number): string => new Date(Math.floor(t / 86_400_000) * 86_400_000 + 25 * 3_600_000).toISOString();

  /** One page_view per visitor per page per day. Never fails the request. */
  async function countView(c: Context, page: Page, who: Attribution): Promise<void> {
    try {
      const t = deps.now();
      const day = dayOf(t);
      const salt = await daySalt(day);
      const address = clientAddress(c);
      const agent = (c.req.header('user-agent') ?? '').slice(0, UA_MAX);
      const visitor = sha256(`${salt}\nvisitor\n${address}\n${agent}`).slice(0, 32);
      const key = sha256(`page_view\n${page.id}\n${day}\n${visitor}`);
      if (counted.has(key)) return;
      // A visitor is an address and a user agent, and the user agent is free to change: cap new visitors per address.
      const rate = await limiter.hit('view', sha256(`${salt}\naddr\n${address}`).slice(0, 40), VIEW_RULE);
      if (!rate.allowed) {
        if (rate.firstDenial) log.warn('rate limit hit: page views from one address are no longer counted', { test: page.test_id, page: page.id });
        return;
      }
      await recordOnce(key, endOfDay(t), { kind: 'page_view', testId: page.test_id, pageId: page.id, who, data: { visitor, day } });
      remember(key);
      maybeSweep();
    } catch (e) {
      log.error('page view was not counted', { page: page.id, error: safeError(e) });
    }
  }

  /** One link_click per message per day. Never fails the request. */
  async function countClick(message: Message, pageId: string | null): Promise<void> {
    try {
      const t = deps.now();
      const day = dayOf(t);
      const key = sha256(`link_click\n${message.id}\n${day}`);
      if (counted.has(key)) return;
      const who = { message_id: message.id, variant_id: message.variant_id, prospect_id: message.prospect_id };
      await recordOnce(key, endOfDay(t), { kind: 'link_click', testId: message.test_id, pageId, who, data: { day } });
      remember(key);
      maybeSweep();
    } catch (e) {
      log.error('link click was not counted', { message: message.id, error: safeError(e) });
    }
  }

  // ----- the three things a stranger can do -----

  async function viewPage(c: Context, page: Page | undefined, ownDomain: boolean): Promise<Response> {
    if (!page) return notFound(c);
    const fromQuery = idOrNull(c.req.query('m'));
    const who = await attribution(page.test_id, fromQuery, idOrNull(getCookie(c, ATTRIBUTION_COOKIE)));
    if (!isBot(c.req)) {
      await countView(c, page, who);
      // Keep the attribution for the sign-up, which may be a plain form post.
      if (who.message_id && who.message_id === fromQuery) rememberMessage(c, who.message_id, ownDomain);
    }
    return sendHtml(c, ownDomain ? forOwnDomain(page.html, page.slug) : page.html);
  }

  /** `ownTestId` set: the request came in on that test's own domain, and only its messages exist there. */
  async function followLink(c: Context, rawId: string, ownTestId: string | null): Promise<Response> {
    const message = await outboundMessage(idOrNull(rawId));
    if (!message || (ownTestId && message.test_id !== ownTestId)) return notFound(c);
    const page = await currentPageFor(message);
    if (!isBot(c.req)) {
      await countClick(message, page?.id ?? null);
      rememberMessage(c, message.id, !!ownTestId);
    }
    if (!page) return notFound(c);
    // The destination is built from stored ids and our own configuration, never from the request.
    const query = `?m=${encodeURIComponent(message.id)}`;
    return c.redirect(ownTestId ? `/${query}` : `${pageUrl(page.slug)}${query}`, 302);
  }

  async function signUp(c: Context, page: Page | undefined, ownDomain: boolean): Promise<Response> {
    const wantsJson =
      (c.req.header('accept') ?? '').slice(0, 400).includes('application/json') ||
      (c.req.header('content-type') ?? '').slice(0, 200).includes('application/json');

    // The same work whether or not the page exists: one count against the address, then the answer.
    const rate = await limiter.hit('signup', await addressToken(c), SIGNUP_RULE);
    if (!page) return notFound(c);

    const reply = async (status: 200 | 400 | 403 | 413 | 429, heading: string, message: string, back?: string): Promise<Response> => {
      if (wantsJson) return c.json(status === 200 ? { ok: true } : { ok: false, error: message }, status);
      const test = await one<{ slug: string }>('SELECT slug FROM tests WHERE id = ?', page.test_id);
      const html = renderNotice({
        testSlug: test?.slug ?? page.slug,
        productName: page.title,
        heading,
        message,
        backHref: back ? (ownDomain ? '/' : `/p/${encodeURIComponent(page.slug)}`) : undefined,
        backLabel: back,
      });
      return sendHtml(c, html, status);
    };
    const thanks = () =>
      reply(200, 'Request received', 'Thank you. We will email you when there is something to try, or to ask a question or two about what you need.');

    if (!rate.allowed) {
      if (rate.firstDenial) log.warn('rate limit hit: sign-ups from one address refused', { test: page.test_id, page: page.id });
      c.header('Retry-After', String(rate.retryAfterSec));
      return reply(429, 'Too many requests', 'Too many requests came from your network. Wait a few minutes and try again.', 'Back to the page');
    }

    // A form on another site posting here on a visitor's behalf. Browsers say so; nothing else can make them lie.
    if ((c.req.header('sec-fetch-site') ?? '').toLowerCase() === 'cross-site') {
      log.warn('sign-up refused: posted from another site', { test: page.test_id, page: page.id });
      return reply(403, 'That did not work', 'Open the page and send the form from there.', 'Back to the page');
    }

    const raw = await readBody(c, SIGNUP_MAX_BYTES);
    if (raw === null) {
      log.warn('sign-up refused: body too large', { test: page.test_id, page: page.id });
      return reply(413, 'That is too much text', 'Shorten your answer and send the form again.', 'Back to the form');
    }
    const fields = parseFields(c, raw);

    // A person never sees this field. Whatever filled it is told it worked and nothing is stored.
    const trap = fields[HONEYPOT_FIELD];
    if (trap !== undefined && trap !== null && String(trap).trim() !== '') {
      log.info('sign-up dropped: honeypot filled', { test: page.test_id, page: page.id });
      return thanks();
    }

    const email = cleanEmail(fields.email);
    if (!email) {
      log.warn('sign-up refused: malformed email', { test: page.test_id, page: page.id });
      return reply(400, 'Check your email address', 'That email address does not look right. Go back and enter it again.', 'Back to the form');
    }
    const answer = cleanAnswer(fields.answer);
    const who = await attribution(page.test_id, idOrNull(fields.m), idOrNull(getCookie(c, ATTRIBUTION_COOKIE)));

    // Once per email per page. A repeat gets the same thank-you, so the form never says who has signed up.
    await recordOnce(sha256(`signup\n${page.id}\n${emailIdentity(email)}`), null, {
      kind: 'signup',
      testId: page.test_id,
      pageId: page.id,
      who,
      data: { email, answer },
    });
    return thanks();
  }

  async function instantlyWebhook(c: Context): Promise<Response> {
    const secret = deps.webhookSecret();
    // Not configured: the route does not exist.
    if (!secret) return notFound(c);

    const address = await addressToken(c);
    const bearer = (c.req.header('authorization') ?? '').match(/^Bearer\s+(\S{1,512})$/i)?.[1];
    const presented = (c.req.header('x-pivot-webhook-secret') ?? bearer ?? c.req.query('secret') ?? '').slice(0, 512);
    if (!presented || !sameSecret(presented, secret)) {
      const failures = await limiter.hit('webhook-auth', address, WEBHOOK_AUTH_RULE);
      if (failures.allowed) log.warn('webhook rejected: wrong or missing secret', { provider: 'instantly' });
      else if (failures.firstDenial) log.warn('rate limit hit: webhook requests with a wrong secret', { provider: 'instantly' });
      if (!failures.allowed) c.header('Retry-After', String(failures.retryAfterSec));
      return c.json({ ok: false }, failures.allowed ? 401 : 429);
    }

    const rate = await limiter.hit('webhook', address, WEBHOOK_RULE);
    if (!rate.allowed) {
      if (rate.firstDenial) log.warn('rate limit hit: webhook deliveries', { provider: 'instantly' });
      c.header('Retry-After', String(rate.retryAfterSec));
      return c.json({ ok: false }, 429);
    }

    const raw = await readBody(c, WEBHOOK_MAX_BYTES);
    if (raw === null) {
      log.warn('webhook rejected: body too large', { provider: 'instantly' });
      return c.json({ ok: false }, 413);
    }

    // From here on, anything we cannot use is acknowledged, so the provider does not send it for ever.
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      log.warn('webhook ignored: body is not JSON', { provider: 'instantly', bytes: raw.length });
      return c.json({ ok: true });
    }
    const items = Array.isArray(payload) ? payload : [payload];
    if (items.length > WEBHOOK_MAX_EVENTS) log.warn('webhook carried more events than are read at once', { provider: 'instantly', events: items.length });

    for (const item of items.slice(0, WEBHOOK_MAX_EVENTS)) {
      const parsed = parseInstantlyEvent(item);
      if ('ignored' in parsed) {
        log.info('webhook event ignored', { provider: 'instantly', eventType: parsed.eventType, reason: parsed.ignored });
        continue;
      }
      try {
        const result = await deps.ingestInbound(parsed.event);
        log.info('webhook event taken in', { provider: 'instantly', kind: parsed.event.kind, stored: result.stored, test: result.testId });
      } catch (e) {
        // Storing failed: say so, and the provider delivers it again. Storing is once-only, so a repeat is harmless.
        log.error('webhook event could not be stored', { provider: 'instantly', kind: parsed.event.kind, error: safeError(e) });
        return c.json({ ok: false }, 500);
      }
    }
    return c.json({ ok: true });
  }

  // ----- routes -----

  const app = new Hono();

  // A test's own domain is handled here in full: its page, its form, its links, and 404 for anything else.
  app.use('*', async (c, next) => {
    let ownTestId: string | null;
    try {
      const host = requestHost(c);
      ownTestId = host ? await testOfHost(host) : null;
    } catch (e) {
      return guard(() => {
        throw e;
      })(c);
    }
    if (!ownTestId) return next();
    const testId = ownTestId;
    return guard(async () => {
      const method = c.req.method;
      const path = c.req.path;
      const reading = method === 'GET' || method === 'HEAD';
      if (reading && path === '/') return viewPage(c, await currentPageOfTest(testId), true);
      if (method === 'POST' && path === '/signup') return signUp(c, await currentPageOfTest(testId), true);
      const link = reading ? path.match(/^\/r\/([^/]{1,64})$/) : null;
      if (link) return followLink(c, link[1], testId);
      return notFound(c);
    }, true)(c);
  });

  app.get('/p/:slug', guard(async (c) => viewPage(c, await servablePage(c.req.param('slug') ?? ''), false)));
  app.get('/r/:messageId', guard((c) => followLink(c, c.req.param('messageId') ?? '', null)));
  app.post('/p/:slug/signup', guard(async (c) => signUp(c, await servablePage(c.req.param('slug') ?? ''), false)));
  app.post('/webhooks/instantly', guard(instantlyWebhook));

  // Used when this app is served on its own (`pivot public`).
  app.notFound((c) => {
    secure(c);
    return notFound(c);
  });
  app.onError((e, c) => {
    log.error('public request failed', { method: c.req.method, error: safeError(e) });
    secure(c);
    return c.text('Something went wrong. Try again in a moment.', 500);
  });

  return app;
}

/** The public edge with its real dependencies. */
export const publicApp = createPublicApp();
