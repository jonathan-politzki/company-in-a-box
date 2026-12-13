// Apollo: find people who fit an ICP (free, no emails), and reveal the work email of specific people (1 credit an email).
//   People API Search      POST /api/v1/mixed_people/api_search   0 credits: { total_entries, people[] } with last_name_obfuscated, has_email
//   Bulk People Enrichment POST /api/v1/people/bulk_match          10 people a call: { credits_consumed, matches[] } with email, email_status
// Filters go in the query string, arrays as key[]=a&key[]=b; the key in x-api-key. Shapes from the owner's client and its fixtures.
// The search is a read and is retried; a reveal spends credits, is never repeated here, and the caller wraps it in effect()
// (revealEmail in src/tools/people.ts, which stages use instead of this file).

import { config } from '../core/config';
import type { Icp } from '../core/types';
import { bareDomain, arr, call, creditUsdFrom, icpCountries, icpSeniorities, icpSizes, icpTags, icpTitles, ProviderAuthError, str, type PersonFields, type RelaxLevel } from './shared';

export const APOLLO_BASE = 'https://api.apollo.io/api/v1';

/** A person from search. No email: search never returns one. */
export interface ApolloPerson extends PersonFields {
  /** Search hides most of the last name; a reveal returns it. */
  lastName: string | null;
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

/** Apollo would not accept the key: a setting for a person to fix. */
export class ApolloAuthError extends ProviderAuthError {}

export const APOLLO_NO_KEY =
  'APOLLO_API_KEY is not set, so Company in a Box cannot search for people or look up work emails. Put an Apollo API key in .env (Apollo: Settings, Integrations, API keys; the people search needs a master key) and resume.';

export interface ApolloClient {
  /** False when there is no API key. */
  readonly configured: boolean;
  searchPeople(icp: Icp, opts?: { page?: number; perPage?: number; relax?: RelaxLevel }): Promise<{ people: ApolloPerson[]; total: number | null }>;
  /** Costs credits. Reveal only the people a batch needs. */
  reveal(people: RevealRequest[]): Promise<{ people: RevealedPerson[]; creditsUsed: number }>;
}

const LEVELS = ['owner', 'founder', 'c_suite', 'partner', 'vp', 'head', 'director', 'manager', 'senior', 'entry', 'intern'];
const SENIORITY = Object.fromEntries(LEVELS.map((l) => [l, [l]]));

/**
 * The search filter for an ICP. Exported so it can be shown and tested.
 * 0: everything. 1: without the industry and keyword tags. 2: titles, company sizes and locations only.
 */
export function icpToFilter(icp: Icp, relax: RelaxLevel = 0): Record<string, string | boolean | string[]> {
  const filter: Record<string, string | boolean | string[]> = {};
  if(icp.domains?.length)filter.q_organization_domains_list=icp.domains;
  const titles = icpTitles(icp);
  if (titles.length) Object.assign(filter, { person_titles: titles, include_similar_titles: true });
  filter.person_locations = icpCountries(icp);
  const sizes = icpSizes(icp).map(([lo, hi]) => `${lo},${hi}`);
  if (sizes.length) filter.organization_num_employees_ranges = sizes;
  const levels = relax < 2 ? icpSeniorities(icp, SENIORITY) : [];
  if (levels.length) filter.person_seniorities = levels;
  const tags = relax < 1 ? icpTags(icp).slice(0, 12) : [];
  if (tags.length) filter.q_organization_keyword_tags = tags;
  return filter;
}

/** Query string in Apollo's style: arrays as key[]=a&key[]=b. */
export function apolloQuery(params: Record<string, unknown>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    for (const x of Array.isArray(v) ? v : [v]) q.append(Array.isArray(v) ? `${k}[]` : k, String(x));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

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
    domain: str(org.primary_domain) ?? bareDomain(org.website_url),
    linkedinUrl: str(p?.linkedin_url),
    country: str(p?.country),
    hasEmail: typeof p?.has_email === 'boolean' ? p.has_email : null,
    raw: p,
  };
}

const refusal = (pathname: string) => (e: { status: number; body?: string; message?: string }) =>
  e.status === 401
    ? new ApolloAuthError(401, 'Apollo refused the API key (401). APOLLO_API_KEY in .env is wrong, expired or a placeholder. Put a working key there (Apollo: Settings, Integrations, API keys) and resume.')
    : e.status === 403
      ? new ApolloAuthError(403, `Apollo refused this call for the key in APOLLO_API_KEY (403 on ${pathname}). The people search needs a master API key and a plan with API access. Create a master key in Apollo (Settings, Integrations, API keys), put it in .env and resume.`)
      : e.status === 402 || (e.status === 422 && /insufficient credits|credit.?limit/i.test(`${e.body ?? ''} ${e.message ?? ''}`))
        ? new ApolloAuthError(e.status, 'Apollo is out of email reveal credits. Top up your Apollo plan or switch PIVOT_PEOPLE_PROVIDER (e.g. crustdata or apify) and resume.')
        : null;

export function makeApollo(opts: { apiKey?: string; log?: (line: string) => void } = {}): ApolloClient {
  const apiKey = opts.apiKey ?? config.apolloApiKey;
  const log = opts.log ?? (() => {});

  /** `read`: the call changes nothing, so it may be repeated. A reveal may not. */
  async function post(pathname: string, params: Record<string, unknown>, read: boolean, body?: unknown): Promise<any> {
    if (!apiKey) throw new ApolloAuthError(0, APOLLO_NO_KEY);
    const url = `${APOLLO_BASE}${pathname}${apolloQuery(params)}`;
    const headers = { 'x-api-key': apiKey, 'cache-control': 'no-cache' };
    return call('apollo', url, { method: 'POST', headers, body, timeoutMs: 60_000, retries: read ? 2 : 0 }, refusal(pathname));
  }

  return {
    configured: !!apiKey,

    async searchPeople(icp, o = {}) {
      const perPage = Math.min(Math.max(1, o.perPage ?? 50), 100);
      const json = await post('/mixed_people/api_search', { ...icpToFilter(icp, o.relax ?? 0), page: o.page ?? 1, per_page: perPage }, true);
      const total = Number(json?.total_entries ?? json?.pagination?.total_entries);
      return { people: arr(json?.people).map(toPerson).filter((p) => p.id), total: Number.isFinite(total) ? total : null };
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
        const json = await post('/people/bulk_match', { reveal_personal_emails: false, reveal_phone_number: false }, false, { details });
        let withEmail = 0;
        for (const m of arr(json?.matches).filter(Boolean)) {
          const { hasEmail: _h, ...person } = toPerson(m);
          const email = str(m?.email)?.toLowerCase() ?? null;
          const emailStatus = str(m?.email_status);
          if (email) withEmail++;
          // An unverified email is not used: a guess that bounces hurts the sending domain.
          // The raw record is not kept: the result is stored in the effects ledger and should hold no more than is used.
          out.push({ ...person, raw: null, email: email && emailStatus === 'verified' ? email : null, emailStatus });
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
export const apolloCreditUsd = (): number => creditUsdFrom('PIVOT_APOLLO_CREDIT_USD');

export const apollo: ApolloClient = makeApollo();
