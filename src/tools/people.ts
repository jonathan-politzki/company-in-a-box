// One way to find people and their work emails, whichever provider is configured. Stages use this, never a provider.
// Which: PIVOT_PEOPLE_PROVIDER ("apollo", "apify", "crustdata") when set; otherwise the first with a key, in that order.
// Cost: Apollo search is free and an email is 1 credit. Apify's SEARCH COSTS MONEY (0.001 dollars a person, pages of 25,
// bounded by PIVOT_APIFY_MAX_USD_PER_DAY) and the email comes with it; here one Apify "credit" is one person paid for.
// Crustdata search is 0.23 credits a person; an email 1.5 credits when a verified one is found.
// A work email is only ever one the provider marks verified; it is never guessed or built from a name and a domain.
// Apify's email is held aside with the prospect (prospects.raw_json under `person`, not prospects.email) and handed over by
// revealEmail. A prospect's email comes from the provider that found it (prospects.source): its id means nothing elsewhere.

import { effect } from '../core/effects';
import { log } from '../core/log';
import type { Icp, Prospect, StageContext } from '../core/types';
import { APIFY_NO_TOKEN, APIFY_PAGE_SIZE, ApifyAuthError, apify as defaultApify, icpToInput as apifyInput, isVerifiedStatus, type ApifyClient } from './apify';
import { APOLLO_NO_KEY, ApolloAuthError, apollo as defaultApollo, apolloCreditUsd, icpToFilter as apolloFilter, type ApolloClient } from './apollo';
import { CRUSTDATA_MAX_PER_PAGE, CRUSTDATA_NO_KEY, CrustdataAuthError, crustdata as defaultCrustdata, crustdataCreditUsd, icpToFilter as crustdataFilter, type CrustdataClient } from './crustdata';
import { EMAIL, ProviderAuthError, type PersonFields } from './shared';

export interface FoundPerson extends Omit<PersonFields, 'id'> {
  /** Which provider found them, and its id for them. Stored as prospects.source / source_id. */
  source: string;
  sourceId: string;
  raw: unknown;
}

export interface PeopleSearchOptions {
  page: number;
  perPage: number;
  relax: 0 | 1 | 2;
  /** Provider ids already stored for this test. A provider that charges per person leaves them out, so they are not paid for twice. */
  exclude?: string[];
}

export interface PeopleSearchResult {
  people: FoundPerson[];
  total: number;
  /** Whether a further page may hold more people. Absent: there may be one when this page came back full. */
  more?: boolean;
  /** People the provider returned and this source dropped because it holds no email for them. */
  skipped?: number;
  /** Credits this call spent, and their price when set. Absent or 0: free. On Apify a credit is one person and costUsd is the charge. */
  creditsUsed?: number;
  costUsd?: number;
}

export interface PeopleSource {
  /** The provider in use, or null when none is configured. */
  provider: string | null;
  /** Why no search can run, in words a person can act on; null when ready. */
  notReady(): string | null;
  /** relax 0: the whole ICP. 1 and 2: progressively wider. */
  search(icp: Icp, opts: PeopleSearchOptions): Promise<PeopleSearchResult>;
  /**
   * The verified work email for one stored prospect, or null. Spends credits through effect() keyed by provider and person,
   * so a retry never pays twice, and records its cost on ctx. On Apify it calls nothing: the email came with the search.
   */
  revealEmail(ctx: StageContext, prospect: Prospect): Promise<{ email: string | null; country: string | null }>;
  /** How many people to ask for per page when `need` more are wanted. Absent: 100. */
  pageSize?(need: number): number;
  /** The search a relax level runs, as text for the run log. Two levels with the same text are the same search. */
  describe?(icp: Icp, relax: 0 | 1 | 2): string;
}

export type ProviderName = 'apollo' | 'apify' | 'crustdata';
/** In the order they are tried when PIVOT_PEOPLE_PROVIDER is unset. */
const PROVIDERS: ProviderName[] = ['apollo', 'apify', 'crustdata'];
const LABEL: Record<ProviderName, string> = { apollo: 'Apollo', apify: 'Apify', crustdata: 'Crustdata' };
const NO_KEY: Record<ProviderName, string> = { apollo: APOLLO_NO_KEY, apify: APIFY_NO_TOKEN, crustdata: CRUSTDATA_NO_KEY };

export const PEOPLE_NO_PROVIDER =
  'No people provider is configured, so Company in a Box cannot search for people or look up work emails. Put APIFY_TOKEN (console.apify.com, Settings, API & Integrations), CRUSTDATA_API_KEY (app.crustdata.com, API keys) or APOLLO_API_KEY (Apollo: Settings, Integrations, API keys) in .env and resume.';

/** A key is missing, or a prospect came from a provider that is not configured. Nothing was called or spent. */
export class PeopleAuthError extends ProviderAuthError {
  constructor(message: string) {
    super(0, message);
  }
}

/** True for any error that means "a person must fix a key or a plan", from this file or from a provider behind it. */
export const isPeopleAuthError = (e: unknown): e is Error & { status: number } =>
  e instanceof PeopleAuthError || e instanceof ApolloAuthError || e instanceof ApifyAuthError || e instanceof CrustdataAuthError;

/** What a reveal leaves in the effects ledger: no more than is used. `status` is the provider's word, or why there is none. */
interface RevealRecord {
  email: string | null;
  status: string | null;
  country: string | null;
  creditsUsed: number;
}

export interface PeopleDeps {
  apollo: ApolloClient;
  apify: ApifyClient;
  crustdata: CrustdataClient;
  /** The provider to use whatever keys are set. Defaults to PIVOT_PEOPLE_PROVIDER. */
  prefer?: string;
  /** Dollars per provider credit. Defaults to PIVOT_APOLLO_CREDIT_USD and PIVOT_CRUSTDATA_CREDIT_USD. Not asked for Apify, charged in dollars. */
  creditUsd?: (provider: ProviderName) => number;
}

const found = (source: ProviderName, p: PersonFields, raw: unknown): FoundPerson => {
  const { id, name, firstName, title, company, domain, linkedinUrl, country } = p;
  return { source, sourceId: id, name, firstName, title, company, domain, linkedinUrl, country, raw };
};

/** The email an Apify search returned with this prospect, when the provider marked it verified. Calls nothing. */
function heldEmail(p: Prospect): { email: string | null; status: string } {
  let person: { email?: unknown; emailStatus?: unknown } | null = null;
  try {
    person = JSON.parse(p.raw_json ?? 'null')?.person ?? null;
  } catch {
    /* not JSON: nothing held */
  }
  const email = typeof person?.email === 'string' ? person.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email)) return { email: null, status: 'no email came with the search' };
  if (!isVerifiedStatus(person?.emailStatus)) return { email: null, status: `not verified (${String(person?.emailStatus ?? 'no status').slice(0, 40)})` };
  return { email, status: String(person?.emailStatus) };
}

export function makePeople(over: Partial<PeopleDeps> = {}): PeopleSource {
  const apollo = over.apollo ?? defaultApollo;
  const apify = over.apify ?? defaultApify;
  const crustdata = over.crustdata ?? defaultCrustdata;
  const clients = { apollo, apify, crustdata };
  const creditUsd = over.creditUsd ?? ((p: ProviderName) => (p === 'apollo' ? apolloCreditUsd() : p === 'crustdata' ? crustdataCreditUsd() : 0));
  const configured = (p: ProviderName) => clients[p].configured;

  /** The provider in use and, when it cannot be used, why. */
  function chosen(): { provider: ProviderName | null; problem: string | null } {
    const want = (over.prefer ?? process.env.PIVOT_PEOPLE_PROVIDER ?? '').trim().toLowerCase();
    if (!want) {
      const p = PROVIDERS.find(configured) ?? null;
      return { provider: p, problem: p ? null : PEOPLE_NO_PROVIDER };
    }
    if (!PROVIDERS.includes(want as ProviderName)) {
      return { provider: null, problem: `PIVOT_PEOPLE_PROVIDER is "${want.slice(0, 20)}", which is not a people provider. Set it to "apollo", "apify" or "crustdata", or remove it, and resume.` };
    }
    const p = want as ProviderName;
    return { provider: p, problem: configured(p) ? null : `The people provider is set to "${p}" (PIVOT_PEOPLE_PROVIDER), but its key is missing. ${NO_KEY[p]}` };
  }

  const search: Record<ProviderName, (icp: Icp, o: PeopleSearchOptions) => Promise<PeopleSearchResult>> = {
    async apollo(icp, o) {
      const res = await apollo.searchPeople(icp, { page: o.page, perPage: o.perPage, relax: o.relax });
      // Apollo says when it holds no email for a person: there is nobody to write to, so they are not kept.
      const usable = res.people.filter((p) => p.hasEmail !== false);
      return {
        people: usable.map((p) => found('apollo', p, p.raw)),
        total: res.total ?? res.people.length,
        more: res.people.length >= Math.min(Math.max(1, o.perPage), 100),
        skipped: res.people.length - usable.length,
        creditsUsed: 0,
        costUsd: 0,
      };
    },
    async apify(icp, o) {
      // Pages are a fixed size on Apify (o.perPage is not sent): a page is paid for once and read from the ledger after that.
      const res = await apify.searchPeople(icp, { page: o.page, relax: o.relax, exclude: o.exclude });
      // The email that came with the search is held aside for revealEmail; the prospects stage also checks it against suppression.
      const people = res.people.map((p) => found('apify', p, { email: p.email, emailStatus: p.emailStatus }));
      return { people, total: res.total, more: res.more, skipped: res.skipped, creditsUsed: res.leadsCharged, costUsd: res.costUsd };
    },
    async crustdata(icp, o) {
      const res = await crustdata.searchPeople(icp, { page: o.page, perPage: o.perPage, relax: o.relax, exclude: o.exclude });
      const people = res.people.map((p) => found('crustdata', p, p.raw));
      return { people, total: res.total, more: res.more, skipped: 0, creditsUsed: res.creditsUsed, costUsd: res.creditsUsed * creditUsd('crustdata') };
    },
  };

  async function lookUp(provider: 'apollo' | 'crustdata', p: Prospect): Promise<RevealRecord> {
    if (provider === 'crustdata') {
      const r = await crustdata.revealEmail({ id: p.source_id, linkedinUrl: p.linkedin_url, domain: p.domain });
      return { email: r.email, status: r.status, country: null, creditsUsed: r.creditsUsed };
    }
    const r = await apollo.reveal([{ id: p.source_id!, firstName: p.first_name, company: p.company, domain: p.domain }]);
    // apollo.reveal has already dropped any address Apollo does not mark verified.
    const person = r.people.find((x) => x.id === p.source_id) ?? r.people[0] ?? null;
    return { email: person?.email ?? null, status: person?.emailStatus ?? null, country: person?.country ?? null, creditsUsed: r.creditsUsed };
  }

  return {
    get provider() {
      return chosen().provider;
    },

    notReady: () => chosen().problem,

    async search(icp, opts) {
      const c = chosen();
      if (c.problem || !c.provider) throw new PeopleAuthError(c.problem ?? PEOPLE_NO_PROVIDER);
      return search[c.provider](icp, opts);
    },

    pageSize(need) {
      // Apollo is free and many of its people have no email, so read full pages. Crustdata charges a person: ask for what is
      // wanted. Apify charges a person too, and its pages are one fixed size, so that a page is one entry in the ledger.
      const p = chosen().provider;
      return p === 'crustdata' ? Math.min(CRUSTDATA_MAX_PER_PAGE, Math.max(5, Math.ceil(need))) : p === 'apify' ? APIFY_PAGE_SIZE : 100;
    },

    describe(icp, relax) {
      const p = chosen().provider;
      return p ? JSON.stringify({ apollo: apolloFilter, apify: apifyInput, crustdata: crustdataFilter }[p](icp, relax)) : '';
    },

    async revealEmail(ctx, prospect) {
      const provider = PROVIDERS.find((p) => p === prospect.source);
      if (!provider) {
        throw new PeopleAuthError(`Prospect ${prospect.id} came from "${prospect.source}", which is not a provider Company in a Box can look a work email up with (it knows apollo, apify and crustdata). Remove the prospect or find it again, and resume.`);
      }
      // Nothing to look up by: no call, no credit, no address.
      if (!prospect.source_id) return { email: null, country: prospect.country };
      if (provider === 'apify') {
        // The email came with the search and was paid for there: no call, no charge, no token needed.
        const held = heldEmail(prospect);
        ctx.log(`Apify email lookup: ${held.email ? 'the verified work email that came with the search' : `none (${held.status})`}, no further charge`);
        return { email: held.email, country: prospect.country };
      }
      if (!configured(provider)) {
        throw new PeopleAuthError(`This prospect was found on ${LABEL[provider]}, so its work email has to come from ${LABEL[provider]}, which is not configured. ${NO_KEY[provider]}`);
      }

      const usd = creditUsd(provider);
      let fresh = false;
      const stored = await effect<RevealRecord>(
        {
          key: `${provider}.reveal:${prospect.source_id}`,
          kind: `${provider}.reveal`,
          provider,
          testId: ctx.test.id,
          runId: ctx.runId,
          request: { personId: prospect.source_id },
          // A second call could spend a second credit, so an unknown outcome stops for a person.
          repeatable: false,
          cost: (r) => (Number(r?.creditsUsed) || 0) * usd,
        },
        async () => {
          fresh = true;
          return lookUp(provider, prospect);
        },
      );

      // A row an earlier version wrote for the same key holds the person under `person`.
      const legacy = (stored as { person?: { email?: string | null; country?: string | null } | null } | null)?.person;
      const email = (stored?.email ?? legacy?.email ?? null) || null;
      const country = stored?.country ?? legacy?.country ?? prospect.country ?? null;
      const credits = Number(stored?.creditsUsed) || 0;
      if (fresh) {
        const s = credits === 1 ? '' : 's';
        log.info('people reveal', { provider, test: ctx.test.id, credits, verified: !!email });
        ctx.log(`${LABEL[provider]} email lookup: ${email ? 'a verified work email' : `none (${stored?.status ?? 'nothing found'})`}, ${credits} credit${s}`);
        if (credits * usd > 0) await ctx.addCost(credits * usd, `${LABEL[provider]} email lookup, ${credits} credit${s}`);
      }
      return { email, country };
    },
  };
}

export const people: PeopleSource = makePeople();
