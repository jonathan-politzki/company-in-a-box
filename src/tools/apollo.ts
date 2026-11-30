// Apollo: find people who fit an ICP (free, no emails), and reveal the work
// email of specific people (costs Apollo credits, one per email at most).
//
// The key is sent in the x-api-key header and is never printed or logged.
//   People API Search      POST /api/v1/mixed_people/api_search   0 credits, no emails
//   Bulk People Enrichment POST /api/v1/people/bulk_match          up to 10 people a call, 1 credit per email
// Filters go in the query string, arrays as key[]=a&key[]=b.
//
// Shapes checked against the owner's client (platform/marketing/outbound/apollo.mjs
// and its recorded fixtures): search answers { total_entries, people[] } with
// last_name_obfuscated and has_email; bulk_match answers { credits_consumed,
// matches[] } with email and email_status. Not yet run against a live key.
//
// Every call goes through request() in src/http.ts. The search is a read and
// is retried; a reveal spends credits and is never repeated here: the caller
// wraps it in effect() (see revealEmail in src/tools/people.ts). Stages reach
// Apollo through src/tools/people.ts, which picks between it and Crustdata.

import { config } from '../config';
import { HttpError, request } from '../http';
import type { Icp } from '../types';

export const APOLLO_BASE = 'https://api.apollo.io/api/v1';

/** A person from search. No email: search never returns one. */
export interface ApolloPerson {
  id: string;
  firstName: string | null;
  /** Search hides most of the last name; a reveal returns it. */
  lastName: string | null;
  name: string | null;
  title: string | null;
  company: string | null;
  domain: string | null;
  linkedinUrl: string | null;
  country: string | null;
  /** Whether Apollo says it holds an email for this person. null when it does not say. */
  hasEmail: boolean | null;
  raw: unknown;
}

export interface RevealedPerson extends Omit<ApolloPerson, 'hasEmail'> {
  /** The work email, only when Apollo marks it verified. */
  email: string | null;
  emailStatus: string | null;
}

export interface RevealRequest {
  id: string;
  firstName?: string | null;
  company?: string | null;
  domain?: string | null;
}

/**
 * Apollo would not accept the key. This is a setting for a person to fix, not
 * something to try again: stages pause the test with this message.
 */
export class ApolloAuthError extends Error {
  /** The request was refused, so nothing happened and no credit was spent. */
  definite = true;
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const APOLLO_NO_KEY =
  'APOLLO_API_KEY is not set, so Pivot cannot search for people or look up work emails. Put an Apollo API key in .env (Apollo: Settings, Integrations, API keys; the people search needs a master key) and resume.';

export interface ApolloClient {
  /** False when there is no API key. */
  readonly configured: boolean;
  searchPeople(icp: Icp, opts?: { page?: number; perPage?: number; relax?: RelaxLevel }): Promise<{ people: ApolloPerson[]; total: number | null }>;
  /** Costs credits. Reveal only the people a batch needs. */
  reveal(people: RevealRequest[]): Promise<{ people: RevealedPerson[]; creditsUsed: number }>;
}

/**
 * How much of the ICP the search uses.
 * 0: everything. 1: without the industry and keyword tags. 2: titles, company sizes and locations only.
 */
export type RelaxLevel = 0 | 1 | 2;

const list = (xs: unknown): string[] =>
  Array.isArray(xs) ? [...new Set(xs.map((x) => String(x ?? '').trim()).filter(Boolean))] : [];

/** Apollo's seniority values. Anything else the hypothesis wrote is dropped rather than sent. */
const SENIORITIES = new Set(['owner', 'founder', 'c_suite', 'partner', 'vp', 'head', 'director', 'manager', 'senior', 'entry', 'intern']);
const SENIORITY_ALIAS: Record<string, string> = {
  'c-suite': 'c_suite', csuite: 'c_suite', cxo: 'c_suite', executive: 'c_suite', 'vice president': 'vp', 'vice_president': 'vp',
};

/** The search filter for an ICP. Exported so it can be shown and tested. */
export function icpToFilter(icp: Icp, relax: RelaxLevel = 0): Record<string, string | boolean | string[]> {
  const filter: Record<string, string | boolean | string[]> = {};
  const titles = list(icp.titles).slice(0, 20);
  if (titles.length) {
    filter.person_titles = titles;
    filter.include_similar_titles = true;
  }
  const locations = list(icp.locations);
  filter.person_locations = locations.length ? locations : ['United States'];
  const sizes = list(icp.companySizes).filter((s) => /^\d+,\d+$/.test(s));
  if (sizes.length) filter.organization_num_employees_ranges = sizes;
  if (relax < 2) {
    const seniorities = list(icp.seniorities)
      .map((s) => s.toLowerCase().replace(/\s+/g, '_'))
      .map((s) => SENIORITY_ALIAS[s.replace(/_/g, ' ')] ?? SENIORITY_ALIAS[s] ?? s)
      .filter((s) => SENIORITIES.has(s));
    if (seniorities.length) filter.person_seniorities = [...new Set(seniorities)];
  }
  if (relax < 1) {
    const tags = [...new Set([...list(icp.industries), ...list(icp.keywords)].map((t) => t.toLowerCase()))].slice(0, 12);
    if (tags.length) filter.q_organization_keyword_tags = tags;
  }
  return filter;
}

/** Query string in Apollo's style: arrays as key[]=a&key[]=b. */
export function apolloQuery(params: Record<string, unknown>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) for (const x of v) q.append(`${k}[]`, String(x));
    else q.append(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function toPerson(p: any): ApolloPerson {
  const org = p?.organization ?? {};
  const first = str(p?.first_name);
  const last = str(p?.last_name) ?? str(p?.last_name_obfuscated);
  return {
    id: String(p?.id ?? ''),
    firstName: first,
    lastName: last,
    name: str(p?.name) ?? ([first, last].filter(Boolean).join(' ') || null),
    title: str(p?.title),
    company: str(org.name) ?? str(p?.organization_name),
    domain: str(org.primary_domain) ?? str(org.website_url)?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '') ?? null,
    linkedinUrl: str(p?.linkedin_url),
    country: str(p?.country),
    hasEmail: typeof p?.has_email === 'boolean' ? p.has_email : null,
    raw: p,
  };
}

export function makeApollo(opts: { apiKey?: string; log?: (line: string) => void } = {}): ApolloClient {
  const apiKey = opts.apiKey ?? config.apolloApiKey;
  const log = opts.log ?? (() => {});

  async function call(pathname: string, params: Record<string, unknown>, o: { body?: unknown; read: boolean }): Promise<any> {
    if (!apiKey) throw new ApolloAuthError(0, APOLLO_NO_KEY);
    try {
      return await request('apollo', `${APOLLO_BASE}${pathname}${apolloQuery(params)}`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'cache-control': 'no-cache' },
        body: o.body,
        timeoutMs: 60_000,
        // The search is a POST that changes nothing, so it may be repeated. A reveal may not.
        retries: o.read ? 2 : 0,
      });
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
        throw new ApolloAuthError(
          e.status,
          e.status === 401
            ? 'Apollo refused the API key (401). APOLLO_API_KEY in .env is wrong, expired or a placeholder. Put a working key there (Apollo: Settings, Integrations, API keys) and resume.'
            : `Apollo refused this call for the key in APOLLO_API_KEY (403 on ${pathname}). The people search needs a master API key and a plan with API access. Create a master key in Apollo (Settings, Integrations, API keys), put it in .env and resume.`,
        );
      }
      throw e;
    }
  }

  return {
    configured: !!apiKey,

    async searchPeople(icp, o = {}) {
      const perPage = Math.min(Math.max(1, o.perPage ?? 50), 100);
      const json = await call('/mixed_people/api_search', { ...icpToFilter(icp, o.relax ?? 0), page: o.page ?? 1, per_page: perPage }, { read: true });
      const people = (Array.isArray(json?.people) ? json.people : []).map(toPerson).filter((p: ApolloPerson) => p.id);
      const total = Number(json?.total_entries ?? json?.pagination?.total_entries);
      return { people, total: Number.isFinite(total) ? total : null };
    },

    async reveal(people) {
      const out: RevealedPerson[] = [];
      let creditsUsed = 0;
      for (let i = 0; i < people.length; i += 10) {
        const details = people.slice(i, i + 10).map((p) => ({
          id: p.id,
          ...(p.firstName ? { first_name: p.firstName } : {}),
          ...(p.company ? { organization_name: p.company } : {}),
          ...(p.domain ? { domain: p.domain } : {}),
        }));
        // Work emails only: never personal emails, never phone numbers.
        const json = await call('/people/bulk_match', { reveal_personal_emails: false, reveal_phone_number: false }, { body: { details }, read: false });
        const matches: any[] = (Array.isArray(json?.matches) ? json.matches : []).filter(Boolean);
        let withEmail = 0;
        for (const m of matches) {
          const person = toPerson(m);
          const email = str(m?.email)?.toLowerCase() ?? null;
          const emailStatus = str(m?.email_status);
          if (email) withEmail++;
          const { hasEmail: _hasEmail, raw: _raw, ...rest } = person;
          // An email Apollo has not verified is not used: a guess that bounces hurts the sending domain.
          // The raw record is not kept: the result is stored in the effects ledger and should hold no more than is used.
          out.push({ ...rest, raw: null, email: email && emailStatus === 'verified' ? email : null, emailStatus });
        }
        const reported = Number(json?.credits_consumed);
        creditsUsed += Number.isFinite(reported) ? reported : withEmail;
      }
      log(`Apollo reveal: ${people.length} asked for, ${out.filter((p) => p.email).length} verified work emails, ${creditsUsed} credits used`);
      return { people: out, creditsUsed };
    },
  };
}

/** What one Apollo credit costs in dollars, when the owner has said (PIVOT_APOLLO_CREDIT_USD). 0: credits are logged but not priced. */
export function apolloCreditUsd(): number {
  const v = Number(process.env.PIVOT_APOLLO_CREDIT_USD);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

export const apollo: ApolloClient = makeApollo();
