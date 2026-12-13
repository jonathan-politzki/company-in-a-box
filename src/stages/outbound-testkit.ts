// Fakes and seed data shared by the prospecting, outreach, send and signal tests. Nothing here reaches a real service.

import { config } from '../core/config';
import { all, getActiveHypothesis, getTest, insert, newId, now, one } from '../core/db';
import { decide, pendingApprovals } from '../core/gate';
import type { OutboundSettings } from '../core/guards';
import type { generateJson } from '../model/llm';
import type { ApolloClient, ApolloPerson, RevealRequest, RevealedPerson } from '../tools/apollo';
import type { CampaignSpec, InstantlyAccount, InstantlyCampaign, InstantlyClient, InstantlyLead, InstantlyLeadStatus, InstantlyReply, LeadState } from '../tools/instantly';
import { makeOutreach } from './outreach';
import type { Approval, Hypothesis, Icp, Message, Page, Prospect, StageContext, Test } from '../core/types';

export const ADDRESS = '548 Market St PMB 12345, San Francisco, CA 94104';

/**
 * Everything set, dry run. Tests override what they are about. sharedSender is 'allow' so the tests that are not
 * about mailboxes can use the one shared mailbox; production defaults to 'refuse' (src/senders.test.ts covers that).
 */
export const SETTINGS: OutboundSettings = {
  sendMode: 'dry_run',
  instantlySendingAccount: 'sam@send.pivot-test.dev',
  sharedSender: 'allow',
  protectedDomains: [],
  postalAddress: ADDRESS,
  senderName: 'Sam Founder',
  senderCompany: 'Company in a Box Labs',
  publicBaseUrl: config.publicBaseUrl,
  dailySendCap: 20,
  batchSize: 10,
  signalWindowHours: 72,
};

export const ICP: Icp = {
  summary: 'Heads of support at 50-500 person B2B SaaS companies',
  titles: ['head of support', 'director of customer support'],
  seniorities: ['director', 'vp'],
  industries: ['saas'],
  companySizes: ['51,200', '201,500'],
  locations: ['United States'],
  keywords: ['customer support'],
};

let n = 0;
const uniq = () => `${Date.now().toString(36)}${(n++).toString(36)}`;

const ANGLES = [
  { name: 'time', pitch: 'Agents lose hours rewriting the same answers.' },
  { name: 'quality', pitch: 'New agents answer inconsistently for months.' },
  { name: 'cost', pitch: 'Headcount grows with ticket volume.' },
];

export async function seedTest(angles = 2, over: Partial<Test> = {}): Promise<{ test: Test; hypothesis: Hypothesis }> {
  const t = now();
  const id = newId('t');
  const idea = 'A tool that drafts replies to support tickets';
  await insert('tests', { id, slug: `idea-${uniq()}`, idea, status: 'active', stage: 'prospects', budget_usd: 5, created_at: t, updated_at: t, ...over });
  await insert('hypotheses', {
    id: newId('h'), test_id: id, parent_id: null, version: 1, status: 'active', icp_json: JSON.stringify(ICP),
    pain: 'Agents rewrite the same answers all day', offer: 'Drafted replies an agent approves', angles_json: JSON.stringify(ANGLES.slice(0, angles)),
    success_criteria: '3 positive replies in 30 sends', kill_criteria: '0 positive replies in 30 sends', rationale: 'first guess', created_at: t,
  });
  // Read back, so columns with defaults are filled in.
  return { test: (await getTest(id))!, hypothesis: (await getActiveHypothesis(id))! };
}

/** A stage context with a real run row behind it, as the engine would give (the effects ledger refers to the run). */
export async function ctxFor(test: Test, stage = 'outreach'): Promise<StageContext & { logs: string[]; costs: number[] }> {
  const logs: string[] = [];
  const costs: number[] = [];
  const runId = newId('r');
  await insert('runs', { id: runId, test_id: test.id, stage, attempt: 1, status: 'running', started_at: now() });
  return {
    test: (await getTest(test.id))!,
    hypothesis: await getActiveHypothesis(test.id),
    runId,
    logs,
    costs,
    log: (line) => void logs.push(line),
    addCost: async (usd) => void costs.push(usd),
    remainingBudgetUsd: async () => 5,
  };
}

export async function seedPage(test: Test, hypothesis: Hypothesis): Promise<Page> {
  return insert<Page>('pages', {
    id: newId('pg'), test_id: test.id, hypothesis_id: hypothesis.id, slug: `page-${uniq()}`, title: 'Drafted replies for support teams',
    html: '<!doctype html><title>x</title>', status: 'draft', created_at: now(),
  });
}

/** Prospects as the prospects stage leaves them: found, from Apollo, no email yet. */
export async function seedProspects(test: Test, hypothesis: Hypothesis, count: number, over: Partial<Prospect> = {}): Promise<Prospect[]> {
  const out: Prospect[] = [];
  const base = Date.now();
  for (let i = 0; i < count; i++) {
    const k = uniq();
    const row: Prospect = {
      id: newId('p'), test_id: test.id, hypothesis_id: hypothesis.id, name: `Person${i} L.`, first_name: `Person${i}`, title: 'Head of Support',
      company: `Company ${k}`, domain: `company-${k}.test`, email: null, linkedin_url: null, country: 'United States', source: 'apollo',
      source_id: `ap_${k}`, status: 'found', raw_json: null,
      created_at: new Date(base + i).toISOString(), // one millisecond apart, so "oldest first" is the seeded order
      ...over,
    };
    out.push(await insert<Prospect>('prospects', row));
  }
  return out;
}

export const prospectRow = async (id: string) => (await one<Prospect>('SELECT * FROM prospects WHERE id = ?', id))!;

/** An error shaped like the ones src/core/http.ts raises. `definite`: the provider refused, so nothing happened. */
export const httpLike = (message: string, definite: boolean, status = definite ? 422 : 0): Error => Object.assign(new Error(message), { definite, status });

export interface FakeApollo extends ApolloClient {
  searches: { page: number; relax: number }[];
  reveals: RevealRequest[][];
}

/**
 * `found(relax, page)` is what a search returns. A reveal gives each person the work address <id>@<their domain>,
 * unless `emailFor` says otherwise (null: not returned). `fail(method, nth)` may return an error to throw instead of
 * answering (nth counts calls of that method from 1).
 */
export function fakeApollo(
  opts: {
    found?: (relax: number, page: number) => ApolloPerson[];
    emailFor?: (r: RevealRequest) => Partial<RevealedPerson> | null;
    configured?: boolean;
    fail?: (method: 'searchPeople' | 'reveal', nth: number) => Error | null | undefined;
  } = {},
): FakeApollo {
  const fake: FakeApollo = {
    configured: opts.configured ?? true,
    searches: [],
    reveals: [],
    async searchPeople(_icp, o = {}) {
      const [page, relax] = [o.page ?? 1, o.relax ?? 0];
      fake.searches.push({ page, relax });
      const err = opts.fail?.('searchPeople', fake.searches.length);
      if (err) throw err;
      const people = opts.found?.(relax, page) ?? [];
      return { people, total: people.length };
    },
    async reveal(people) {
      fake.reveals.push(people);
      const err = opts.fail?.('reveal', fake.reveals.length);
      if (err) throw err;
      const out: RevealedPerson[] = [];
      for (const r of people) {
        const over = opts.emailFor ? opts.emailFor(r) : {};
        if (over === null) continue;
        const [first, domain] = [r.firstName ?? 'Pat', r.domain ?? 'acme.test'];
        out.push({
          id: r.id, firstName: first, lastName: 'Lee', name: `${first} Lee`, title: 'Head of Support', company: r.company ?? 'Acme', domain,
          linkedinUrl: null, country: 'United States', raw: null, email: `${r.id}@${domain}`.toLowerCase(), emailStatus: 'verified', ...over,
        });
      }
      return { people: out, creditsUsed: out.filter((p) => p.email).length };
    },
  };
  return fake;
}

export const apolloPerson = (id: string, over: Partial<ApolloPerson> = {}): ApolloPerson => ({
  id, firstName: 'Pat', lastName: 'L.', name: 'Pat L.', title: 'Head of Support', company: `Co ${id}`, domain: `${id}.test`,
  linkedinUrl: null, country: 'United States', hasEmail: true, raw: { id }, ...over,
});

/** What a call does instead of answering. "lost-after": it takes effect, then no answer comes back. */
export type Fault = 'refuse' | 'lost-before' | 'lost-after';

export interface FakeCampaign extends InstantlyCampaign {
  spec: CampaignSpec;
  leads: Map<string, { id: string; state: LeadState; lead: InstantlyLead }>;
  activations: number;
}

export interface FakeInstantly extends InstantlyClient {
  /** Every call made, in order: the method name and its arguments. */
  calls: { method: string; args: unknown[] }[];
  /** The campaigns Instantly holds, as a real account would: this is what "really happened". */
  campaigns: Map<string, FakeCampaign>;
  replies: Record<string, InstantlyReply[]>;
  leadStatuses: Record<string, InstantlyLeadStatus[]>;
  /** Change what goes wrong from here on. */
  fault: ((method: string, nth: number) => Fault | null | undefined) | null;
}

/** A mailbox as Instantly lists it: active and warm unless told otherwise. */
export const account = (email: string, over: Partial<InstantlyAccount> = {}): InstantlyAccount => ({
  email, status: 1, statusText: 'active', dailyLimit: 20, warmupScore: 100, warmupStatus: 1, ...over,
});

/**
 * An Instantly account in memory. It keeps campaigns and their leads, so a test can ask what really happened there
 * (how many campaigns, who is in them, how often each was added) whatever the stage believes.
 */
export function fakeInstantly(
  opts: {
    accountStatus?: number;
    accountEmail?: string;
    /** Every mailbox the account holds, in place of the one accountEmail names. */
    accounts?: InstantlyAccount[];
    /** Addresses Instantly leaves out when leads are added. */
    refuseLeads?: string[];
    configured?: boolean;
    /** What goes wrong at the nth call (from 1) of a method. */
    fault?: (method: string, nth: number) => Fault | null | undefined;
  } = {},
): FakeInstantly {
  let c = 0;
  let l = 0;
  const seen: Record<string, number> = {};
  /** Records the call and throws the faults that happen before the action; returns a fault that happens after it. */
  const note = (method: string, args: unknown[]): Fault | null => {
    fake.calls.push({ method, args });
    seen[method] = (seen[method] ?? 0) + 1;
    const f = fake.fault?.(method, seen[method]) ?? null;
    if (f === 'refuse') throw httpLike(`instantly ${method}: 422 refused (fake)`, true);
    if (f === 'lost-before') throw httpLike(`instantly ${method}: timed out (fake)`, false);
    return f;
  };
  /** A write: the action runs, then a "lost-after" fault loses the answer. */
  const write = async <T>(method: string, args: unknown[], action: () => T): Promise<T> => {
    const f = note(method, args);
    const out = action();
    if (f === 'lost-after') throw httpLike(`instantly ${method}: timed out (fake)`, false);
    return out;
  };
  const brief = ({ id, name, status }: InstantlyCampaign) => ({ id, name, status });
  const fake: FakeInstantly = {
    configured: opts.configured ?? true,
    calls: [],
    campaigns: new Map(),
    replies: {},
    leadStatuses: {},
    fault: opts.fault ?? null,
    async listAccounts() {
      note('listAccounts', []);
      const status = opts.accountStatus ?? 1;
      return opts.accounts ?? [account(opts.accountEmail ?? SETTINGS.instantlySendingAccount, { status, statusText: status === 1 ? 'active' : 'paused' })];
    },
    async listCampaigns() {
      note('listCampaigns', []);
      return [...fake.campaigns.values()].map(brief);
    },
    async findCampaignByName(name) {
      note('findCampaignByName', [name]);
      const hit = [...fake.campaigns.values()].find((x) => x.name === name);
      return hit ? brief(hit) : null;
    },
    createCampaign: (spec) =>
      write('createCampaign', [spec], () => {
        const made: FakeCampaign = { id: `camp_${++c}_${uniq()}`, name: spec.name, status: 0, spec, leads: new Map(), activations: 0 };
        fake.campaigns.set(made.id, made);
        return brief(made);
      }),
    async addLeads(campaignId, leads) {
      const camp = fake.campaigns.get(campaignId);
      return write('addLeads', [campaignId, leads], () => {
        if (!camp) throw httpLike(`instantly addLeads: 404 no campaign ${campaignId} (fake)`, true, 404);
        const created: { email: string; id: string | null }[] = [];
        for (const lead of leads) {
          if ((opts.refuseLeads ?? []).includes(lead.email) || camp.leads.has(lead.email)) continue;
          const id = `lead_${++l}`;
          camp.leads.set(lead.email, { id, state: 'active', lead });
          created.push({ email: lead.email, id });
        }
        return { uploaded: created.length, created };
      });
    },
    activateCampaign: (campaignId) =>
      write('activateCampaign', [campaignId], () => {
        const camp = fake.campaigns.get(campaignId);
        if (camp) [camp.status, camp.activations] = [1, camp.activations + 1];
      }),
    pauseCampaign: (campaignId) =>
      write('pauseCampaign', [campaignId], () => {
        const camp = fake.campaigns.get(campaignId);
        if (camp) camp.status = 2;
      }),
    async listReplies(campaignId) {
      note('listReplies', [campaignId]);
      return fake.replies[campaignId] ?? [];
    },
    async listLeadStatuses(campaignId) {
      note('listLeadStatuses', [campaignId]);
      const held = [...(fake.campaigns.get(campaignId)?.leads ?? [])].map(([email, v]) => ({ email, state: v.state, id: v.id }));
      const over = fake.leadStatuses[campaignId] ?? [];
      return [...held.filter((h) => !over.some((o) => o.email === h.email)), ...over];
    },
  };
  return fake;
}

export interface FakeGenerate {
  fn: typeof generateJson;
  calls: { playbook: string; model: string | undefined; input: any }[];
}

/** A generateJson that answers from `respond` and records what it was asked. The answer is checked against the schema. */
export function fakeGenerate(respond: (call: { playbook: string; input: any }, nth: number) => unknown): FakeGenerate {
  const calls: FakeGenerate['calls'] = [];
  const fn = (async (opts: Parameters<typeof generateJson>[0]) => {
    calls.push({ playbook: opts.playbook, model: opts.model, input: opts.input });
    return opts.schema.parse(respond({ playbook: opts.playbook, input: opts.input }, calls.length));
  }) as typeof generateJson;
  return { fn, calls };
}

/** Honest, short drafts, one per angle. */
export const goodDrafts = (angles: { name: string }[], withLink: boolean, tag = '') => ({
  variants: angles.map((a) => ({
    angle: a.name,
    subject: `support replies and ${a.name}${tag}`,
    body:
      `Hi {{first_name}},\n\nI'm a founder exploring an idea about support replies, and I'm writing to you because you run support at {{company}}.` +
      `\n\nMy guess is that ${a.name} is the part that hurts most${tag}. How do you handle repeated answers today?` +
      (withLink ? `\n\nThere's a short page on what I'm thinking of here: {{link}}` : ''),
  })),
});

/** Run outreach so a real batch is waiting, as it would be in the engine. `decision: null` leaves it pending. */
export async function draftBatch(
  count: number,
  opts: { settings?: OutboundSettings; page?: boolean; decision?: 'approved' | 'rejected' | null; apollo?: ApolloClient } = {},
): Promise<{ t: Test; hypothesis: Hypothesis; page: Page | null; approval: Approval }> {
  const { test: t, hypothesis } = await seedTest(2);
  const page = opts.page ? await seedPage(t, hypothesis) : null;
  await seedProspects(t, hypothesis, count);
  const gen = fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
  await makeOutreach({ apollo: opts.apollo ?? fakeApollo(), generateJson: gen.fn, settings: { ...(opts.settings ?? SETTINGS), batchSize: count } })(await ctxFor(t));
  const [approval] = await pendingApprovals(t.id);
  if (opts.decision !== null) await decide(approval.id, opts.decision ?? 'approved');
  return { t, hypothesis, page, approval };
}

/** A test's outbound messages, oldest first. */
export const outMessages = (t: Test) => all<Message>("SELECT * FROM messages WHERE test_id = ? AND direction = 'out' ORDER BY created_at, id", t.id);

/** A fit judge that says every person fits, or answers from `judge`, and counts how many people it was shown. */
export function fakeFit(judge: (person: any) => { fit: 'yes' | 'no' | 'unknown'; reason: string } = () => ({ fit: 'yes', reason: 'The title and the industry match.' }), cannot: string[] = []) {
  const shown: any[] = [];
  const generateJson = (async (opts: any) => {
    if (opts.playbook !== 'prospect-fit') throw new Error(`the fake fit judge was asked for ${opts.playbook}`);
    shown.push(...opts.input.people);
    return { people: opts.input.people.map((p: any) => ({ n: p.n, ...judge(p) })), cannot_be_checked: cannot };
  }) as any;
  return { shown, generateJson };
}
