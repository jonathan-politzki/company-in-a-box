// Apify: find people who fit an ICP together with their verified work email,
// by running one actor from Apify's store. No login or cookie of the owner's
// is used anywhere: the actor reads its vendor's own contact database.
//
// The actor is pipelinelabs/lead-scraper-apollo-zoominfo-lusha-ppe ("B2B Lead
// Search"). Chosen from the store's API (GET /v2/store, GET /v2/acts/<actor>)
// on 2026-11-29 over the other lead finders because it is the only one that
//   - takes a result count as low as 1 (peakydev, olympus and braveleads start at 100),
//   - filters on, and returns, an email status (b2bsearch says its emails are
//     "on record, not verified"; microworlds returns no status field),
//   - pages by an explicit offset without keeping a cursor on its side, so the
//     same call always means the same people (customOffset + dontSaveProgress),
//   - has a count-only mode that charges for no lead,
//   - and is the cheapest a lead: 0.001 US dollars, plus 0.00001 a run.
// 214,948 public runs in the 30 days before, 99.9% succeeded; its store rating
// is 2.9 of 5 over 89 reviews, the weakest thing about it.
//
// SEARCH AND EMAIL ARRIVE TOGETHER, AND THE SEARCH IS WHAT COSTS MONEY. Every
// lead the actor returns is charged, and each already carries its email and
// the vendor's status for it. So unlike Apollo there is no free search, and
// there is no later email lookup to pay for: the email is held aside with the
// person and handed over, at no further charge, when outreach asks for it
// (revealEmail in src/tools/people.ts).
//
// One call is one run: POST /v2/acts/<actor>/run-sync-get-dataset-items, which
// waits for the run and answers with its dataset items. The token goes in the
// Authorization header, never in the address, and is never printed or logged.
//
// Checked with live runs on 2026-11-29 (Free plan): a count-only run answered
// [{ count, filters, notCharged, generatedAt }] and was charged the run fee
// alone; two runs of 5 leads at offsets 0 and 5 returned 10 different people,
// every one with emailStatus "deliverable", and each run was charged
// { "apify-actor-start": 1, "lead-returned": 5 } = 0.00501 US dollars. Apify
// refuses a maxTotalChargeUsd under 0.00101 for this actor (400).
//
// Money is bounded three ways:
//   1. every run carries a hard maxTotalChargeUsd (Apify stops the actor there),
//   2. a run returns at most APIFY_PAGE_SIZE leads,
//   3. a ceiling a day (PIVOT_APIFY_MAX_USD_PER_DAY, default 2 US dollars) kept
//      in the settings table and enforced by one atomic UPDATE, so workers
//      cannot overshoot it together. A run's worst case is reserved before the
//      call and settled to what came back after it.
// A paid run goes through effect() under a key that names the search (its
// filter, relax level and page), so a retried stage is handed the stored page
// and never pays for it twice. The stored page holds the people as returned
// (name, title, company, profile address, email): it lives in the database,
// under data/, like every other prospect record.
//
// The sync endpoint does not say what a run cost, so the cost recorded is the
// price list applied to what came back (run fee + leads x price), which is
// what the two live runs were in fact charged.
//
// A refused token (401), an account that cannot pay (402), an actor the token
// may not run (403) or that is gone (404), an input the actor rejects (400)
// and the day's ceiling are things a person fixes: they raise ApifyAuthError,
// which stages turn into a pause with the reason.

import { createHash } from 'node:crypto';
import { one, run, now as nowIso } from '../db';
import { effect } from '../effects';
import { CircuitOpenError, HttpError, request } from '../http';
import type { Icp } from '../types';

export const APIFY_BASE = 'https://api.apify.com/v2';
/** `~` joins the owner and the actor's name in an API address. */
export const APIFY_PEOPLE_ACTOR = 'pipelinelabs~lead-scraper-apollo-zoominfo-lusha-ppe';

/** US dollars, from the actor's pricing in the store's API and from the charges on two live runs (2026-11-29). */
export const APIFY_PRICE = {
  /** Once a run ("apify-actor-start"). */
  run: 0.00001,
  /** Each lead returned ("lead-returned"). */
  lead: 0.001,
  /** The least maxTotalChargeUsd Apify accepts for this actor. */
  floor: 0.00101,
} as const;

/** Leads a run asks for, and so the most one run can return: 25 leads is 0.02501 US dollars. Part of a page's key: pages are this size, always. */
export const APIFY_PAGE_SIZE = 25;
/** The furthest page of one search: 1,000 people. */
export const APIFY_MAX_PAGE = 40;
/** Seconds a run may take before Apify stops it. Live runs took about 4. */
const RUN_TIMEOUT_SECS = 120;
const DEFAULT_MAX_USD_PER_DAY = 2;
const SPEND_KEY = 'apify.spend_usd.';

export type RelaxLevel = 0 | 1 | 2;

/** A person from a run, with the email that came with them. */
export interface ApifyPerson {
  /** The profile's public name on LinkedIn ("li:jane-doe"), which the actor returns for everyone; else a hash of the email. The actor has no id of its own. */
  id: string;
  name: string | null;
  firstName: string | null;
  title: string | null;
  company: string | null;
  domain: string | null;
  linkedinUrl: string | null;
  country: string | null;
  /** The work email, only when the vendor marks it deliverable and it is not at a free mail service. Never built from a name and a domain. */
  email: string | null;
  /** The vendor's own word for the address ("deliverable"), or why it is not used. */
  emailStatus: string;
}

export interface ApifySearchResult {
  /** People with a verified work email. */
  people: ApifyPerson[];
  /** How many people fit the filter, by the actor's count. */
  total: number;
  more: boolean;
  /** People the run returned (and charged for) without a usable verified work email. */
  skipped: number;
  /** Leads this call paid for. 0 when the page came from the ledger. */
  leadsCharged: number;
  /** US dollars this call spent. 0 when the page came from the ledger. */
  costUsd: number;
  /** The page of the search that was read, after pages this caller already holds in full were passed over. */
  page: number;
}

export interface ApifyClient {
  /** False when there is no token. */
  readonly configured: boolean;
  /**
   * COSTS MONEY when the page is not in the ledger yet: 0.001 US dollars a
   * person returned. Pages are APIFY_PAGE_SIZE people, whatever is asked for.
   * `exclude` is ids the caller already holds: pages made up only of them are
   * passed over (free, from the ledger), so `page: 1` is the first page that
   * may hold somebody new.
   */
  searchPeople(icp: Icp, opts?: { page?: number; relax?: RelaxLevel; exclude?: string[]; testId?: string | null; runId?: string | null }): Promise<ApifySearchResult>;
}

/**
 * Apify would not run the search and a person has to change something: the
 * token, the account's balance, the ICP, or the day's ceiling. Nothing ran
 * and nothing was spent. Stages pause with this message.
 */
export class ApifyAuthError extends Error {
  definite = true;
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApifyAuthError';
  }
}

/** The day's spend ceiling would be passed. Raised before anything is sent. */
export class ApifySpendCapError extends ApifyAuthError {
  constructor(message: string) {
    super(0, message);
    this.name = 'ApifySpendCapError';
  }
}

export const APIFY_NO_TOKEN =
  'APIFY_TOKEN is not set, so Pivot cannot search for people on Apify. Put an Apify API token in .env (console.apify.com, Settings, API & Integrations) and resume.';

// ---------- the day's spend ceiling ----------

const money = (n: number): number => Math.round(n * 1e6) / 1e6;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

/** The most Apify may be charged in one UTC day (PIVOT_APIFY_MAX_USD_PER_DAY). 0 buys nothing. */
export function apifyMaxUsdPerDay(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PIVOT_APIFY_MAX_USD_PER_DAY?.trim();
  const v = Number(raw);
  return raw && Number.isFinite(v) && v >= 0 ? v : DEFAULT_MAX_USD_PER_DAY;
}

/** US dollars counted against a day so far: settled runs, plus the worst case of runs in flight or of unknown outcome. */
export async function apifySpentUsd(day: string = dayOf(new Date())): Promise<number> {
  const row = await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', SPEND_KEY + day);
  return Number(row?.value) || 0;
}

/**
 * Count `usd` against the day, unless that would pass `ceiling`. One statement,
 * so two workers asking at once cannot both be let through. True when counted.
 */
export async function reserveApifySpend(usd: number, ceiling: number, day: string = dayOf(new Date())): Promise<boolean> {
  const amount = money(usd);
  if (!(amount > 0)) return true;
  if (!(ceiling > 0) || amount > ceiling) return false;
  const row = await one<{ value: string }>(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = (settings.value::numeric + EXCLUDED.value::numeric)::text, updated_at = EXCLUDED.updated_at
       WHERE settings.value::numeric + EXCLUDED.value::numeric <= ?::numeric
     RETURNING value`,
    SPEND_KEY + day,
    amount.toFixed(6),
    nowIso(),
    ceiling.toFixed(6),
  );
  // A day's row is of no use once the day is long over; the runs themselves stay in the effects ledger.
  if (row) await run('DELETE FROM settings WHERE key LIKE ? AND key < ?', `${SPEND_KEY}%`, SPEND_KEY + dayOf(new Date(Date.parse(`${day}T00:00:00Z`) - 31 * 86_400_000)));
  return !!row;
}

/** Correct a reservation by `deltaUsd` (negative: the run cost less than was set aside, or never ran). */
async function adjustApifySpend(deltaUsd: number, day: string): Promise<void> {
  const delta = money(deltaUsd);
  if (!delta) return;
  await run('UPDATE settings SET value = GREATEST(0, value::numeric + ?::numeric)::text, updated_at = ? WHERE key = ?', delta.toFixed(6), nowIso(), SPEND_KEY + day);
}

// ---------- the search input ----------

const list = (xs: unknown): string[] =>
  Array.isArray(xs) ? [...new Set(xs.map((x) => String(x ?? '').trim()).filter(Boolean))] : [];

/** The actor's seniority levels are a closed list; any other value is a 400. What a hypothesis writes is mapped onto it, and anything else is dropped. */
const SENIORITY: Record<string, string[]> = {
  owner: ['owner'],
  founder: ['owner', 'c_suite'],
  partner: ['partner'],
  c_suite: ['c_suite'],
  cxo: ['c_suite'],
  executive: ['c_suite'],
  vp: ['vp'],
  vice_president: ['vp'],
  head: ['director', 'vp'],
  director: ['director'],
  manager: ['manager'],
  senior: ['senior'],
  entry: ['entry'],
  intern: ['intern'],
};

/** The actor wants the full country name, and refuses one it does not know (400, which pauses the test with the reason). */
const COUNTRY: Record<string, string> = {
  us: 'United States',
  usa: 'United States',
  'u.s.': 'United States',
  'u.s.a.': 'United States',
  'united states of america': 'United States',
  'united states': 'United States',
  uk: 'United Kingdom',
  'u.k.': 'United Kingdom',
  'great britain': 'United Kingdom',
  'united kingdom': 'United Kingdom',
};

/** The actor's company size buckets. */
const SIZE_BUCKETS: [number, number, string][] = [
  [1, 10, '1-10'],
  [11, 50, '11-50'],
  [51, 200, '51-200'],
  [201, 500, '201-500'],
  [501, 1000, '501-1000'],
  [1001, 5000, '1001-5000'],
  [5001, 10000, '5001-10000'],
  [10001, Infinity, '10001+'],
];

/** The actor's industries (its input schema, 2026-11-29). A value outside this list is a 400, so a tag that is not one of these goes in as a keyword instead. */
const INDUSTRIES = [
  'Accounting', 'Agriculture', 'Airlines/Aviation', 'Animation', 'Apparel & Fashion', 'Architecture & Planning', 'Automotive', 'Aviation & Aerospace', 'Banking',
  'Biotechnology', 'Broadcast Media', 'Building Materials', 'Capital Markets', 'Chemicals', 'Civil Engineering', 'Commercial Real Estate',
  'Computer & Network Security', 'Computer Games', 'Computer Hardware', 'Computer Networking', 'Computer Software', 'Construction', 'Consumer Electronics',
  'Consumer Goods', 'Consumer Services', 'Defense & Space', 'Design', 'E-Learning', 'Education Management', 'Electrical/Electronic Manufacturing', 'Entertainment',
  'Environmental Services', 'Events Services', 'Financial Services', 'Food & Beverages', 'Food Production', 'Furniture', 'Government Administration',
  'Graphic Design', 'Health, Wellness & Fitness', 'Higher Education', 'Hospital & Health Care', 'Hospitality', 'Human Resources', 'Industrial Automation',
  'Information Services', 'Information Technology & Services', 'Insurance', 'Internet', 'Investment Banking', 'Investment Management', 'Law Practice',
  'Legal Services', 'Leisure, Travel & Tourism', 'Logistics & Supply Chain', 'Luxury Goods & Jewelry', 'Machinery', 'Management Consulting', 'Market Research',
  'Marketing & Advertising', 'Mechanical or Industrial Engineering', 'Media Production', 'Medical Devices', 'Medical Practice', 'Mental Health Care',
  'Mining & Metals', 'Non-Profit Organization Management', 'Oil & Energy', 'Online Media', 'Outsourcing/Offshoring', 'Pharmaceuticals', 'Photography',
  'Professional Training & Coaching', 'Public Relations & Communications', 'Publishing', 'Real Estate', 'Recreation & Sports', 'Renewables & Environment',
  'Research', 'Restaurants', 'Retail', 'Security & Investigations', 'Semiconductors', 'Staffing & Recruiting', 'Telecommunications',
  'Transportation/Trucking/Railroad', 'Utilities', 'Venture Capital & Private Equity', 'Warehousing', 'Wholesale', 'Wine & Spirits', 'Wireless', 'Writing & Editing',
];
const INDUSTRY_BY_NAME = new Map(INDUSTRIES.map((i) => [i.toLowerCase(), i]));
/** The commonest shorthand, in the actor's words. The tag itself is still searched as a keyword. */
const INDUSTRY_ALIAS: Record<string, string> = { saas: 'Computer Software', 'b2b saas': 'Computer Software', 'b2b software': 'Computer Software', software: 'Computer Software' };

export type ApifyInput = Record<string, string | number | boolean | string[]>;

/**
 * The actor's input for an ICP, without the paging fields. Exported so it can be shown and tested.
 * 0: everything. 1: without the industry and keyword tags. 2: titles, company sizes and locations only.
 * Every level asks only for people whose email the vendor marks verified.
 */
export function icpToInput(icp: Icp, relax: RelaxLevel = 0): ApifyInput {
  const input: ApifyInput = {};

  const titles = list(icp.titles).slice(0, 20);
  if (titles.length) {
    input.personTitleIncludes = titles;
    input.includeTitleVariants = true;
  }

  if (relax < 2) {
    const levels = [
      ...new Set(
        list(icp.seniorities)
          .map((s) => s.toLowerCase().replace(/[\s-]+/g, '_'))
          .flatMap((s) => SENIORITY[s] ?? []),
      ),
    ];
    if (levels.length) {
      input.seniorityIncludes = levels;
      // The actor's default is "any": every person with the title plus every person at the level. A prospect has to be both.
      if (titles.length) input.roleMatchMode = 'all';
    }
  }

  const countries = [...new Set(list(icp.locations).map((l) => COUNTRY[l.toLowerCase()] ?? l))];
  input.personLocationCountryIncludes = countries.length ? countries : ['United States'];

  // Each "min,max" becomes every size bucket it overlaps: the actor's buckets are coarser than some ranges ("11,20" reads as 11-50).
  const ranges = list(icp.companySizes)
    .map((s) => /^(\d+),(\d+)$/.exec(s))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => [Number(m[1]), Number(m[2])] as const)
    .filter(([lo, hi]) => hi >= lo);
  const sizes = SIZE_BUCKETS.filter(([a, b]) => ranges.some(([lo, hi]) => lo <= b && hi >= a)).map(([, , name]) => name);
  if (sizes.length) input.companySizeIncludes = sizes;

  if (relax < 1) {
    const tags = [...new Set([...list(icp.industries), ...list(icp.keywords)].map((t) => t.toLowerCase()))];
    const industries = [...new Set(tags.map((t) => INDUSTRY_BY_NAME.get(t) ?? INDUSTRY_ALIAS[t]).filter((i): i is string => !!i))];
    const keywords = tags.filter((t) => !INDUSTRY_BY_NAME.has(t)).slice(0, 8);
    if (industries.length) input.companyIndustryIncludes = industries;
    if (keywords.length) {
      // Any of the keywords, each matched as words in the company's name or description.
      input.companyKeywordIncludes = keywords;
      input.companyKeywordMode = 'broad';
    }
    // A company in one of the industries, or one that uses one of the keywords.
    if (industries.length && keywords.length) input.companyMatchMode = 'any';
  }

  input.hasEmail = true;
  input.emailStatusIncludes = ['verified'];
  return input;
}

/** Names one search: the actor, the page size and the filter. Two ICPs that come to the same filter are the same search. */
export function searchHash(input: ApifyInput): string {
  return createHash('sha256').update(JSON.stringify([APIFY_PEOPLE_ACTOR, APIFY_PAGE_SIZE, input])).digest('hex').slice(0, 16);
}

export const searchKey = (input: ApifyInput, relax: RelaxLevel, page: number): string => `apify.people.search:${searchHash(input)}:r${relax}:p${page}`;
/** A count is kept for a day: the database behind the actor changes, and a count of nobody must not stand for ever. */
export const countKey = (input: ApifyInput, relax: RelaxLevel, day: string): string => `apify.people.count:${searchHash(input)}:r${relax}:${day}`;

// ---------- reading answers ----------

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const bareDomain = (v: unknown): string | null =>
  str(v)
    ?.replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[/?#].*$/, '')
    .toLowerCase() || null;

/** Mail services anyone can sign up to: an address there is not a work email, whatever list it came in. */
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com']);

/** The vendor's words for an address it confirmed. Its other words ("catch_all", "pattern_match", "unavailable", "unverified") are never used. */
const VERIFIED = new Set(['deliverable', 'verified']);
export const isVerifiedStatus = (status: unknown): boolean => typeof status === 'string' && VERIFIED.has(status.trim().toLowerCase());

/** One dataset item as a person. Exported for tests. Null for a row that is not a person (a notice, a count). */
export function toPerson(item: any): ApifyPerson | null {
  if (!item || typeof item !== 'object' || (item.rowType && item.rowType !== 'lead')) return null;
  const slug = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(str(item.linkedinUrl) ?? '')?.[1]?.toLowerCase() ?? null;
  const address = str(item.email)?.toLowerCase() ?? null;
  const wellFormed = !!address && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address);
  const id = slug ? `li:${slug}` : wellFormed ? `em:${createHash('sha256').update(address!).digest('hex').slice(0, 24)}` : '';
  if (!id) return null;

  const status = str(item.emailStatus)?.toLowerCase() ?? null;
  let email: string | null = null;
  let emailStatus: string;
  if (!wellFormed) emailStatus = 'no email returned';
  else if (!isVerifiedStatus(status)) emailStatus = `not verified (${status ?? 'no status'})`;
  else if (FREE_MAIL.has(address!.split('@')[1])) emailStatus = 'not a work address (a free mail service)';
  else {
    email = address;
    emailStatus = status!;
  }

  const first = str(item.firstName);
  return {
    id,
    name: str(item.fullName) ?? ([first, str(item.lastName)].filter(Boolean).join(' ') || null),
    firstName: first,
    title: str(item.title) ?? str(item.position),
    company: str(item.companyName),
    domain: bareDomain(item.companyDomain),
    linkedinUrl: slug ? `https://www.linkedin.com/in/${slug}` : null,
    country: str(item.personCountry),
    email,
    emailStatus,
  };
}

// ---------- the client ----------

/** What a paid page leaves in the effects ledger: the people as used, and what the run cost. */
interface StoredPage {
  people: ApifyPerson[];
  /** Dataset items the run returned, each charged as a lead. */
  returned: number;
  costUsd: number;
}
interface StoredCount {
  total: number | null;
  costUsd: number;
}

/** 400s that prove no run started. Any other 400 (a run that failed part way) may have been charged. */
const REFUSED_400 = new Set(['invalid-input', 'max-total-charge-usd-below-minimum', 'invalid-request', 'invalid-value']);
const errorType = (e: HttpError): string => /"type"\s*:\s*"([^"]+)"/.exec(e.body ?? '')?.[1] ?? '';
const errorText = (e: HttpError): string => (/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(e.body ?? '')?.[1] ?? '').replace(/\\"/g, '"').slice(0, 240);

/** True when the error proves Apify started no run, so nothing was charged. */
function nothingRan(e: unknown): boolean {
  if (e instanceof CircuitOpenError) return true;
  if (!(e instanceof HttpError)) return false;
  return [401, 402, 403, 404, 429].includes(e.status) || (e.status === 400 && REFUSED_400.has(errorType(e)));
}

function refusal(e: HttpError): ApifyAuthError | null {
  if (e.status === 401) return new ApifyAuthError(401, 'Apify refused the token (401). APIFY_TOKEN in .env is wrong, expired or a placeholder. Put a working token there (console.apify.com, Settings, API & Integrations) and resume.');
  if (e.status === 402) return new ApifyAuthError(402, `Apify cannot charge this run to the account behind APIFY_TOKEN (402): the plan's monthly usage is used up or its limit is too low. ${errorText(e)} Raise the limit or add credit at console.apify.com (Billing), or set another people provider, and resume.`.replace(/\s+/g, ' '));
  if (e.status === 403) return new ApifyAuthError(403, `Apify refused to run ${APIFY_PEOPLE_ACTOR} for the token in APIFY_TOKEN (403). ${errorText(e)} Check the token's permissions at console.apify.com, or set another people provider, and resume.`.replace(/\s+/g, ' '));
  if (e.status === 404) return new ApifyAuthError(404, `Apify has no actor ${APIFY_PEOPLE_ACTOR} (404): it was renamed or withdrawn. Set another people provider (PIVOT_PEOPLE_PROVIDER) and resume.`);
  if (e.status === 400 && errorType(e) === 'invalid-input') {
    return new ApifyAuthError(400, `Apify's people search did not accept this ICP (400): ${errorText(e)} Change the hypothesis (a country or filter value the search does not know), or set another people provider, and resume.`);
  }
  return null;
}

export interface ApifyOptions {
  token?: string;
  log?: (line: string) => void;
  /** The day's ceiling in US dollars. Defaults to PIVOT_APIFY_MAX_USD_PER_DAY, read at each call. */
  maxUsdPerDay?: number;
  /** The clock that names the day a run is counted against. */
  now?: () => Date;
}

export function makeApify(opts: ApifyOptions = {}): ApifyClient {
  // Read when used, not when this file loads, so the token is whatever the environment holds by then.
  const token = () => opts.token ?? process.env.APIFY_TOKEN?.trim() ?? '';
  const log = opts.log ?? (() => {});
  const ceiling = () => opts.maxUsdPerDay ?? apifyMaxUsdPerDay();
  const today = () => dayOf((opts.now ?? (() => new Date()))());

  /**
   * One run, bounded and counted. `worstUsd` is reserved against the day and
   * sent as maxTotalChargeUsd; `costOf` says what the items that came back
   * were charged, and the reservation is settled to it.
   */
  async function runActor(input: ApifyInput, o: { maxItems: number; worstUsd: number; retries: number; costOf: (items: any[]) => number }): Promise<{ items: any[]; costUsd: number }> {
    const apiToken = token();
    if (!apiToken) throw new ApifyAuthError(0, APIFY_NO_TOKEN);
    const cap = money(Math.max(o.worstUsd, APIFY_PRICE.floor));
    const day = today();
    const max = ceiling();
    if (!(await reserveApifySpend(cap, max, day))) {
      const spent = await apifySpentUsd(day);
      throw new ApifySpendCapError(
        `Apify's spend ceiling for today is reached: $${spent.toFixed(4)} is counted and this run could cost up to $${cap.toFixed(4)}, past the ceiling of $${max.toFixed(2)} a day (PIVOT_APIFY_MAX_USD_PER_DAY). ` +
          'Nothing was run. Raise the ceiling in .env, or resume tomorrow (the day turns at 00:00 UTC).',
      );
    }

    let raw: unknown;
    try {
      raw = await request('apify', `${APIFY_BASE}/acts/${APIFY_PEOPLE_ACTOR}/run-sync-get-dataset-items`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiToken}` },
        query: { timeout: RUN_TIMEOUT_SECS, maxItems: o.maxItems, maxTotalChargeUsd: cap, clean: true, format: 'json' },
        body: input,
        // The call waits for the run, so it is given longer than the run itself.
        timeoutMs: (RUN_TIMEOUT_SECS + 30) * 1000,
        retries: o.retries,
      });
    } catch (e) {
      if (nothingRan(e)) {
        // Refused before any run started: nothing was charged, so the reservation goes back.
        await adjustApifySpend(-cap, day);
        throw (e instanceof HttpError ? refusal(e) : null) ?? e;
      }
      // A time-out, a broken connection, a 5xx, or a run that failed part way: it may have run and been charged.
      // The reservation stays counted, and the error must not read as "nothing happened".
      log(`Apify people search: the call failed and its $${cap.toFixed(4)} stay counted against today, since the run may have gone on`);
      if (e instanceof HttpError && e.definite) throw new HttpError(e.provider, e.status, e.message, false, e.body);
      throw e;
    }

    const items = Array.isArray(raw) ? raw : [];
    const costUsd = money(Math.min(cap, o.costOf(items)));
    await adjustApifySpend(costUsd - cap, day);
    return { items, costUsd };
  }

  /** The stored page under a key, when a run for it has finished. Reads the ledger only. */
  async function storedPage(key: string): Promise<StoredPage | null> {
    const row = await one<{ response_json: string | null }>("SELECT response_json FROM effects WHERE idempotency_key = ? AND status = 'done'", key);
    if (!row?.response_json) return null;
    try {
      const page = JSON.parse(row.response_json) as StoredPage | null;
      return page && Array.isArray(page.people) ? page : null;
    } catch {
      return null;
    }
  }

  return {
    get configured() {
      return !!token();
    },

    async searchPeople(icp, o = {}) {
      const relax = o.relax ?? 0;
      const asked = Math.max(1, Math.floor(o.page ?? 1));
      const input = icpToInput(icp, relax);
      const empty = (total: number, page: number, costUsd = 0): ApifySearchResult => ({ people: [], total, more: false, skipped: 0, leadsCharged: 0, costUsd, page });
      if (!token()) throw new ApifyAuthError(0, APIFY_NO_TOKEN);

      // Pages the caller already holds every person of are passed over, so a list that needs topping up reaches new people.
      let passed = 0;
      const known = new Set(o.exclude ?? []);
      if (known.size) {
        while (passed < APIFY_MAX_PAGE) {
          const page = await storedPage(searchKey(input, relax, passed + 1));
          // Only people with a usable email are ever stored by a caller, so only they are looked for.
          if (!page || !page.people.every((p) => !p.email || known.has(p.id))) break;
          passed++;
        }
      }
      const page = passed + asked;
      if (page > APIFY_MAX_PAGE) return empty(0, page);
      const offset = (page - 1) * APIFY_PAGE_SIZE;

      // How many people fit, asked once a day. A count-only run charges the run fee and no lead, and may be repeated.
      let countCost = 0;
      const counted = await effect<StoredCount>(
        {
          key: countKey(input, relax, today()),
          kind: 'apify.people.count',
          provider: 'apify',
          testId: o.testId ?? null,
          runId: o.runId ?? null,
          request: { actor: APIFY_PEOPLE_ACTOR, relax, input },
          repeatable: true,
          cost: (r) => Number(r?.costUsd) || 0,
        },
        async () => {
          const r = await runActor({ ...input, countOnly: true, dontSaveProgress: true }, { maxItems: 1, worstUsd: APIFY_PRICE.floor, retries: 1, costOf: () => APIFY_PRICE.run });
          const n = Number(r.items[0]?.count);
          countCost = r.costUsd;
          log(`Apify people count: ${Number.isFinite(n) ? n : 'not given'} people fit, $${r.costUsd.toFixed(5)}`);
          return { total: Number.isFinite(n) && n >= 0 ? n : null, costUsd: r.costUsd };
        },
      );
      const total = counted?.total ?? null;
      if (total !== null && total <= offset) return empty(total, page, countCost);

      let fresh = false;
      const stored = await effect<StoredPage>(
        {
          key: searchKey(input, relax, page),
          kind: 'apify.people.search',
          provider: 'apify',
          testId: o.testId ?? null,
          runId: o.runId ?? null,
          // The filter holds no personal data.
          request: { actor: APIFY_PEOPLE_ACTOR, relax, page, offset, limit: APIFY_PAGE_SIZE, input },
          // Every lead returned is charged, so a second run would pay again: an unknown outcome stops for a person.
          repeatable: false,
          cost: (r) => Number(r?.costUsd) || 0,
        },
        async () => {
          fresh = true;
          const r = await runActor(
            // An explicit offset and no cursor kept on the actor's side: this page is the same people whenever it is asked for.
            { ...input, totalResults: APIFY_PAGE_SIZE, customOffset: offset, dontSaveProgress: true },
            { maxItems: APIFY_PAGE_SIZE, worstUsd: APIFY_PRICE.run + APIFY_PAGE_SIZE * APIFY_PRICE.lead, retries: 0, costOf: (items) => APIFY_PRICE.run + items.length * APIFY_PRICE.lead },
          );
          const seen = new Set<string>();
          const people = r.items.map(toPerson).filter((p): p is ApifyPerson => !!p && !seen.has(p.id) && !!seen.add(p.id));
          return { people, returned: r.items.length, costUsd: r.costUsd };
        },
      );

      const all = Array.isArray(stored?.people) ? stored.people : [];
      const people = all.filter((p) => !!p.email);
      const returned = Number(stored?.returned) || all.length;
      const costUsd = money((fresh ? Number(stored?.costUsd) || 0 : 0) + countCost);
      if (fresh) log(`Apify people search, page ${page}: ${returned} people returned of ${total ?? 'an unknown number'}, ${people.length} with a verified work email, $${(Number(stored?.costUsd) || 0).toFixed(5)}`);
      return {
        people,
        total: total ?? offset + returned,
        more: page < APIFY_MAX_PAGE && returned >= APIFY_PAGE_SIZE && (total === null || offset + returned < total),
        skipped: Math.max(0, returned - people.length),
        leadsCharged: fresh ? returned : 0,
        costUsd,
        page,
      };
    },
  };
}

export const apify: ApifyClient = makeApify();
