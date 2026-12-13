// Apify: people who fit an ICP with their verified work email, from one store actor that reads its vendor's own contact
// database (no login or cookie of the owner's). Chosen on 2026-11-29 as the only lead finder that takes a count as low as 1,
// filters on and returns an email status, pages by explicit offset (no cursor on its side), counts without charging a lead,
// and is the cheapest. Live runs that day: 5 leads at offsets 0 and 5 gave 10 different "deliverable" people at 0.00501 each.
// THE SEARCH IS WHAT COSTS MONEY: every lead returned is charged and carries its email, so the later lookup is free
// (revealEmail in src/tools/people.ts). The sync endpoint does not say what a run cost: the price list is applied instead.
// Money is bounded three ways: a hard maxTotalChargeUsd on every run, at most APIFY_PAGE_SIZE leads a run, and a ceiling a
// day (PIVOT_APIFY_MAX_USD_PER_DAY) reserved before the call and settled after it by one atomic UPDATE on settings.
// A paid run goes through effect() under a key naming the search and page, so it is paid once. A refusal a person fixes
// (401, 402, 403, 404, a rejected input, the day's ceiling) raises ApifyAuthError, which stages turn into a pause.

import { createHash } from 'node:crypto';
import { one, run, now as nowIso } from '../core/db';
import { effect } from '../core/effects';
import { CircuitOpenError, HttpError, request } from '../core/http';
import type { Icp } from '../core/types';
import { arr, bareDomain, EMAIL, FREE_MAIL, icpCountries, icpSeniorities, icpSizes, icpTags, icpTitles, ProviderAuthError, str, type PersonFields, type RelaxLevel } from './shared';

export const APIFY_BASE = 'https://api.apify.com/v2';
/** `~` joins the owner and the actor's name in an API address. */
export const APIFY_PEOPLE_ACTOR = 'pipelinelabs~lead-scraper-apollo-zoominfo-lusha-ppe';
/** US dollars: once a run, each lead returned, and the least maxTotalChargeUsd Apify accepts for this actor. */
export const APIFY_PRICE = { run: 0.00001, lead: 0.001, floor: 0.00101 } as const;
/** Leads a run asks for: 25 leads is 0.02501 US dollars. Part of a page's key: pages are this size, always. */
export const APIFY_PAGE_SIZE = 25;
/** The furthest page of one search: 1,000 people. */
export const APIFY_MAX_PAGE = 40;
/** Seconds a run may take before Apify stops it. Live runs took about 4. */
const RUN_TIMEOUT_SECS = 120;
const SPEND_KEY = 'apify.spend_usd.';

/** A person from a run, with the email that came with them. */
export interface ApifyPerson extends PersonFields {
  /** "li:<linkedin slug>", else a hash of the email. The actor has no id of its own. */
  id: string;
  /** The work email, only when the vendor marks it deliverable and it is not at a free mail service. */
  email: string | null;
  /** The vendor's own word for the address ("deliverable"), or why it is not used. */
  emailStatus: string;
}

export interface ApifySearchResult {
  /** People with a verified work email. */
  people: ApifyPerson[];
  total: number;
  more: boolean;
  /** People the run returned (and charged for) without a usable verified work email. */
  skipped: number;
  /** Leads and US dollars this call paid for. 0 when the page came from the ledger. */
  leadsCharged: number;
  costUsd: number;
  /** The page that was read, after pages this caller already holds in full were passed over. */
  page: number;
}

export interface ApifyClient {
  readonly configured: boolean;
  /**
   * COSTS MONEY when the page is not in the ledger yet. `exclude`: ids the caller holds; pages made up only of them are
   * passed over (free, from the ledger), so `page: 1` is the first page that may hold somebody new.
   */
  searchPeople(icp: Icp, opts?: { page?: number; relax?: RelaxLevel; exclude?: string[]; testId?: string | null; runId?: string | null }): Promise<ApifySearchResult>;
}

/** Apify would not run the search and a person has to change something. Nothing ran and nothing was spent. */
export class ApifyAuthError extends ProviderAuthError {}

/** The day's spend ceiling would be passed. Raised before anything is sent. */
export class ApifySpendCapError extends ApifyAuthError {
  constructor(message: string) {
    super(0, message);
  }
}

export const APIFY_NO_TOKEN =
  'APIFY_TOKEN is not set, so Company in a Box cannot search for people on Apify. Put an Apify API token in .env (console.apify.com, Settings, API & Integrations) and resume.';

// ---------- the day's spend ceiling ----------

const money = (n: number): number => Math.round(n * 1e6) / 1e6;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

/** The most Apify may be charged in one UTC day (PIVOT_APIFY_MAX_USD_PER_DAY, default 2). 0 buys nothing. */
export function apifyMaxUsdPerDay(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PIVOT_APIFY_MAX_USD_PER_DAY?.trim();
  const v = Number(raw);
  return raw && Number.isFinite(v) && v >= 0 ? v : 2;
}

/** US dollars counted against a day: settled runs, plus the worst case of runs in flight or of unknown outcome. */
export async function apifySpentUsd(day: string = dayOf(new Date())): Promise<number> {
  return Number((await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', SPEND_KEY + day))?.value) || 0;
}

/** Count `usd` against the day unless that would pass `ceiling`. One statement, so two workers cannot both get through. */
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
  if (delta) await run('UPDATE settings SET value = GREATEST(0, value::numeric + ?::numeric)::text, updated_at = ? WHERE key = ?', delta.toFixed(6), nowIso(), SPEND_KEY + day);
}

// ---------- the search input ----------

/** The actor's seniority levels; any other value is a 400. */
const SENIORITY: Record<string, string[]> = {
  ...Object.fromEntries(['owner', 'partner', 'c_suite', 'vp', 'director', 'manager', 'senior', 'entry', 'intern'].map((l) => [l, [l]])),
  founder: ['owner', 'c_suite'],
  head: ['director', 'vp'],
};
/** The actor's company size buckets. */
const SIZE_BUCKETS: [number, number, string][] = [
  [1, 10, '1-10'], [11, 50, '11-50'], [51, 200, '51-200'], [201, 500, '201-500'], [501, 1000, '501-1000'],
  [1001, 5000, '1001-5000'], [5001, 10000, '5001-10000'], [10001, Infinity, '10001+'],
];
/** The actor's industries (its input schema, 2026-11-29). Any other value is a 400, so other tags go in as keywords. */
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
  const titles = icpTitles(icp);
  if (titles.length) Object.assign(input, { personTitleIncludes: titles, includeTitleVariants: true });
  const levels = relax < 2 ? icpSeniorities(icp, SENIORITY) : [];
  if (levels.length) {
    input.seniorityIncludes = levels;
    // The actor's default is "any" (the title or the level); a prospect has to be both.
    if (titles.length) input.roleMatchMode = 'all';
  }
  input.personLocationCountryIncludes = icpCountries(icp);
  // Each range becomes every bucket it overlaps: the buckets are coarser than some ranges ("11,20" reads as 11-50).
  const ranges = icpSizes(icp);
  const sizes = SIZE_BUCKETS.filter(([a, b]) => ranges.some(([lo, hi]) => lo <= b && hi >= a)).map(([, , name]) => name);
  if (sizes.length) input.companySizeIncludes = sizes;
  if (relax < 1) {
    const tags = icpTags(icp);
    const industries = [...new Set(tags.map((t) => INDUSTRY_BY_NAME.get(t) ?? INDUSTRY_ALIAS[t]).filter((i): i is string => !!i))];
    const keywords = tags.filter((t) => !INDUSTRY_BY_NAME.has(t)).slice(0, 8);
    if (industries.length) input.companyIndustryIncludes = industries;
    // Any of the keywords, each matched as words in the company's name or description.
    if (keywords.length) Object.assign(input, { companyKeywordIncludes: keywords, companyKeywordMode: 'broad' });
    // A company in one of the industries, or one that uses one of the keywords.
    if (industries.length && keywords.length) input.companyMatchMode = 'any';
  }
  return Object.assign(input, { hasEmail: true, emailStatusIncludes: ['verified'] });
}

/** Names one search: the actor, the page size and the filter. Two ICPs that come to the same filter are the same search. */
export const searchHash = (input: ApifyInput): string => createHash('sha256').update(JSON.stringify([APIFY_PEOPLE_ACTOR, APIFY_PAGE_SIZE, input])).digest('hex').slice(0, 16);
export const searchKey = (input: ApifyInput, relax: RelaxLevel, page: number): string => `apify.people.search:${searchHash(input)}:r${relax}:p${page}`;
/** A count is kept for a day: the database behind the actor changes, and a count of nobody must not stand for ever. */
export const countKey = (input: ApifyInput, relax: RelaxLevel, day: string): string => `apify.people.count:${searchHash(input)}:r${relax}:${day}`;

// ---------- reading answers ----------

/** The vendor's words for an address it confirmed. Its others ("catch_all", "pattern_match", "unverified"...) are never used. */
const VERIFIED = new Set(['deliverable', 'verified']);
export const isVerifiedStatus = (status: unknown): boolean => typeof status === 'string' && VERIFIED.has(status.trim().toLowerCase());

/** One dataset item as a person. Exported for tests. Null for a row that is not a person (a notice, a count). */
export function toPerson(item: any): ApifyPerson | null {
  if (!item || typeof item !== 'object' || (item.rowType && item.rowType !== 'lead')) return null;
  const slug = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(str(item.linkedinUrl) ?? '')?.[1]?.toLowerCase() ?? null;
  const address = str(item.email)?.toLowerCase() ?? '';
  const wellFormed = EMAIL.test(address);
  const id = slug ? `li:${slug}` : wellFormed ? `em:${createHash('sha256').update(address).digest('hex').slice(0, 24)}` : '';
  if (!id) return null;
  const status = str(item.emailStatus)?.toLowerCase() ?? null;
  const problem = !wellFormed
    ? 'no email returned'
    : !isVerifiedStatus(status)
      ? `not verified (${status ?? 'no status'})`
      : FREE_MAIL.has(address.split('@')[1])
        ? 'not a work address (a free mail service)'
        : null;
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
    email: problem ? null : address,
    emailStatus: problem ?? status!,
  };
}

// ---------- the client ----------

/** What a paid page leaves in the effects ledger: the people as used, the items returned (each charged), and the cost. */
interface StoredPage {
  people: ApifyPerson[];
  returned: number;
  costUsd: number;
}

/** 400s that prove no run started. Any other 400 (a run that failed part way) may have been charged. */
const REFUSED_400 = new Set(['invalid-input', 'max-total-charge-usd-below-minimum', 'invalid-request', 'invalid-value']);
const errorType = (e: HttpError): string => /"type"\s*:\s*"([^"]+)"/.exec(e.body ?? '')?.[1] ?? '';
const errorText = (e: HttpError): string => (/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(e.body ?? '')?.[1] ?? '').replace(/\\"/g, '"').slice(0, 240);

/** True when the error proves Apify started no run, so nothing was charged. */
const nothingRan = (e: unknown): boolean =>
  e instanceof CircuitOpenError || (e instanceof HttpError && ([401, 402, 403, 404, 429].includes(e.status) || (e.status === 400 && REFUSED_400.has(errorType(e)))));

function refusal(e: HttpError): ApifyAuthError | null {
  const message: Record<number, string> = {
    401: 'Apify refused the token (401). APIFY_TOKEN in .env is wrong, expired or a placeholder. Put a working token there (console.apify.com, Settings, API & Integrations) and resume.',
    402: `Apify cannot charge this run to the account behind APIFY_TOKEN (402): the plan's monthly usage is used up or its limit is too low. ${errorText(e)} Raise the limit or add credit at console.apify.com (Billing), or set another people provider, and resume.`,
    403: `Apify refused to run ${APIFY_PEOPLE_ACTOR} for the token in APIFY_TOKEN (403). ${errorText(e)} Check the token's permissions at console.apify.com, or set another people provider, and resume.`,
    404: `Apify has no actor ${APIFY_PEOPLE_ACTOR} (404): it was renamed or withdrawn. Set another people provider (PIVOT_PEOPLE_PROVIDER) and resume.`,
  };
  if (e.status === 400 && errorType(e) === 'invalid-input') {
    return new ApifyAuthError(400, `Apify's people search did not accept this ICP (400): ${errorText(e)} Change the hypothesis (a country or filter value the search does not know), or set another people provider, and resume.`);
  }
  return message[e.status] ? new ApifyAuthError(e.status, message[e.status].replace(/\s+/g, ' ')) : null;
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

  /** One run: `worstUsd` is reserved against the day and sent as maxTotalChargeUsd, then settled to `costOf` the items. */
  async function runActor(input: ApifyInput, o: { maxItems: number; worstUsd: number; retries: number; costOf: (items: any[]) => number }): Promise<{ items: any[]; costUsd: number }> {
    const apiToken = token();
    if (!apiToken) throw new ApifyAuthError(0, APIFY_NO_TOKEN);
    const cap = money(Math.max(o.worstUsd, APIFY_PRICE.floor));
    const day = today();
    const max = ceiling();
    if (!(await reserveApifySpend(cap, max, day))) {
      throw new ApifySpendCapError(
        `Apify's spend ceiling for today is reached: $${(await apifySpentUsd(day)).toFixed(4)} is counted and this run could cost up to $${cap.toFixed(4)}, past the ceiling of $${max.toFixed(2)} a day (PIVOT_APIFY_MAX_USD_PER_DAY). ` +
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
        await adjustApifySpend(-cap, day);
        throw (e instanceof HttpError ? refusal(e) : null) ?? e;
      }
      // A time-out, a broken connection, a 5xx, or a run that failed part way may have been charged:
      // the reservation stays counted, and the error must not read as "nothing happened".
      log(`Apify people search: the call failed and its $${cap.toFixed(4)} stay counted against today, since the run may have gone on`);
      if (e instanceof HttpError && e.definite) throw new HttpError(e.provider, e.status, e.message, false, e.body);
      throw e;
    }
    const items = arr(raw);
    const costUsd = money(Math.min(cap, o.costOf(items)));
    await adjustApifySpend(costUsd - cap, day);
    return { items, costUsd };
  }

  /** The stored page under a key, when a run for it has finished. Reads the ledger only. */
  async function storedPage(key: string): Promise<StoredPage | null> {
    const row = await one<{ response_json: string | null }>("SELECT response_json FROM effects WHERE idempotency_key = ? AND status = 'done'", key);
    try {
      const page = JSON.parse(row?.response_json ?? 'null') as StoredPage | null;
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
      const input = icpToInput(icp, relax);
      const ledger = { provider: 'apify', testId: o.testId ?? null, runId: o.runId ?? null };
      if (!token()) throw new ApifyAuthError(0, APIFY_NO_TOKEN);

      // Pages the caller holds every person of are passed over, so a list that needs topping up reaches new people.
      // Only people with a usable email are ever stored by a caller, so only they are looked for.
      let passed = 0;
      const known = new Set(o.exclude ?? []);
      while (known.size && passed < APIFY_MAX_PAGE) {
        const page = await storedPage(searchKey(input, relax, passed + 1));
        if (!page || !page.people.every((p) => !p.email || known.has(p.id))) break;
        passed++;
      }
      const page = passed + Math.max(1, Math.floor(o.page ?? 1));
      const offset = (page - 1) * APIFY_PAGE_SIZE;
      const empty = (total: number, costUsd = 0): ApifySearchResult => ({ people: [], total, more: false, skipped: 0, leadsCharged: 0, costUsd, page });
      if (page > APIFY_MAX_PAGE) return empty(0);

      // How many people fit, asked once a day. A count-only run charges the run fee and no lead, and may be repeated.
      let countCost = 0;
      const counted = await effect<{ total: number | null; costUsd: number }>(
        { ...ledger, key: countKey(input, relax, today()), kind: 'apify.people.count', request: { actor: APIFY_PEOPLE_ACTOR, relax, input }, repeatable: true, cost: (r) => Number(r?.costUsd) || 0 },
        async () => {
          const r = await runActor({ ...input, countOnly: true, dontSaveProgress: true }, { maxItems: 1, worstUsd: APIFY_PRICE.floor, retries: 1, costOf: () => APIFY_PRICE.run });
          const n = Number(r.items[0]?.count);
          countCost = r.costUsd;
          log(`Apify people count: ${Number.isFinite(n) ? n : 'not given'} people fit, $${r.costUsd.toFixed(5)}`);
          return { total: Number.isFinite(n) && n >= 0 ? n : null, costUsd: r.costUsd };
        },
      );
      const total = counted?.total ?? null;
      if (total !== null && total <= offset) return empty(total, countCost);

      let fresh = false;
      const stored = await effect<StoredPage>(
        {
          ...ledger,
          key: searchKey(input, relax, page),
          kind: 'apify.people.search',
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

      const all = arr(stored?.people) as ApifyPerson[];
      const people = all.filter((p) => !!p.email);
      const returned = Number(stored?.returned) || all.length;
      const runCost = fresh ? Number(stored?.costUsd) || 0 : 0;
      if (fresh) log(`Apify people search, page ${page}: ${returned} people returned of ${total ?? 'an unknown number'}, ${people.length} with a verified work email, $${runCost.toFixed(5)}`);
      return {
        people,
        total: total ?? offset + returned,
        more: page < APIFY_MAX_PAGE && returned >= APIFY_PAGE_SIZE && (total === null || offset + returned < total),
        skipped: Math.max(0, returned - people.length),
        leadsCharged: fresh ? returned : 0,
        costUsd: money(runCost + countCost),
        page,
      };
    },
  };
}

export const apify: ApifyClient = makeApify();
