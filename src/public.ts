// The public edge: landing pages, the sign-up form, tracked links and the provider webhook. The only part
// of Company in a Box strangers can reach. Nothing from a request is trusted: ids are looked up, never echoed;
// redirects go only to our own pages; bodies are capped before parsing; text is stored as data and escaped
// by the template; every response, errors included, carries the security headers.
//
// Hosts: on an active row of `domains` (a test's own domain) GET / is its page, POST /signup its form,
// GET /r/:messageId its links, all else 404. Elsewhere: /p/:slug, /p/:slug/signup, /r/:messageId,
// /webhooks/instantly.
// Proxies: X-Forwarded-Host/-For/-Proto are believed only when PIVOT_TRUST_PROXY=1.
// Counting cannot be inflated by reloading: one page_view per visitor per page per day, one link_click per
// message per day, one signup per email per page. A visitor is a hash of address and user agent under a
// daily salt; no address is ever stored.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { publicBrief } from './market/briefs';
import { bookCall, bookingForm, hostsBooking } from './company/native-calendar';
import { ingestStripeEvent,paymentUrl,signedByStripe,stripeSecret } from './company/payments';
import { calendarReady, ingestBooking, signedByCal } from './company/calendar';
import { companyPage } from './company/runs/company-runtime';
import { renderPublicInvoicePage } from './company/billing';
import { bookCompanyCall, renderPublicBookingPage } from './company/booking-engine';
import { renderFreeWorkBriefByToken } from './company/free-work';
import { createCompanyOsPublicRoutes } from './company/router';
import { isIP } from 'node:net';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { config } from './core/config';
import { insert, insertIfAbsent, newId, now, one, run, tx } from './core/db';
import { pageUrl } from './market/links';
import { log } from './core/log';
import { ANSWER_MAX, EMAIL_MAX, HONEYPOT_FIELD, forOwnDomain, renderNotice } from './market/page-template';
import { rateLimiter, type RateLimiter, type RateRule } from './core/ratelimit';
import { ingestInbound, type InboundEvent } from './market/replies';
import type { EventKind, Message, Page, Variant } from './core/types';

const ATTRIBUTION_COOKIE = 'pivot_m';
const ATTRIBUTION_SECONDS = 30 * 60;
const SIGNUP_MAX_BYTES = 8 * 1024;
const WEBHOOK_MAX_BYTES = 512 * 1024;
const WEBHOOK_MAX_EVENTS = 100;
const REPLY_BODY_MAX = 20_000;
const UA_MAX = 400;
const DAY_MS = 86_400_000;
const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const SLUG_SHAPE = /^[a-z0-9][a-z0-9-]{0,120}$/;
const HOST_SHAPE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

const SIGNUP_RULE: RateRule = { limit: 10, windowMs: 10 * 60_000 };
/** New visitors counted per address. Past it pages are still served; the views are not counted. */
const VIEW_RULE: RateRule = { limit: 30, windowMs: 60 * 60_000 };
const WEBHOOK_RULE: RateRule = { limit: 600, windowMs: 60_000 };
/** Webhook requests with a wrong or missing secret, per address. */
const WEBHOOK_AUTH_RULE: RateRule = { limit: 10, windowMs: 10 * 60_000 };

export interface PublicDeps {
  /** Stores a reply, bounce or unsubscribe once, however often it is delivered. */
  ingestInbound: (event: InboundEvent) => Promise<{ stored: boolean; testId: string | null }>;
  limiter: RateLimiter;
  /** Believe X-Forwarded-Host, -For and -Proto. Default: PIVOT_TRUST_PROXY=1. */
  trustProxy: () => boolean;
  /** The secret for /webhooks/instantly; empty means the route does not exist. Default: PIVOT_WEBHOOK_SECRET. */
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

/** Only the inline blocks in this exact HTML may run, nothing loads from anywhere, the form posts only to us. */
export const contentSecurityPolicy = (html: string): string =>
  `default-src 'none'; style-src ${hashes(html, 'style')}; script-src ${hashes(html, 'script')}; img-src data:; ` +
  "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** What every response that is not one of our HTML documents is allowed to do: nothing. */
const LOCKED_POLICY = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': LOCKED_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
};

// ---------- who is asking ----------

const BOT_UA =
  /bot|crawl|spider|slurp|preview|scan|fetch|monitor|check|facebookexternalhit|whatsapp|embedly|vkshare|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|pingdom|uptime|proofpoint|mimecast|barracuda|safelinks|urldefense|curl|wget|httpie|python|java\/|go-http|okhttp|axios|node|undici|ruby|perl|libwww|postman|insomnia/i;

/** Obvious automated requests: crawlers, link previewers, mail scanners, prefetches. */
export function isBot(req: { method: string; header(name: string): string | undefined }): boolean {
  if (req.method === 'HEAD') return true;
  const ua = (req.header('user-agent') ?? '').slice(0, UA_MAX);
  if (ua.length < 12 || BOT_UA.test(ua)) return true;
  const purpose = ['purpose', 'sec-purpose', 'x-purpose', 'x-moz'].map((h) => req.header(h) ?? '').join(' ').slice(0, 400);
  return /prefetch|prerender|preview/i.test(purpose);
}

/**
 * A network address in one canonical form, or null. IPv6 as its /64, because one subscriber holds the
 * whole /64 and could otherwise use a fresh address for every request.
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

/** The last value of a forwarded header: the one the nearest proxy wrote. Earlier ones are the client's. */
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
  if (at > 64 || email.length - at - 1 > 253 || email.startsWith('.') || email[at - 1] === '.') return null;
  return email;
}

/**
 * What makes two addresses one person for counting: "+tag" dropped, and Gmail's dots, so one inbox cannot
 * sign up many times. Only a key; the address is stored as typed.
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
  return raw.slice(0, ANSWER_MAX * 8).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, ANSWER_MAX);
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
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    size += r.value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(r.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const isJson = (c: Context) => (c.req.header('content-type') ?? '').slice(0, 200).includes('application/json');

function parseFields(c: Context, raw: string): Record<string, unknown> {
  if (!isJson(c)) return Object.fromEntries(new URLSearchParams(raw));
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// ---------- the Instantly webhook ----------

// auto_reply_received is stored like any reply; triage marks it as automatic.
const INSTANTLY_KINDS: Record<string, InboundEvent['kind']> = Object.fromEntries(
  Object.entries({
    reply: ['reply_received', 'email_reply_received', 'auto_reply_received', 'reply'],
    bounce: ['email_bounced', 'lead_bounced', 'bounced', 'bounce'],
    unsubscribe: ['lead_unsubscribed', 'email_unsubscribed', 'unsubscribed', 'unsubscribe'],
  } as const).flatMap(([kind, names]) => names.map((n) => [n, kind as InboundEvent['kind']] as const)),
);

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

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export type ParsedWebhook = { event: InboundEvent } | { ignored: string; eventType: string };

/**
 * One Instantly webhook payload as an InboundEvent. Instantly sends a flat object (event_type, lead_email,
 * campaign_id, email_id, reply_subject, reply_text, timestamp, ...); its API's email objects (body.text,
 * from_address_email, timestamp_email) and a "data" wrapper are understood too. Anything else is ignored.
 */
export function parseInstantlyEvent(payload: unknown): ParsedWebhook {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ignored: 'not an object', eventType: '' };
  const outer = payload as Record<string, unknown>;
  const p: Record<string, unknown> = { ...asObject(outer.data), ...outer };
  const pick = (...names: string[]) => names.map((n) => p[n]).find((v) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number');

  const eventType = field(pick('event_type', 'event', 'type'), 60).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const kind = Object.hasOwn(INSTANTLY_KINDS, eventType) ? INSTANTLY_KINDS[eventType] : undefined;
  if (!kind) return { ignored: 'event type not handled', eventType };

  const leadObject = p.lead && typeof p.lead === 'object' ? (p.lead as Record<string, unknown>).email : undefined;
  const fromEmail = [p.lead_email, p.lead, leadObject, p.email, p.from_address_email, p.from_email].map(cleanEmail).find(Boolean);
  if (!fromEmail) return { ignored: 'no valid lead email', eventType };

  const campaignId = field(pick('campaign_id', 'campaign'), 100) || undefined;
  const at = Date.parse(field(pick('timestamp', 'timestamp_email', 'timestamp_created', 'received_at'), 40));
  const receivedAt = Number.isFinite(at) && at > Date.UTC(2015, 0, 1) && at < Date.now() + DAY_MS ? new Date(at).toISOString() : undefined;

  const bodyObject = p.body && typeof p.body === 'object' ? (p.body as Record<string, unknown>) : {};
  const html = [p.reply_html, bodyObject.html].find((v): v is string => typeof v === 'string' && v.trim() !== '');
  const body =
    [pick('reply_text'), bodyObject.text, typeof p.body === 'string' ? p.body : pick('text'), pick('reply_text_snippet')]
      .map((v) => field(v, REPLY_BODY_MAX, true))
      .find(Boolean) || (html ? field(textOfHtml(html), REPLY_BODY_MAX, true) : '');
  const subject = field(kind === 'reply' ? pick('reply_subject', 'subject', 'email_subject') : pick('subject', 'email_subject'), 500);

  // A reply: the provider's id for the email (what polling stores too), else one made from the event, so the
  // same delivery always yields the same id. A bounce or unsubscribe is one fact per lead and campaign.
  const externalId =
    kind === 'reply'
      ? field(pick('email_id', 'reply_id', 'message_id', 'id'), 200) ||
        `instantly-webhook:${sha256([campaignId ?? '', fromEmail, receivedAt ?? '', subject, body].join('\n')).slice(0, 40)}`
      : `instantly-${kind === 'bounce' ? 'bounced' : 'unsubscribed'}:${campaignId ?? ''}:${fromEmail}`;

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

/** Hashed first, so the comparison takes the same time whatever the lengths. */
const sameSecret = (presented: string, secret: string): boolean =>
  timingSafeEqual(createHash('sha256').update(presented).digest(), createHash('sha256').update(secret).digest());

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

/**
 * Delete yesterday's count-once keys and the salts of days gone by (after which their visitor keys cannot
 * be tied to anyone). Sign-up keys are kept. Runs on its own every ten minutes of traffic.
 */
export async function sweepPublicState(at = Date.now()): Promise<void> {
  await run('DELETE FROM event_once WHERE expires_at IS NOT NULL AND expires_at < ?', new Date(at).toISOString());
  await run('DELETE FROM edge_salts WHERE day < ?', dayOf(at - DAY_MS));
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
const whoSent = (m: Message): Attribution => ({ message_id: m.id, variant_id: m.variant_id, prospect_id: m.prospect_id });

const idOrNull = (v: unknown): string | null => (typeof v === 'string' && ID_SHAPE.test(v) ? v : null);

const servablePage = async (slug: string): Promise<Page | undefined> =>
  SLUG_SHAPE.test(slug) ? one<Page>("SELECT * FROM pages WHERE slug = ? AND status != 'retired'", slug) : undefined;

const CURRENT_PAGE = "SELECT * FROM pages WHERE test_id = ? AND status != 'retired'";
const LATEST = ' ORDER BY created_at DESC, id DESC LIMIT 1';
const currentPageOfTest = (testId: string) => one<Page>(CURRENT_PAGE + LATEST, testId);

const outboundMessage = async (id: string | null): Promise<Message | undefined> =>
  id ? one<Message>("SELECT * FROM messages WHERE id = ? AND direction = 'out'", id) : undefined;

/** Attribution from the first candidate id that is a real outbound message of this test. */
async function attribution(testId: string, ...candidates: (string | null)[]): Promise<Attribution> {
  for (const id of new Set(candidates)) {
    const m = await outboundMessage(id);
    if (m && m.test_id === testId) return whoSent(m);
  }
  return { message_id: null, variant_id: null, prospect_id: null };
}

/** The page a message's link should land on: the current page for its hypothesis, else for its test. */
async function currentPageFor(message: Message): Promise<Page | undefined> {
  const variant = message.variant_id ? await one<Variant>('SELECT * FROM variants WHERE id = ?', message.variant_id) : undefined;
  const forHypothesis = variant?.hypothesis_id
    ? await one<Page>(`${CURRENT_PAGE} AND hypothesis_id = ?${LATEST}`, message.test_id, variant.hypothesis_id)
    : undefined;
  return forHypothesis ?? currentPageOfTest(message.test_id);
}

/** Write an event unless `onceKey` was used. Key and event commit together, so two processes write one event. */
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
      ...event.who,
      data_json: event.data === null ? null : JSON.stringify(event.data),
      created_at: now(),
    });
    return true;
  });
}

// ---------- the app ----------

type Handler = (c: Context) => Promise<Response> | Response;
type Status = 200 | 400 | 403 | 404 | 413 | 429;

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

  /** The address to rate-limit on: the socket's, or behind a trusted proxy the hop it wrote, which the client cannot choose. */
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

  /** The test whose own domain this is, or null. Remembered briefly, so a made-up Host costs one query, not one per request. */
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
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
    if (isHttps(c, ownDomain)) c.header('Strict-Transport-Security', 'max-age=15552000');
  }

  function sendHtml(c: Context, html: string, status: Status = 200): Response {
    c.header('Content-Security-Policy', contentSecurityPolicy(html));
    c.header('Referrer-Policy', 'same-origin');
    return c.html(html, status);
  }

  const notFound = (c: Context): Response => c.text('Not found', 404);
  const FAILED = 'Something went wrong. Try again in a moment.';

  /** Run a handler with the headers set and any failure turned into a plain 500 that says nothing about why. */
  const guard =
    (handler: Handler, ownDomain = false): Handler =>
    async (c) => {
      secure(c, ownDomain);
      try {
        return await handler(c);
      } catch (e) {
        log.error('public request failed', { method: c.req.method, route: c.req.routePath, error: safeError(e) });
        c.header('Content-Security-Policy', LOCKED_POLICY);
        return c.text(FAILED, 500);
      }
    };

  const rememberMessage = (c: Context, messageId: string, ownDomain: boolean): void =>
    setCookie(c, ATTRIBUTION_COOKIE, messageId, { path: '/', maxAge: ATTRIBUTION_SECONDS, httpOnly: true, sameSite: 'Lax', secure: isHttps(c, ownDomain) });

  /** Retry-After for a refusal, and a log line on its first occurrence. */
  function refused(c: Context, rate: { firstDenial: boolean; retryAfterSec: number }, line: string, fields: Record<string, unknown>): void {
    if (rate.firstDenial) log.warn(line, fields);
    c.header('Retry-After', String(rate.retryAfterSec));
  }

  // ----- counting -----

  const endOfDay = (t: number): string => new Date(Math.floor(t / DAY_MS) * DAY_MS + 25 * 3_600_000).toISOString();

  /** Record under `key` once (expiring at day's end), then remember it and maybe sweep. Never fails the request. */
  async function countOnce(key: string, event: Parameters<typeof recordOnce>[2], failure: string, fields: Record<string, unknown>): Promise<void> {
    try {
      const t = deps.now();
      await recordOnce(key, endOfDay(t), event);
      if (counted.size >= 50_000) counted.clear();
      counted.add(key);
      if (t - lastSweep >= 10 * 60_000) {
        lastSweep = t;
        void sweepPublicState(t).catch((e) => log.warn('public sweep failed', { error: safeError(e) }));
      }
    } catch (e) {
      log.error(failure, { ...fields, error: safeError(e) });
    }
  }

  /** A stand-in for the client's address that can be stored: a hash under today's salt. */
  const addressToken = async (c: Context, salt?: string): Promise<string> =>
    sha256(`${salt ?? (await daySalt(dayOf(deps.now())))}\naddr\n${clientAddress(c)}`).slice(0, 40);

  /** One page_view per visitor per page per day. */
  async function countView(c: Context, page: Page, who: Attribution): Promise<void> {
    const fields = { page: page.id };
    try {
      const day = dayOf(deps.now());
      const salt = await daySalt(day);
      const agent = (c.req.header('user-agent') ?? '').slice(0, UA_MAX);
      const visitor = sha256(`${salt}\nvisitor\n${clientAddress(c)}\n${agent}`).slice(0, 32);
      const key = sha256(`page_view\n${page.id}\n${day}\n${visitor}`);
      if (counted.has(key)) return;
      // The user agent is free to change: cap new visitors per address.
      const rate = await limiter.hit('view', await addressToken(c, salt), VIEW_RULE);
      if (!rate.allowed) {
        if (rate.firstDenial) log.warn('rate limit hit: page views from one address are no longer counted', { test: page.test_id, page: page.id });
        return;
      }
      const event = { kind: 'page_view' as const, testId: page.test_id, pageId: page.id, who, data: { visitor, day } };
      await countOnce(key, event, 'page view was not counted', fields);
    } catch (e) {
      log.error('page view was not counted', { ...fields, error: safeError(e) });
    }
  }

  /** One link_click per message per day. */
  async function countClick(message: Message, pageId: string | null): Promise<void> {
    const day = dayOf(deps.now());
    const key = sha256(`link_click\n${message.id}\n${day}`);
    if (counted.has(key)) return;
    const event = { kind: 'link_click' as const, testId: message.test_id, pageId, who: whoSent(message), data: { day } };
    await countOnce(key, event, 'link click was not counted', { message: message.id });
  }

  // ----- the three things a stranger can do -----

  async function viewPage(c: Context, page: Page | undefined, ownDomain: boolean): Promise<Response> {
    page = await companyPage(page);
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
    const page = await companyPage(await currentPageFor(message));
    if (!page && await one('SELECT 1 FROM company_runs WHERE test_id=?', message.test_id)) return notFound(c);
    if (!isBot(c.req)) {
      await countClick(message, page?.id ?? null);
      rememberMessage(c, message.id, !!ownTestId);
    }
    if (!page) return notFound(c);
    // The destination is built from stored ids and our own configuration, never from the request.
    if (message.status==='sent' && /^m_[a-f0-9]{40}$/.test(message.id) && await publicBrief(message.id,false))
      return c.redirect(config.publicBaseUrl+'/briefs/'+message.id,302);
    const query = `?m=${encodeURIComponent(message.id)}`;
    return c.redirect(ownTestId ? `/${query}` : `${pageUrl(page.slug)}${query}`, 302);
  }

  async function signUp(c: Context, page: Page | undefined, ownDomain: boolean): Promise<Response> {
    const wantsJson = (c.req.header('accept') ?? '').slice(0, 400).includes('application/json') || isJson(c);

    // The same work whether or not the page exists: one count against the address, then the answer.
    const rate = await limiter.hit('signup', await addressToken(c), SIGNUP_RULE);
    if (!page) return notFound(c);
    if (!await companyPage(page)) return notFound(c);
    const ids = { test: page.test_id, page: page.id };

    const reply = async (status: Status, heading: string, message: string, back?: string): Promise<Response> => {
      if (wantsJson) return c.json(status === 200 ? { ok: true } : { ok: false, error: message }, status);
      const test = await one<{ slug: string }>('SELECT slug FROM tests WHERE id = ?', page.test_id);
      const backHref = back ? (ownDomain ? '/' : `/p/${encodeURIComponent(page.slug)}`) : undefined;
      const html = renderNotice({ testSlug: test?.slug ?? page.slug, productName: page.title, heading, message, backHref, backLabel: back });
      return sendHtml(c, html, status);
    };
    const refuse = (status: Status, line: string, heading: string, message: string, back = 'Back to the form') => {
      log.warn(line, ids);
      return reply(status, heading, message, back);
    };
    const thanks = () =>
      reply(200, 'Request received', 'Thank you. We will email you when there is something to try, or to ask a question or two about what you need.');

    if (!rate.allowed) {
      refused(c, rate, 'rate limit hit: sign-ups from one address refused', ids);
      return reply(429, 'Too many requests', 'Too many requests came from your network. Wait a few minutes and try again.', 'Back to the page');
    }
    // A form on another site posting here on a visitor's behalf. Browsers say so; nothing else can make them lie.
    if ((c.req.header('sec-fetch-site') ?? '').toLowerCase() === 'cross-site') {
      return refuse(403, 'sign-up refused: posted from another site', 'That did not work', 'Open the page and send the form from there.', 'Back to the page');
    }
    const raw = await readBody(c, SIGNUP_MAX_BYTES);
    if (raw === null) return refuse(413, 'sign-up refused: body too large', 'That is too much text', 'Shorten your answer and send the form again.');
    const fields = parseFields(c, raw);

    // A person never sees this field. Whatever filled it is told it worked and nothing is stored.
    const trap = fields[HONEYPOT_FIELD];
    if (trap !== undefined && trap !== null && String(trap).trim() !== '') {
      log.info('sign-up dropped: honeypot filled', ids);
      return thanks();
    }
    const email = cleanEmail(fields.email);
    if (!email) {
      return refuse(400, 'sign-up refused: malformed email', 'Check your email address', 'That email address does not look right. Go back and enter it again.');
    }
    const who = await attribution(page.test_id, idOrNull(fields.m), idOrNull(getCookie(c, ATTRIBUTION_COOKIE)));
    // Once per email per page. A repeat gets the same thank-you, so the form never says who has signed up.
    const data = { email, answer: cleanAnswer(fields.answer) };
    await recordOnce(sha256(`signup\n${page.id}\n${emailIdentity(email)}`), null, { kind: 'signup', testId: page.test_id, pageId: page.id, who, data });
    return thanks();
  }

  async function instantlyWebhook(c: Context): Promise<Response> {
    const secret = deps.webhookSecret();
    if (!secret) return notFound(c); // not configured: the route does not exist
    const provider = { provider: 'instantly' };

    const address = await addressToken(c);
    const bearer = (c.req.header('authorization') ?? '').match(/^Bearer\s+(\S{1,512})$/i)?.[1];
    const presented = (c.req.header('x-pivot-webhook-secret') ?? bearer ?? c.req.query('secret') ?? '').slice(0, 512);
    if (!presented || !sameSecret(presented, secret)) {
      const failures = await limiter.hit('webhook-auth', address, WEBHOOK_AUTH_RULE);
      if (failures.allowed) {
        log.warn('webhook rejected: wrong or missing secret', provider);
        return c.json({ ok: false }, 401);
      }
      refused(c, failures, 'rate limit hit: webhook requests with a wrong secret', provider);
      return c.json({ ok: false }, 429);
    }

    const rate = await limiter.hit('webhook', address, WEBHOOK_RULE);
    if (!rate.allowed) {
      refused(c, rate, 'rate limit hit: webhook deliveries', provider);
      return c.json({ ok: false }, 429);
    }

    const raw = await readBody(c, WEBHOOK_MAX_BYTES);
    if (raw === null) {
      log.warn('webhook rejected: body too large', provider);
      return c.json({ ok: false }, 413);
    }

    // From here on, anything we cannot use is acknowledged, so the provider does not send it for ever.
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      log.warn('webhook ignored: body is not JSON', { ...provider, bytes: raw.length });
      return c.json({ ok: true });
    }
    const items = Array.isArray(payload) ? payload : [payload];
    if (items.length > WEBHOOK_MAX_EVENTS) log.warn('webhook carried more events than are read at once', { ...provider, events: items.length });

    for (const item of items.slice(0, WEBHOOK_MAX_EVENTS)) {
      const parsed = parseInstantlyEvent(item);
      if ('ignored' in parsed) {
        log.info('webhook event ignored', { ...provider, eventType: parsed.eventType, reason: parsed.ignored });
        continue;
      }
      const kind = parsed.event.kind;
      try {
        const result = await deps.ingestInbound(parsed.event);
        log.info('webhook event taken in', { ...provider, kind, stored: result.stored, test: result.testId });
      } catch (e) {
        // Storing failed: say so, and the provider delivers it again. Storing is once-only, so a repeat is harmless.
        log.error('webhook event could not be stored', { ...provider, kind, error: safeError(e) });
        return c.json({ ok: false }, 500);
      }
    }
    return c.json({ ok: true });
  }

  // ----- routes -----

  const app = new Hono();

  // A test's own domain is handled here in full: its page, its form, its links, and 404 for anything else.
  app.use('*', async (c, next) => {
    let testId: string | null;
    try {
      const host = requestHost(c);
      testId = host ? await testOfHost(host) : null;
    } catch (e) {
      return guard(() => Promise.reject(e))(c);
    }
    if (!testId) return next();
    const ownTestId = testId;
    return guard(async () => {
      const { method, path } = c.req;
      const reading = method === 'GET' || method === 'HEAD';
      if (reading && path === '/') return viewPage(c, await currentPageOfTest(ownTestId), true);
      if (method === 'POST' && path === '/signup') return signUp(c, await currentPageOfTest(ownTestId), true);
      const link = reading ? path.match(/^\/r\/([^/]{1,64})$/) : null;
      return link ? followLink(c, link[1], ownTestId) : notFound(c);
    }, true)(c);
  });

  const slugPage = (c: Context) => servablePage(c.req.param('slug') ?? '');
  app.get('/p/:slug', guard(async (c) => viewPage(c, await slugPage(c), false)));
  app.get('/r/:messageId', guard((c) => followLink(c, c.req.param('messageId') ?? '', null)));
  app.post('/p/:slug/signup', guard(async (c) => signUp(c, await slugPage(c), false)));
  app.get('/briefs/:token',guard(async c=>{
    const active = c.req.method==='GET'&&!isBot(c.req);
    const html = (await publicBrief(c.req.param('token')??'',active)) ?? (await renderFreeWorkBriefByToken(c.req.param('token')??'', { isBot: !active }));
    return html ? sendHtml(c,html) : notFound(c);
  }));
  app.get('/pay/:token',guard(async c=>{
    const tok = c.req.param('token')??'';
    const url=await paymentUrl(tok);
    if (url) return c.redirect(url,302);
    const invoiceHtml = await renderPublicInvoicePage(tok);
    return invoiceHtml ? sendHtml(c, invoiceHtml) : notFound(c);
  }));
  app.post('/webhooks/stripe',guard(async c=>{
    if(!stripeSecret())return notFound(c);
    if(!(await limiter.hit('stripe',await addressToken(c),WEBHOOK_RULE)).allowed)return c.json({ok:false},429);
    const body=await readBody(c,WEBHOOK_MAX_BYTES);
    if(body===null)return c.json({ok:false},413);
    if(!signedByStripe(body,c.req.header('stripe-signature')??''))return c.json({ok:false},401);
    let input:unknown;
    try{input=JSON.parse(body)}catch{return c.json({ok:false},400)}
    await ingestStripeEvent(input);
    return c.json({ok:true});
  }));
  app.get('/book/:slug',guard(async c=>{
    if(!(await limiter.hit('calendar-read',await addressToken(c),VIEW_RULE)).allowed)return c.text('Try again later.',429);
    // One address, two kinds of host, chosen by whose page the slug is, never by a global switch: a company run that
    // books through the owner's Google account (its page slug), or a company's own booking page (its own slug).
    const slug=c.req.param('slug')??'';
    const html=(await hostsBooking(slug)) ? await bookingForm(slug) : await renderPublicBookingPage(slug);
    return html?sendHtml(c,html):notFound(c);
  }));
  app.post('/book/:slug',guard(async c=>{
    if(c.req.header('sec-fetch-site')==='cross-site')return c.text('Open the calendar page first.',403);
    if(!(await limiter.hit('calendar-write',await addressToken(c),SIGNUP_RULE)).allowed)return c.text('Try again later.',429);
    const body=await readBody(c,SIGNUP_MAX_BYTES);
    if(body===null)return c.text('Too large',413);
    const fields=parseFields(c,body);
    const slug = c.req.param('slug')??'';
    if(!(await hostsBooking(slug))) {
      try {
        const booked = await bookCompanyCall(slug, {
          startIso: String(fields.startIso ?? ''),
          name: String(fields.name ?? 'Guest'),
          email: String(fields.email ?? ''),
          company: fields.company ? String(fields.company) : undefined,
          notes: fields.notes ? String(fields.notes) : undefined,
        });
        if (isJson(c)) return c.json({ ok: true, booking: booked });
        const osHtml = await renderPublicBookingPage(slug, { bookedTime: booked.humanTime });
        return osHtml ? sendHtml(c, osHtml) : c.text('Booked.', 200);
      } catch (e: any) {
        if (isJson(c)) return c.json({ ok: false, error: e?.message || 'Booking failed' }, 400);
        const osHtml = await renderPublicBookingPage(slug, { error: e?.message || 'Could not complete booking.' });
        return osHtml ? sendHtml(c, osHtml, 400) : c.text('Check your details.', 400);
      }
    }
    const email=cleanEmail(fields.email);
    if(!email)return c.text('Check your email address.',400);
    const booked=await bookCall(slug,Number(fields.slot),email);
    return booked?c.text('Booked. Look for the invitation from Google Calendar.'):c.text('That time is unavailable. Reload the booking page to choose another.',409);
  }));
  const calWebhook = guard(async c => {
    if (!calendarReady()) return notFound(c);
    const rate = await limiter.hit('cal-webhook', await addressToken(c), WEBHOOK_RULE);
    if (!rate.allowed) return c.json({ ok: false }, 429);
    const raw = await readBody(c, WEBHOOK_MAX_BYTES);
    if (raw === null) return c.json({ ok: false }, 413);
    if (!signedByCal(raw, c.req.header('x-cal-signature-256') ?? '')) return c.json({ ok: false }, 401);
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return c.json({ ok: false }, 400); }
    await ingestBooking(payload);
    return c.json({ ok: true });
  });
  app.post('/webhooks/cal',calWebhook);
  app.post('/webhooks/calcom',calWebhook);
  app.post('/webhooks/instantly', guard(instantlyWebhook));
  app.route('/', createCompanyOsPublicRoutes({ html: sendHtml, body: readBody, guard }));

  // Used when this app is served on its own (`pivot public`).
  app.notFound((c) => {
    secure(c);
    return notFound(c);
  });
  app.onError((e, c) => {
    log.error('public request failed', { method: c.req.method, error: safeError(e) });
    secure(c);
    return c.text(FAILED, 500);
  });

  return app;
}

/** The public edge with its real dependencies. */
export const publicApp = createPublicApp();
