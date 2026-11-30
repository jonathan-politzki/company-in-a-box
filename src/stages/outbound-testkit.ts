// Fakes and seed data shared by the prospecting, outreach, send and signal tests.
// Nothing here reaches a real service.

import { config } from '../config';
import { all, getActiveHypothesis, getTest, insert, newId, now, one } from '../db';
import { decide, pendingApprovals } from '../gate';
import type { OutboundSettings } from '../guards';
import type { generateJson } from '../llm';
import type { ApolloClient, ApolloPerson, RevealRequest, RevealedPerson } from '../tools/apollo';
import type { CampaignSpec, InstantlyAccount, InstantlyCampaign, InstantlyClient, InstantlyLead, InstantlyLeadStatus, InstantlyReply, LeadState } from '../tools/instantly';
import { makeOutreach } from './outreach';
import type { Approval, Hypothesis, Icp, Message, Page, Prospect, StageContext, Test } from '../types';

export const ADDRESS = '548 Market St PMB 12345, San Francisco, CA 94104';

/**
 * Everything set, dry run. Tests override what they are about.
 * sharedSender is 'allow' here so the tests of drafting and sending that are
 * not about mailboxes can use the one shared mailbox; the production default
 * is 'refuse', and src/senders.test.ts tests each test's own mailbox.
 */
export const SETTINGS: OutboundSettings = {
  sendMode: 'dry_run',
  instantlySendingAccount: 'sam@send.pivot-test.dev',
  sharedSender: 'allow',
  protectedDomains: [],
  postalAddress: ADDRESS,
  senderName: 'Sam Founder',
  senderCompany: 'Pivot Labs',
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

export async function seedTest(angles = 2, over: Partial<Test> = {}): Promise<{ test: Test; hypothesis: Hypothesis }> {
  const t = now();
  const id = newId('t');
  await insert('tests', {
    id,
    slug: `idea-${uniq()}`,
    idea: 'A tool that drafts replies to support tickets',
    status: 'active',
    stage: 'prospects',
    budget_usd: 5,
    created_at: t,
    updated_at: t,
    ...over,
  });
  await insert('hypotheses', {
    id: newId('h'),
    test_id: id,
    parent_id: null,
    version: 1,
    status: 'active',
    icp_json: JSON.stringify(ICP),
    pain: 'Agents rewrite the same answers all day',
    offer: 'Drafted replies an agent approves',
    angles_json: JSON.stringify(
      [
        { name: 'time', pitch: 'Agents lose hours rewriting the same answers.' },
        { name: 'quality', pitch: 'New agents answer inconsistently for months.' },
        { name: 'cost', pitch: 'Headcount grows with ticket volume.' },
      ].slice(0, angles),
    ),
    success_criteria: '3 positive replies in 30 sends',
    kill_criteria: '0 positive replies in 30 sends',
    rationale: 'first guess',
    created_at: t,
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
    id: newId('pg'),
    test_id: test.id,
    hypothesis_id: hypothesis.id,
    slug: `page-${uniq()}`,
    title: 'Drafted replies for support teams',
    html: '<!doctype html><title>x</title>',
    status: 'draft',
    created_at: now(),
  });
}

/** Prospects as the prospects stage leaves them: found, from Apollo, no email yet. */
export async function seedProspects(test: Test, hypothesis: Hypothesis, count: number, over: Partial<Prospect> = {}): Promise<Prospect[]> {
  const out: Prospect[] = [];
  const base = Date.now();
  for (let i = 0; i < count; i++) {
    const k = uniq();
    out.push(
      await insert<Prospect>('prospects', {
        id: newId('p'),
        test_id: test.id,
        hypothesis_id: hypothesis.id,
        name: `Person${i} L.`,
        first_name: `Person${i}`,
        title: 'Head of Support',
        company: `Company ${k}`,
        domain: `company-${k}.test`,
        email: null,
        linkedin_url: null,
        country: 'United States',
        source: 'apollo',
        source_id: `ap_${k}`,
        status: 'found',
        raw_json: null,
        // One millisecond apart, so "oldest first" is the order they were seeded in.
        created_at: new Date(base + i).toISOString(),
        ...over,
      }),
    );
  }
  return out;
}

export const prospectRow = async (id: string) => (await one<Prospect>('SELECT * FROM prospects WHERE id = ?', id))!;

/** An error shaped like the ones src/http.ts raises. `definite`: the provider refused, so nothing happened. */
export const httpLike = (message: string, definite: boolean, status = definite ? 422 : 0): Error => Object.assign(new Error(message), { definite, status });

export interface FakeApollo extends ApolloClient {
  searches: { page: number; relax: number }[];
  reveals: RevealRequest[][];
}

/**
 * `found(relax, page)` is what a search returns. A reveal gives each person
 * the work address <id>@<their domain>, unless `emailFor` says otherwise.
 * `fail(method, nth)` may return an error to throw instead of answering
 * (nth counts calls of that method from 1).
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
      const page = o.page ?? 1;
      const relax = o.relax ?? 0;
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
        out.push({
          id: r.id,
          firstName: r.firstName ?? 'Pat',
          lastName: 'Lee',
          name: `${r.firstName ?? 'Pat'} Lee`,
          title: 'Head of Support',
          company: r.company ?? 'Acme',
          domain: r.domain ?? 'acme.test',
          linkedinUrl: null,
          country: 'United States',
          raw: null,
          email: `${r.id}@${r.domain ?? 'acme.test'}`.toLowerCase(),
          emailStatus: 'verified',
          ...over,
        });
      }
      return { people: out, creditsUsed: out.filter((p) => p.email).length };
    },
  };
  return fake;
}

export const apolloPerson = (id: string, over: Partial<ApolloPerson> = {}): ApolloPerson => ({
  id,
  firstName: 'Pat',
  lastName: 'L.',
  name: 'Pat L.',
  title: 'Head of Support',
  company: `Co ${id}`,
  domain: `${id}.test`,
  linkedinUrl: null,
  country: 'United States',
  hasEmail: true,
  raw: { id },
  ...over,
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

/**
 * An Instantly account in memory. It keeps campaigns and their leads, so a
 * test can ask what really happened there (how many campaigns, who is in
 * them, how often each was added) whatever the stage believes.
 */
export function fakeInstantly(
  opts: {
    accountStatus?: number;
    accountEmail?: string;
    /** Every mailbox the account holds, in place of the one accountEmail names. */
    accounts?: InstantlyAccount[];
    /** Throws a plain error from this method, every time. */
    failOn?: 'createCampaign' | 'addLeads' | 'activateCampaign';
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
  /** Records the call; returns the fault to apply, after throwing the ones that happen before the action. */
  const note = (method: string, args: unknown[]): Fault | null => {
    fake.calls.push({ method, args });
    seen[method] = (seen[method] ?? 0) + 1;
    if (opts.failOn === method) throw new Error(`Instantly ${method} failed (fake)`);
    const f = fake.fault?.(method, seen[method]) ?? null;
    if (f === 'refuse') throw httpLike(`instantly ${method}: 422 refused (fake)`, true);
    if (f === 'lost-before') throw httpLike(`instantly ${method}: timed out (fake)`, false);
    return f;
  };
  const lost = (f: Fault | null, method: string) => {
    if (f === 'lost-after') throw httpLike(`instantly ${method}: timed out (fake)`, false);
  };
  const fake: FakeInstantly = {
    configured: opts.configured ?? true,
    calls: [],
    campaigns: new Map(),
    replies: {},
    leadStatuses: {},
    fault: opts.fault ?? null,
    async listAccounts() {
      note('listAccounts', []);
      if (opts.accounts) return opts.accounts;
      const status = opts.accountStatus ?? 1;
      return [{ email: opts.accountEmail ?? SETTINGS.instantlySendingAccount, status, statusText: status === 1 ? 'active' : 'paused', dailyLimit: 20, warmupScore: 100, warmupStatus: 1 }];
    },
    async listCampaigns() {
      note('listCampaigns', []);
      return [...fake.campaigns.values()].map(({ id, name, status }) => ({ id, name, status }));
    },
    async findCampaignByName(name) {
      note('findCampaignByName', [name]);
      const hit = [...fake.campaigns.values()].find((x) => x.name === name);
      return hit ? { id: hit.id, name: hit.name, status: hit.status } : null;
    },
    async createCampaign(spec) {
      const f = note('createCampaign', [spec]);
      const made: FakeCampaign = { id: `camp_${++c}_${uniq()}`, name: spec.name, status: 0, spec, leads: new Map(), activations: 0 };
      fake.campaigns.set(made.id, made);
      lost(f, 'createCampaign');
      return { id: made.id, name: made.name, status: 0 };
    },
    async addLeads(campaignId, leads) {
      const f = note('addLeads', [campaignId, leads]);
      const camp = fake.campaigns.get(campaignId);
      if (!camp) throw httpLike(`instantly addLeads: 404 no campaign ${campaignId} (fake)`, true, 404);
      const created: { email: string; id: string | null }[] = [];
      for (const lead of leads) {
        if ((opts.refuseLeads ?? []).includes(lead.email) || camp.leads.has(lead.email)) continue;
        const id = `lead_${++l}`;
        camp.leads.set(lead.email, { id, state: 'active', lead });
        created.push({ email: lead.email, id });
      }
      lost(f, 'addLeads');
      return { uploaded: created.length, created };
    },
    async activateCampaign(campaignId) {
      const f = note('activateCampaign', [campaignId]);
      const camp = fake.campaigns.get(campaignId);
      if (camp) {
        camp.status = 1;
        camp.activations++;
      }
      lost(f, 'activateCampaign');
    },
    async pauseCampaign(campaignId) {
      const f = note('pauseCampaign', [campaignId]);
      const camp = fake.campaigns.get(campaignId);
      if (camp) camp.status = 2;
      lost(f, 'pauseCampaign');
    },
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
  const settings = opts.settings ?? SETTINGS;
  const { test: t, hypothesis } = await seedTest(2);
  const page = opts.page ? await seedPage(t, hypothesis) : null;
  await seedProspects(t, hypothesis, count);
  const gen = fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
  await makeOutreach({ apollo: opts.apollo ?? fakeApollo(), generateJson: gen.fn, settings: { ...settings, batchSize: count } })(await ctxFor(t));
  const [approval] = await pendingApprovals(t.id);
  if (opts.decision !== null) await decide(approval.id, opts.decision ?? 'approved');
  return { t, hypothesis, page, approval };
}

/** A test's outbound messages, oldest first. */
export const outMessages = (t: Test) => all<Message>("SELECT * FROM messages WHERE test_id = ? AND direction = 'out' ORDER BY created_at, id", t.id);

/** A mailbox as Instantly lists it: active and warm unless told otherwise. */
export const account = (email: string, over: Partial<InstantlyAccount> = {}): InstantlyAccount => ({
  email,
  status: 1,
  statusText: 'active',
  dailyLimit: 20,
  warmupScore: 100,
  warmupStatus: 1,
  ...over,
});
