// Crustdata: find people who fit an ICP, and get the verified business email of specific people. Both spend credits.
// POST https://api.crustdata.com with the key as a Bearer token and the version header. Prices (docs.crustdata.com, API 2025-11-01,
// and the X-Credits-Used header on live calls of 2026-11-29):
//   People search   POST /person/search          0.23 a person returned (0.03 base + 0.1 current-role filter + 0.1 to receive it);
//                                                 nothing when nobody comes back. At most 5 calls a minute.
//   Contact enrich  POST /person/contact/enrich  1.5 a verified email (1 business email + 0.5 `verified: true`, which re-checks it);
//                                                 nothing when no address survives. At most 15 calls a minute.
// request() does not hand back headers, so credits are worked out from this price list. A refused key (401), an empty
// balance (402) and an endpoint the plan lacks (403) raise CrustdataAuthError. The email lookup goes through effect() in people.ts.

import { HttpError } from '../core/http';
import type { Icp } from '../core/types';
import { arr, bareDomain, call, creditUsdFrom, EMAIL, FREE_MAIL, icpCountries, icpSeniorities, icpSizes, icpTags, icpTitles, list, ProviderAuthError, str, type PersonFields, type RelaxLevel } from './shared';

export const CRUSTDATA_BASE = 'https://api.crustdata.com';
export const CRUSTDATA_VERSION = '2025-11-01';
export const CRUSTDATA_PRICE = { searchPerResult: 0.23, verifiedEmail: 1.5 } as const;
/** The most people one search call may return, so one call can cost at most 11.5 credits. */
export const CRUSTDATA_MAX_PER_PAGE = 50;
const MAX_PAGE = 20;
/** The most known people left out of a search by id. */
const MAX_EXCLUDE = 2000;

/** A person from search. No email: search never returns one. `firstName` is the first word of the name. */
export interface CrustdataPerson extends PersonFields {
  raw: unknown;
}

export interface CrustdataSearchResult {
  people: CrustdataPerson[];
  /** How many people fit the filter, by Crustdata's count. */
  total: number;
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
  readonly configured: boolean;
  /** Costs 0.23 credits a person returned. `exclude`: ids already known, left out by the filter so they are not paid for again. */
  searchPeople(icp: Icp, opts?: { page?: number; perPage?: number; relax?: RelaxLevel; exclude?: string[] }): Promise<CrustdataSearchResult>;
  /** Costs 1.5 credits when a verified email is found. Never repeated here: the caller wraps it in effect(). */
  revealEmail(person: { id: string | null; linkedinUrl?: string | null; domain?: string | null }): Promise<CrustdataEmailResult>;
}

/** Crustdata refused the key, the balance is empty, or the plan lacks the endpoint. */
export class CrustdataAuthError extends ProviderAuthError {}

export const CRUSTDATA_NO_KEY =
  'CRUSTDATA_API_KEY is not set, so Company in a Box cannot search for people or look up work emails on Crustdata. Put a Crustdata API key in .env (app.crustdata.com, API keys) and resume.';

// ---------- the filter ----------

type Condition = { field: string; type: string; value: unknown };
export type Filter = Condition | { op: 'and' | 'or'; conditions: Filter[] };

const CUR = 'experience.employment_details.current';
const cond = (field: string, type: string, value: unknown): Condition => ({ field, type, value });
const anyOf = (conditions: Filter[]): Filter => (conditions.length === 1 ? conditions[0] : { op: 'or', conditions });

/** Crustdata's seniority levels; any other value is a 400. */
const SENIORITY: Record<string, string[]> = {
  owner: ['Owner / Partner'], partner: ['Owner / Partner'], founder: ['Owner / Partner', 'CXO'], c_suite: ['CXO'], vp: ['Vice President'],
  head: ['Director', 'Vice President'], director: ['Director'], manager: ['Experienced Manager', 'Entry Level Manager'], senior: ['Senior'],
  entry: ['Entry Level'], intern: ['In Training'],
};
/** Industry labels are LinkedIn's ("Software Development"), so the commonest shorthand is put in their words. */
const TAG: Record<string, string> = { saas: 'software', 'b2b saas': 'software', 'b2b software': 'software' };

/**
 * The search filter for an ICP. Exported so it can be shown and tested.
 * 0: everything, and the employer's own industry must be one of the ICP's. 1: an industry or keyword of the ICP
 * anywhere on the profile, which is loose (a keyword such as "operations" is in most headlines). 2: titles, company
 * sizes and locations only. Whatever the level, the fit check (src/market/fit.ts) judges each person afterwards.
 * Every level asks for people Crustdata holds a business email for: a prospect without one cannot be written to.
 */
export function icpToFilter(icp: Icp, relax: RelaxLevel = 0, exclude: string[] = []): Filter {
  const all: Filter[] = [];
  // A title matches as a phrase inside the current title: "head of support" finds "Global Head of Support".
  const titles = icpTitles(icp);
  if (titles.length) all.push(anyOf(titles.map((t) => cond(`${CUR}.title`, '[.]', t))));
  // The conditions of one size range sit in one `and`, which Crustdata reads as the same role.
  const sizes = icpSizes(icp).map(([lo, hi]): Filter => ({ op: 'and', conditions: [cond(`${CUR}.company_headcount_latest`, '=>', lo), cond(`${CUR}.company_headcount_latest`, '=<', hi)] }));
  if (sizes.length) all.push(anyOf(sizes));
  all.push(cond('basic_profile.location.country', 'in', icpCountries(icp)));
  const levels = relax < 2 ? icpSeniorities(icp, SENIORITY) : [];
  if (levels.length) all.push(cond(`${CUR}.seniority_level`, 'in', levels));
  const inWords = (t: string) => TAG[t] ?? t;
  const industries = [...new Set(list(icp.industries).map((t) => inWords(t.toLowerCase())))].slice(0, 8);
  if (relax === 0 && industries.length) {
    // The kind of company is a fact about the employer: a word in a person's headline does not make a distributor.
    all.push(anyOf(industries.map((t) => cond(`${CUR}.company_industries`, '(.)', t))));
  } else if (relax < 2) {
    // Each tag is matched as words in the employer's industries, the role's description or the headline.
    const tags = [...new Set(icpTags(icp).map(inWords))].slice(0, 8);
    const tagFields = [`${CUR}.company_industries`, `${CUR}.description`, 'basic_profile.headline'];
    if (tags.length) all.push(anyOf(tags.flatMap((t) => tagFields.map((field) => cond(field, '(.)', t)))));
  }
  all.push(cond('contact.has_business_email', '=', true));
  const known = [...new Set(exclude.filter((id) => /^\d+$/.test(id)).map(Number))].slice(0, MAX_EXCLUDE);
  if (known.length) all.push(cond('crustdata_person_id', 'not_in', known));
  return { op: 'and', conditions: all };
}

// ---------- reading answers ----------

/** The first word of a name, when it is a plain word. Not a guess at anything the provider did not say. */
function firstWord(name: string | null): string | null {
  const w = name?.split(/\s+/)[0] ?? '';
  return /^\p{L}[\p{L}'-]*$/u.test(w) && w.length > 1 ? w : null;
}

/** One profile from /person/search. Exported for tests. */
export function toPerson(p: any): CrustdataPerson {
  const basic = p?.basic_profile ?? {};
  const current = arr(p?.experience?.employment_details?.current);
  // A person can hold several current roles; exactly one is marked as the main one.
  const role = current.find((r) => r?.is_default) ?? current[0] ?? {};
  const name = str(basic.name);
  return {
    id: p?.crustdata_person_id == null ? '' : String(p.crustdata_person_id),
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

/**
 * The address to use from a contact enrich answer: only one marked `deliverable` (the mailbox was confirmed), never
 * `catch_all`, `unknown` or `invalid`, never a free mail service. With several, the one at the employer's domain wins.
 */
export function pickEmail(emails: unknown, domain: string | null): { email: string | null; status: string } {
  const rows = arr(emails)
    .map((e) => ({ email: str(e?.email)?.toLowerCase() ?? '', status: str(e?.status)?.toLowerCase() ?? 'unknown' }))
    .filter((e) => EMAIL.test(e.email));
  if (!rows.length) return { email: null, status: 'no business email found' };
  const good = rows.filter((e) => e.status === 'deliverable' && !FREE_MAIL.has(e.email.split('@')[1]));
  if (!good.length) return { email: null, status: `not verified (${[...new Set(rows.map((e) => e.status))].join(', ')})` };
  const d = domain?.toLowerCase();
  const atEmployer = d ? good.find((e) => e.email.endsWith(`@${d}`) || e.email.endsWith(`.${d}`)) : undefined;
  return { email: (atEmployer ?? good[0]).email, status: 'deliverable' };
}

// ---------- the client ----------

const SEARCH_FIELDS = [
  'crustdata_person_id', 'basic_profile.name', 'basic_profile.current_title', 'basic_profile.location.country',
  'social_handles.professional_network_identifier.profile_url', 'contact.has_business_email',
  // What the employer is and what the role covers: the facts the fit check judges a person on (src/market/fit.ts).
  'basic_profile.headline',
  ...['title', 'name', 'company_website', 'is_default', 'seniority_level', 'company_headcount_latest', 'business_email_verified', 'company_industries', 'description'].map((f) => `${CUR}.${f}`),
];

const refusal = (pathname: string) => (e: HttpError) => {
  const message: Record<number, string> = {
    401: 'Crustdata refused the API key (401). CRUSTDATA_API_KEY in .env is wrong, expired or a placeholder. Put a working key there (app.crustdata.com, API keys) and resume.',
    402: `Crustdata has no credits left for the key in CRUSTDATA_API_KEY (402 on ${pathname}). Add credits at app.crustdata.com, or set another people provider, and resume.`,
    403: `Crustdata refused ${pathname} for the key in CRUSTDATA_API_KEY (403): this endpoint is not enabled on the plan. Ask Crustdata to enable it (app.crustdata.com), or set another people provider, and resume.`,
  };
  return message[e.status] ? new CrustdataAuthError(e.status, message[e.status]) : null;
};

export function makeCrustdata(opts: { apiKey?: string; log?: (line: string) => void } = {}): CrustdataClient {
  // Read when used, not when this file loads, so the key is whatever the environment holds by then.
  const key = () => opts.apiKey ?? process.env.CRUSTDATA_API_KEY?.trim() ?? '';
  const log = opts.log ?? (() => {});
  // Crustdata pages with a cursor, the contract with a page number: the cursor that opens each page is kept per search, in this process.
  const cursors = new Map<string, Map<number, string | null>>();

  async function post(pathname: string, body: unknown, read: boolean, timeoutMs: number): Promise<any> {
    const apiKey = key();
    if (!apiKey) throw new CrustdataAuthError(0, CRUSTDATA_NO_KEY);
    const headers = { authorization: `Bearer ${apiKey}`, 'x-api-version': CRUSTDATA_VERSION };
    // The search changes nothing, so it may be repeated. An email lookup spends credits and may not.
    return call('crustdata', `${CRUSTDATA_BASE}${pathname}`, { method: 'POST', headers, body, timeoutMs, retries: read ? 2 : 0 }, refusal(pathname));
  }

  async function page(filters: Filter, n: number, perPage: number, idsOnly: boolean): Promise<{ profiles: any[]; total: number; more: boolean }> {
    const search = JSON.stringify(filters);
    if (!cursors.has(search)) {
      if (cursors.size >= 50) cursors.clear();
      cursors.set(search, new Map());
    }
    const known = cursors.get(search)!;
    if (n > 1 && !known.has(n)) {
      // The page before was not read in this process: read it for its cursor, ids only (0.13 credits a person).
      const before = await page(filters, n - 1, perPage, true);
      if (!before.more) return { profiles: [], total: before.total, more: false };
    }
    const cursor = n > 1 ? known.get(n) : undefined;
    if (n > 1 && !cursor) return { profiles: [], total: 0, more: false };
    // A fixed order, so that pages do not overlap.
    const sorts = [{ field: 'crustdata_person_id', order: 'asc' }];
    const fields = idsOnly ? ['crustdata_person_id'] : SEARCH_FIELDS;
    const json = await post('/person/search', { filters, sorts, fields, limit: perPage, ...(cursor ? { cursor } : {}) }, true, 60_000);
    const profiles = arr(json?.profiles);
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
      const creditsUsed = Math.round(res.profiles.length * CRUSTDATA_PRICE.searchPerResult * 100) / 100;
      log(`Crustdata people search, page ${n}: ${res.profiles.length} of ${res.total} people returned (asked for up to ${perPage}), about ${creditsUsed} credits`);
      return { people: res.profiles.map(toPerson).filter((p) => p.id), total: res.total, more: res.more, creditsUsed };
    },

    async revealEmail(person) {
      const byId = person.id && /^\d+$/.test(person.id) ? { crustdata_person_ids: [Number(person.id)] } : null;
      const byUrl = person.linkedinUrl && /linkedin\.com\/in\//i.test(person.linkedinUrl) ? { professional_network_profile_urls: [person.linkedinUrl] } : null;
      const who = byId ?? byUrl;
      if (!who) return { email: null, status: 'no Crustdata id or profile address to look up', creditsUsed: 0 };
      // Business emails only: never personal emails, never phone numbers. `verified` has Crustdata re-check the address now.
      const json = await post('/person/contact/enrich', { ...who, fields: ['contact.business_emails'], verified: true }, false, 90_000);
      const emails = arr(json)[0]?.matches?.[0]?.person_data?.contact?.business_emails;
      const picked = pickEmail(emails, person.domain ?? null);
      // Billed when any verified business email comes back, whether or not it is one Company in a Box will use.
      const creditsUsed = arr(emails).length ? CRUSTDATA_PRICE.verifiedEmail : 0;
      log(`Crustdata email lookup: ${picked.email ? 'a verified business email' : picked.status}, about ${creditsUsed} credits`);
      return { ...picked, creditsUsed };
    },
  };
}

/** What one Crustdata credit costs in dollars, when the owner has said (PIVOT_CRUSTDATA_CREDIT_USD). 0: credits are logged but not priced. */
export const crustdataCreditUsd = (): number => creditUsdFrom('PIVOT_CRUSTDATA_CREDIT_USD');

export const crustdata: CrustdataClient = makeCrustdata();
