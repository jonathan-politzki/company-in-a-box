// Crustdata: find people who fit an ICP, and get the verified business email
// of specific people. Both spend Crustdata credits, so both are bounded and
// logged, and the email lookup goes through effect() in src/tools/people.ts.
//
// Every call is a POST with a JSON body to https://api.crustdata.com, with the
// key as a Bearer token and the version header. The key is read from
// CRUSTDATA_API_KEY and is never printed or logged.
//
//   People search    POST /person/search           0.23 credits a person returned
//       0.03 base + 0.1 for filtering on the current role + 0.1 for receiving it.
//       A search that returns nobody costs nothing. At most 5 calls a minute.
//   Contact enrich   POST /person/contact/enrich   1.5 credits a verified email
//       1 for the business email + 0.5 for `verified: true`, which re-checks the
//       address when asked. Nothing when no address survives the check.
//       At most 15 calls a minute.
//
// Checked against Crustdata's reference (docs.crustdata.com, API version
// 2025-11-01) and with live calls on 2026-11-29: the request shapes below were
// accepted, the answers had the fields read here, and the X-Credits-Used header
// said 0.23 a person for this search and 1.5 for each of two email lookups.
// request() in src/http.ts does not hand back response headers, so the credits
// reported here are worked out from that price list, not read from the header.
//
// A refused key (401), an empty balance (402) and an endpoint the plan lacks
// (403) are settings for a person to fix: they raise CrustdataAuthError, which
// stages turn into a pause with the reason.

import { HttpError, request } from '../http';
import type { Icp } from '../types';

export const CRUSTDATA_BASE = 'https://api.crustdata.com';
export const CRUSTDATA_VERSION = '2025-11-01';

/** Credits, from Crustdata's price list and this account's GET /account/endpoints (2026-11-29). */
export const CRUSTDATA_PRICE = {
  /** Per person a search returns: base, plus the experience group once as a filter and once in the answer. */
  searchPerResult: 0.23,
  /** Per person for whom a verified business email comes back. */
  verifiedEmail: 1.5,
} as const;

/** The most people one search call may return, so one call can cost at most 11.5 credits. */
export const CRUSTDATA_MAX_PER_PAGE = 50;
/** The furthest page a search will walk to. */
const MAX_PAGE = 20;
/** The most known people left out of a search by id. */
const MAX_EXCLUDE = 2000;

export type RelaxLevel = 0 | 1 | 2;

/** A person from search. No email: search never returns one. */
export interface CrustdataPerson {
  /** crustdata_person_id, as text. */
  id: string;
  name: string | null;
  /** The first word of the name. This plan's search does not return first and last names apart. */
  firstName: string | null;
  title: string | null;
  company: string | null;
  domain: string | null;
  linkedinUrl: string | null;
  country: string | null;
  raw: unknown;
}

export interface CrustdataSearchResult {
  people: CrustdataPerson[];
  /** How many people fit the filter, by Crustdata's count. */
  total: number;
  /** Whether there is a page after this one. */
  more: boolean;
  creditsUsed: number;
}

export interface CrustdataEmailResult {
  /** A business email Crustdata confirmed as deliverable just now, or null. */
  email: string | null;
  /** Crustdata's status for the address used, or why there is none. */
  status: string;
  creditsUsed: number;
}

export interface CrustdataClient {
  /** False when there is no API key. */
  readonly configured: boolean;
  /**
   * Costs credits: 0.23 a person returned. `exclude` is ids already known, left
   * out by the filter so that they are not paid for again.
   */
  searchPeople(icp: Icp, opts?: { page?: number; perPage?: number; relax?: RelaxLevel; exclude?: string[] }): Promise<CrustdataSearchResult>;
  /** Costs credits: 1.5 when a verified email is found, nothing otherwise. Never repeated here: the caller wraps it in effect(). */
  revealEmail(person: { id: string | null; linkedinUrl?: string | null; domain?: string | null }): Promise<CrustdataEmailResult>;
}

/**
 * Crustdata would not serve the call for this key: it was refused, the balance
 * is empty, or the plan lacks the endpoint. A person fixes it; stages pause
 * with this message. Nothing happened and no credit was spent.
 */
export class CrustdataAuthError extends Error {
  definite = true;
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CrustdataAuthError';
  }
}

export const CRUSTDATA_NO_KEY =
  'CRUSTDATA_API_KEY is not set, so Pivot cannot search for people or look up work emails on Crustdata. Put a Crustdata API key in .env (app.crustdata.com, API keys) and resume.';

// ---------- the filter ----------

type Condition = { field: string; type: string; value: unknown };
type Group = { op: 'and' | 'or'; conditions: Filter[] };
export type Filter = Condition | Group;

const CUR = 'experience.employment_details.current';
const cond = (field: string, type: string, value: unknown): Condition => ({ field, type, value });
const anyOf = (conditions: Filter[]): Filter => (conditions.length === 1 ? conditions[0] : { op: 'or', conditions });

const list = (xs: unknown): string[] =>
  Array.isArray(xs) ? [...new Set(xs.map((x) => String(x ?? '').trim()).filter(Boolean))] : [];

/**
 * Crustdata's seniority levels are a closed list; any other value is a 400.
 * What a hypothesis writes ("vp", "founder") is mapped onto it, and anything
 * that does not map is dropped rather than sent.
 */
const SENIORITY: Record<string, string[]> = {
  owner: ['Owner / Partner'],
  partner: ['Owner / Partner'],
  founder: ['Owner / Partner', 'CXO'],
  c_suite: ['CXO'],
  cxo: ['CXO'],
  executive: ['CXO'],
  vp: ['Vice President'],
  vice_president: ['Vice President'],
  head: ['Director', 'Vice President'],
  director: ['Director'],
  manager: ['Experienced Manager', 'Entry Level Manager'],
  senior: ['Senior'],
  entry: ['Entry Level'],
  intern: ['In Training'],
};

/** Person location wants the full country name. */
const COUNTRY: Record<string, string> = {
  us: 'United States',
  usa: 'United States',
  'u.s.': 'United States',
  'u.s.a.': 'United States',
  'united states of america': 'United States',
  uk: 'United Kingdom',
  'u.k.': 'United Kingdom',
  'great britain': 'United Kingdom',
};

/** Industry labels are LinkedIn's ("Software Development"), so the commonest shorthand is put in their words. */
const TAG: Record<string, string> = { saas: 'software', 'b2b saas': 'software', 'b2b software': 'software' };

/**
 * The search filter for an ICP. Exported so it can be shown and tested.
 * 0: everything. 1: without the industry and keyword tags. 2: titles, company sizes and locations only.
 * Every level asks for people Crustdata holds a business email for, since a prospect without one cannot be written to.
 */
export function icpToFilter(icp: Icp, relax: RelaxLevel = 0, exclude: string[] = []): Filter {
  const all: Filter[] = [];

  // A title matches as a phrase inside the current title: "head of support" finds "Global Head of Support".
  const titles = list(icp.titles).slice(0, 20);
  if (titles.length) all.push(anyOf(titles.map((t) => cond(`${CUR}.title`, '[.]', t))));

  // Company sizes, each "min,max". The conditions of one range sit in one `and`, which Crustdata reads as the same role.
  const sizes = list(icp.companySizes)
    .map((s) => /^(\d+),(\d+)$/.exec(s))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => [Number(m[1]), Number(m[2])] as const)
    .filter(([lo, hi]) => hi >= lo);
  if (sizes.length) {
    all.push(anyOf(sizes.map(([lo, hi]) => ({ op: 'and', conditions: [cond(`${CUR}.company_headcount_latest`, '=>', lo), cond(`${CUR}.company_headcount_latest`, '=<', hi)] }))));
  }

  const countries = [...new Set(list(icp.locations).map((l) => COUNTRY[l.toLowerCase()] ?? l))];
  all.push(cond('basic_profile.location.country', 'in', countries.length ? countries : ['United States']));

  if (relax < 2) {
    const levels = [
      ...new Set(
        list(icp.seniorities)
          .map((s) => s.toLowerCase().replace(/[\s-]+/g, '_'))
          .flatMap((s) => SENIORITY[s] ?? []),
      ),
    ];
    if (levels.length) all.push(cond(`${CUR}.seniority_level`, 'in', levels));
  }

  if (relax < 1) {
    // The tags are free words, so each is matched as words in the employer's industries, the role's description or the headline.
    const tags = [...new Set([...list(icp.industries), ...list(icp.keywords)].map((t) => t.toLowerCase()).map((t) => TAG[t] ?? t))].slice(0, 8);
    if (tags.length) {
      all.push(anyOf(tags.flatMap((t) => [`${CUR}.company_industries`, `${CUR}.description`, 'basic_profile.headline'].map((field) => cond(field, '(.)', t)))));
    }
  }

  all.push(cond('contact.has_business_email', '=', true));

  const known = [...new Set(exclude.filter((id) => /^\d+$/.test(id)).map(Number))].slice(0, MAX_EXCLUDE);
  if (known.length) all.push(cond('crustdata_person_id', 'not_in', known));

  return { op: 'and', conditions: all };
}

// ---------- reading answers ----------

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const bareDomain = (v: unknown): string | null =>
  str(v)
    ?.replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[/?#].*$/, '')
    .toLowerCase() || null;

/** The first word of a name, when it is a plain word. Not a guess at anything the provider did not say. */
function firstWord(name: string | null): string | null {
  const w = name?.split(/\s+/)[0] ?? '';
  return /^\p{L}[\p{L}'-]*$/u.test(w) && w.length > 1 ? w : null;
}

/** One profile from /person/search. Exported for tests. */
export function toPerson(p: any): CrustdataPerson {
  const basic = p?.basic_profile ?? {};
  const current: any[] = Array.isArray(p?.experience?.employment_details?.current) ? p.experience.employment_details.current : [];
  // A person can hold several current roles; exactly one is marked as the main one.
  const role = current.find((r) => r?.is_default) ?? current[0] ?? {};
  const name = str(basic.name);
  return {
    id: p?.crustdata_person_id === undefined || p?.crustdata_person_id === null ? '' : String(p.crustdata_person_id),
    name,
    firstName: firstWord(name),
    title: str(role.title) ?? str(basic.current_title),
    company: str(role.name),
    domain: bareDomain(role.company_website),
    linkedinUrl: str(p?.social_handles?.professional_network_identifier?.profile_url),
    country: str(basic.location?.country),
    raw: p,
  };
}

/** Mail services anyone can sign up to: an address there is not a business email, whatever list it came in. */
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com']);

/**
 * The address to use from a contact enrich answer: only one Crustdata marks
 * `deliverable` (the mailbox was confirmed). `catch_all`, `unknown` and
 * `invalid` are never used. With several, the one at the employer's domain wins.
 */
export function pickEmail(emails: unknown, domain: string | null): { email: string | null; status: string } {
  const rows = (Array.isArray(emails) ? emails : [])
    .map((e: any) => ({ email: str(e?.email)?.toLowerCase() ?? null, status: str(e?.status)?.toLowerCase() ?? 'unknown' }))
    .filter((e): e is { email: string; status: string } => !!e.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e.email));
  if (!rows.length) return { email: null, status: 'no business email found' };
  const good = rows.filter((e) => e.status === 'deliverable' && !FREE_MAIL.has(e.email.split('@')[1]));
  if (!good.length) return { email: null, status: `not verified (${[...new Set(rows.map((e) => e.status))].join(', ')})` };
  const d = domain?.toLowerCase();
  const atEmployer = d ? good.find((e) => e.email.endsWith(`@${d}`) || e.email.endsWith(`.${d}`)) : undefined;
  return { email: (atEmployer ?? good[0]).email, status: 'deliverable' };
}

// ---------- the client ----------

const SEARCH_FIELDS = [
  'crustdata_person_id',
  'basic_profile.name',
  'basic_profile.current_title',
  'basic_profile.location.country',
  'social_handles.professional_network_identifier.profile_url',
  'contact.has_business_email',
  `${CUR}.title`,
  `${CUR}.name`,
  `${CUR}.company_website`,
  `${CUR}.is_default`,
  `${CUR}.seniority_level`,
  `${CUR}.company_headcount_latest`,
  `${CUR}.business_email_verified`,
];

const round = (n: number) => Math.round(n * 100) / 100;

function refusal(e: HttpError, pathname: string): CrustdataAuthError | null {
  if (e.status === 401) {
    return new CrustdataAuthError(401, 'Crustdata refused the API key (401). CRUSTDATA_API_KEY in .env is wrong, expired or a placeholder. Put a working key there (app.crustdata.com, API keys) and resume.');
  }
  if (e.status === 402) {
    return new CrustdataAuthError(402, `Crustdata has no credits left for the key in CRUSTDATA_API_KEY (402 on ${pathname}). Add credits at app.crustdata.com, or set another people provider, and resume.`);
  }
  if (e.status === 403) {
    return new CrustdataAuthError(403, `Crustdata refused ${pathname} for the key in CRUSTDATA_API_KEY (403): this endpoint is not enabled on the plan. Ask Crustdata to enable it (app.crustdata.com), or set another people provider, and resume.`);
  }
  return null;
}

export function makeCrustdata(opts: { apiKey?: string; log?: (line: string) => void } = {}): CrustdataClient {
  // Read when used, not when this file loads, so the key is whatever the environment holds by then.
  const key = () => opts.apiKey ?? process.env.CRUSTDATA_API_KEY?.trim() ?? '';
  const log = opts.log ?? (() => {});

  // Crustdata pages with a cursor, the contract with a page number: the cursor
  // that opens each page is remembered per search, in this process.
  const cursors = new Map<string, Map<number, string | null>>();

  async function call(pathname: string, body: unknown, o: { read: boolean; timeoutMs: number }): Promise<any> {
    const apiKey = key();
    if (!apiKey) throw new CrustdataAuthError(0, CRUSTDATA_NO_KEY);
    try {
      return await request('crustdata', `${CRUSTDATA_BASE}${pathname}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'x-api-version': CRUSTDATA_VERSION },
        body,
        timeoutMs: o.timeoutMs,
        // The search is a POST that changes nothing, so it may be repeated. An email lookup spends credits and may not.
        retries: o.read ? 2 : 0,
      });
    } catch (e) {
      const refused = e instanceof HttpError ? refusal(e, pathname) : null;
      if (refused) throw refused;
      throw e;
    }
  }

  async function page(filters: Filter, n: number, perPage: number, idsOnly: boolean): Promise<{ profiles: any[]; total: number; more: boolean }> {
    const search = JSON.stringify(filters);
    if (!cursors.has(search)) {
      if (cursors.size >= 50) cursors.clear();
      cursors.set(search, new Map());
    }
    const known = cursors.get(search)!;
    if (n > 1 && !known.has(n)) {
      // The page before was not read in this process. Read it for its cursor, asking for ids only (0.13 credits a person).
      const before = await page(filters, n - 1, perPage, true);
      if (!before.more) return { profiles: [], total: before.total, more: false };
    }
    const cursor = n > 1 ? known.get(n) : undefined;
    if (n > 1 && !cursor) return { profiles: [], total: 0, more: false };

    const json = await call(
      '/person/search',
      {
        filters,
        // A fixed order, so that pages do not overlap.
        sorts: [{ field: 'crustdata_person_id', order: 'asc' }],
        fields: idsOnly ? ['crustdata_person_id'] : SEARCH_FIELDS,
        limit: perPage,
        ...(cursor ? { cursor } : {}),
      },
      { read: true, timeoutMs: 60_000 },
    );
    const profiles: any[] = Array.isArray(json?.profiles) ? json.profiles : [];
    const next = profiles.length ? str(json?.next_cursor) : null;
    known.set(n + 1, next);
    const total = Number(json?.total_count);
    return { profiles, total: Number.isFinite(total) ? total : profiles.length, more: !!next };
  }

  return {
    get configured() {
      return !!key();
    },

    async searchPeople(icp, o = {}) {
      const perPage = Math.min(Math.max(1, Math.floor(o.perPage ?? 25)), CRUSTDATA_MAX_PER_PAGE);
      const n = Math.max(1, Math.floor(o.page ?? 1));
      if (n > MAX_PAGE) return { people: [], total: 0, more: false, creditsUsed: 0 };
      const res = await page(icpToFilter(icp, o.relax ?? 0, o.exclude ?? []), n, perPage, false);
      const people = res.profiles.map(toPerson).filter((p) => p.id);
      const creditsUsed = round(res.profiles.length * CRUSTDATA_PRICE.searchPerResult);
      log(`Crustdata people search, page ${n}: ${res.profiles.length} of ${res.total} people returned (asked for up to ${perPage}), about ${creditsUsed} credits`);
      return { people, total: res.total, more: res.more, creditsUsed };
    },

    async revealEmail(person) {
      const byId = person.id && /^\d+$/.test(person.id) ? { crustdata_person_ids: [Number(person.id)] } : null;
      const byUrl = !byId && person.linkedinUrl && /linkedin\.com\/in\//i.test(person.linkedinUrl) ? { professional_network_profile_urls: [person.linkedinUrl] } : null;
      const who = byId ?? byUrl;
      if (!who) return { email: null, status: 'no Crustdata id or profile address to look up', creditsUsed: 0 };
      // Business emails only: never personal emails, never phone numbers. `verified` has Crustdata re-check the address now.
      const json = await call('/person/contact/enrich', { ...who, fields: ['contact.business_emails'], verified: true }, { read: false, timeoutMs: 90_000 });
      const match = (Array.isArray(json) ? json : [])[0]?.matches?.[0];
      const emails = match?.person_data?.contact?.business_emails;
      const picked = pickEmail(emails, person.domain ?? null);
      // Billed when at least one verified business email comes back, whether or not it is one Pivot will use.
      const creditsUsed = Array.isArray(emails) && emails.length ? CRUSTDATA_PRICE.verifiedEmail : 0;
      log(`Crustdata email lookup: ${picked.email ? 'a verified business email' : picked.status}, about ${creditsUsed} credits`);
      return { ...picked, creditsUsed };
    },
  };
}

/** What one Crustdata credit costs in dollars, when the owner has said (PIVOT_CRUSTDATA_CREDIT_USD). 0: credits are logged but not priced. */
export function crustdataCreditUsd(): number {
  const v = Number(process.env.PIVOT_CRUSTDATA_CREDIT_USD);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

export const crustdata: CrustdataClient = makeCrustdata();
