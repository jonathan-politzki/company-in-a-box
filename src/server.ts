// The API process: JSON under /api, health and metrics at the root, and the
// built dashboard for every other path. The public edge (landing pages,
// sign-ups, tracked links, webhooks) lives in src/public.ts; it is mounted
// here only in `pivot serve`, where one process does everything.
//
// Every /api request belongs to a workspace (src/auth.ts) and can only read
// or change that workspace's tests, approvals and learnings. A test id from
// another workspace is a 404, the same as one that does not exist.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { authenticate, DEFAULT_WORKSPACE, type Principal } from './auth';
import { pauseActiveCampaigns } from './campaigns';
import { deskReport } from './deskreport';
import { addRepo, dismissRepo, getRepo, listRepos } from './repos/store';
import { config } from './config';
import { allowSending, sendingStopped, stopSending } from './control';
import { all, count, insertIfAbsent, now, one, run, suppress, tx } from './db';
import { resolveEffect, type EffectRow } from './effects';
import { concludeTest, createTest, createTests, pauseTest, promoteTest, resumeTest, runNow } from './engine';
import { decide, getApproval, pendingApprovals } from './gate';
import { graduate } from './graduate';
import { dismissCandidate, fileCandidate, getCandidate, listCandidates, startFromCandidate } from './ideas';
import { resetBreaker } from './http';
import { enqueue, queueStats, type Job } from './jobs';
import { pageUrl, trackedUrl } from './links';
import { log } from './log';
import { sentToday, testMetrics } from './metrics';
import { currentPlaybook, listPlaybooks, playbookHistory, rollbackPlaybook } from './playbooks';
import { MARKET_STAGES, wilsonLower } from './portfolio';
import { cleanHost, publicApp } from './public';
import { KINDS, scoreboard, SORTS, STAGES as ALL_STAGES, type Sort } from './scoreboard';
import { getSenderProfile, MAX_FACT_CHARS, MAX_FACTS, setSenderProfile, type SenderProfile } from './sender';
import {
  assignSender,
  DOMAIN_COOLDOWN_DAYS,
  heldBy,
  identityByEmail,
  listIdentities,
  READY_WARMUP_SCORE,
  releaseSender,
  resumeIdentity,
  retireIdentity,
  sendsFrom,
  syncIdentities,
  type IdentityView,
  type SyncResult,
} from './senders';
import type {
  Approval,
  BatchSender,
  CandidateEvidence,
  EventRow,
  HypothesisRow,
  IdeaCandidate,
  Learning,
  LicenseClass,
  Message,
  Page,
  PanelPersona,
  PanelResponse,
  PlaybookChangePayload,
  Prospect,
  Repo,
  ResearchNote,
  Run,
  SendBatchPayload,
  Stage,
  Test,
  TestKind,
  TestStatus,
  Variant,
  Verdict,
} from './types';

const VERDICTS: Verdict[] = ['pull', 'no_pull', 'inconclusive'];
const RUNNABLE = new Set<string>(['research', 'hypothesize', 'panel', 'screen', 'page', 'prospects', 'outreach', 'send', 'signal', 'learn']);
const MAX_IDEA_CHARS = 4000;
const MAX_NOTE_CHARS = 4000;
const MAX_LOG_CHARS = 40_000;
/** Ideas accepted in one bulk request. Larger lists are sent in several requests. */
export const MAX_BULK_IDEAS = 500;

type Env = { Variables: { who: Principal } };
type Ctx = Context<Env>;

export class ApiError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 501,
    message: string,
  ) {
    super(message);
  }
}

const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ');
const today = () => new Date().toISOString().slice(0, 10);

function safeParse<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

// ---------- finding things inside a workspace ----------

/** A test of this workspace by id or slug. Tests of other workspaces do not exist as far as the caller can tell. */
export const findTest = (workspaceId: string, idOrSlug: string): Promise<Test | undefined> =>
  one<Test>('SELECT * FROM tests WHERE workspace_id = ? AND (id = ? OR slug = ?) ORDER BY (id = ?) DESC LIMIT 1', workspaceId, idOrSlug, idOrSlug, idOrSlug);

async function needTest(workspaceId: string, idOrSlug: string): Promise<Test> {
  const test = await findTest(workspaceId, idOrSlug);
  if (!test) throw new ApiError(404, `No test ${idOrSlug}`);
  return test;
}

async function needApproval(workspaceId: string, id: string): Promise<Approval> {
  const a = await getApproval(id);
  if (!a || a.workspace_id !== workspaceId) throw new ApiError(404, `No approval ${id}`);
  return a;
}

// ---------- signal, in plain words ----------

export interface SignalExplained {
  sent: number;
  /** Positive replies plus sign-ups. */
  responses: number;
  /** responses / sent, or null before anything was sent. */
  rate: number | null;
  /** The cautious end of the 95% interval: the signal score. */
  lower: number | null;
  text: string;
}

/** One decimal under 10%, none above: 0.092 is "9.2%", 0.113 is "11%". */
const pct = (x: number) => (x > 0 && x < 0.0005 ? 'under 0.1%' : `${x * 100 < 9.95 ? Number((x * 100).toFixed(1)) : Math.round(x * 100)}%`);

/** "6 positive responses out of 25 sent; cautiously at least 11%". */
export function explainSignal(m: { sent: number; positive: number; signups: number }): SignalExplained {
  if (m.sent <= 0) return { sent: 0, responses: 0, rate: null, lower: null, text: 'No email has been sent for this test yet, so there is no signal to score.' };
  const responses = Math.min(m.sent, m.positive + m.signups);
  const lower = wilsonLower(responses, m.sent);
  const text =
    responses === 0
      ? `No positive responses out of ${m.sent} sent.`
      : `${responses} positive response${responses === 1 ? '' : 's'} out of ${m.sent} sent; cautiously at least ${pct(lower)}.`;
  return { sent: m.sent, responses, rate: responses / m.sent, lower, text };
}

// ---------- shapes the API returns ----------

type OpenJob = Pick<Job, 'id' | 'status' | 'run_at' | 'attempts' | 'max_attempts' | 'last_error'>;

const openJob = (testId: string) =>
  one<OpenJob>("SELECT id, status, run_at, attempts, max_attempts, last_error FROM jobs WHERE test_id = ? AND kind = 'stage' AND status IN ('queued', 'running') LIMIT 1", testId);

async function testFlags(test: Test) {
  const [pending, uncertain, job] = await Promise.all([
    count("SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending' AND test_id = ?", test.id),
    count("SELECT COUNT(*)::int AS n FROM effects WHERE status = 'uncertain' AND test_id = ?", test.id),
    openJob(test.id),
  ]);
  const open = test.status !== 'concluded';
  const needsReason = !open ? null : pending > 0 ? 'approval' : uncertain > 0 ? 'uncertain_effect' : test.status === 'paused' && test.pause_reason ? 'paused' : test.stage === 'desk_done' ? 'desk_done' : null;
  return {
    flags: {
      pendingApprovals: pending,
      uncertainEffects: uncertain,
      needsMe: needsReason !== null,
      needsReason,
      waitingOnYou: open && pending > 0,
      running: job?.status === 'running',
      nextRunAt: job?.status === 'queued' ? job.run_at : null,
      jobAttempts: job?.attempts ?? null,
    },
    job: job ?? null,
  };
}

/** One test with its headline numbers: what create, pause, resume and so on answer with. */
async function testSummary(test: Test) {
  const [{ byVariant: _byVariant, ...metrics }, { flags }] = await Promise.all([testMetrics(test.id), testFlags(test)]);
  return { ...test, metrics, ...flags, icpSummary: null as string | null };
}

/** Why a test is not moving right now, in a sentence a person can act on. */
async function whyWaiting(test: Test, job: OpenJob | null, pending: number, uncertain: number): Promise<string | null> {
  if (test.status === 'concluded') return null;
  if (uncertain > 0) return 'Stopped: it is not known whether an outside action happened. Check it below, resolve it, then resume the test.';
  if (test.status === 'paused') return `Paused${test.pause_reason ? `: ${test.pause_reason}` : '.'} Resume it to continue.`;
  if (test.stage === 'awaiting_approval' || pending > 0) return 'Waiting for your decision on what it wants to send.';
  if (test.stage === 'desk_done') return 'The desk check is finished and nothing was sent. Read the report, then promote it to the market or conclude it.';
  if (test.stage === 'awaiting_capacity') {
    const [inMarket, ahead] = await Promise.all([
      count(`SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = ? AND status = 'active' AND stage IN (${marks(MARKET_STAGES.length)})`, test.workspace_id, ...MARKET_STAGES),
      count(
        "SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = ? AND status = 'active' AND stage = 'awaiting_capacity' AND id <> ? AND (COALESCE(desk_score, -1) > ? OR (COALESCE(desk_score, -1) = ? AND created_at < ?))",
        test.workspace_id,
        test.id,
        test.desk_score ?? -1,
        test.desk_score ?? -1,
        test.created_at,
      ),
    ]);
    return `Scored and waiting for a place in the market: ${inMarket} of ${config.maxInMarket} places are in use, and ${ahead === 0 ? 'it is next in line' : `${ahead} test${ahead === 1 ? ' is' : 's are'} ahead of it`}.`;
  }
  if (!job) return 'Nothing is queued for this test. Use "Run next stage now" to queue it.';
  if (job.status === 'running') return `Running now (attempt ${job.attempts} of ${job.max_attempts}).`;
  if (job.run_at > now()) {
    if (job.attempts > 0 && job.last_error) return `The last attempt failed (${job.last_error.slice(0, 300)}). It tries again at the time shown; attempt ${job.attempts + 1} of ${job.max_attempts}.`;
    if (test.stage === 'signal') return `Collecting replies and page visits. It looks again at the time shown, and decides what to change once the ${config.signalWindowHours}-hour window closes.`;
    return 'Waiting until the time shown before its next stage.';
  }
  return 'Queued. It starts as soon as a worker is free; if nothing happens, check that a worker is running.';
}

/** What a person should look at before settling an action whose outcome is unknown. */
export function whatToCheck(e: Pick<EffectRow, 'kind' | 'provider'>): string {
  const what = e.kind.replace(/^[a-z0-9_-]+\./i, '').replace(/[._]/g, ' ');
  const where =
    e.provider === 'instantly'
      ? 'Open Instantly and look at the campaigns and leads for this test.'
      : e.provider === 'apollo'
        ? "Open Apollo and look at the credit usage and recent activity for this account."
        : `Open your ${e.provider} account and look at its recent activity.`;
  return `${where} You are checking whether "${what}" went through. If it did, choose "It happened"; a later step may need what it produced (an id, for example), which you can paste as JSON. If it did not, choose "It did not happen" and Pivot will do it again. Then resume the test.`;
}

type EffectWithTest = EffectRow & { test_slug: string | null; test_idea: string | null };

function effectView(e: EffectWithTest | EffectRow) {
  const t = e as EffectWithTest;
  return {
    id: e.id,
    key: e.idempotency_key,
    kind: e.kind,
    provider: e.provider,
    status: e.status,
    uncertain: e.status === 'uncertain',
    error: e.error,
    costUsd: e.cost_usd,
    request: e.request_json ? (e.request_json.length > 2000 ? `${e.request_json.slice(0, 2000)}…` : e.request_json) : null,
    hasResult: !!e.response_json && e.response_json !== 'null',
    createdAt: e.created_at,
    finishedAt: e.finished_at,
    check: e.status === 'uncertain' ? whatToCheck(e) : null,
    test: e.test_id ? { id: e.test_id, slug: t.test_slug ?? null, idea: t.test_idea ?? null } : null,
  };
}

/** Effects a caller may see: those of their workspace's tests; the operator also sees ones tied to no test. */
function effectsOf(who: Principal, where: string, ...params: (string | number)[]): Promise<EffectWithTest[]> {
  return all<EffectWithTest>(
    `SELECT e.*, t.slug AS test_slug, t.idea AS test_idea
       FROM effects e LEFT JOIN tests t ON t.id = e.test_id
      WHERE (t.workspace_id = ? OR (e.test_id IS NULL AND ? = 1)) AND ${where}`,
    who.workspaceId,
    who.operator ? 1 : 0,
    ...params,
  );
}

// ---------- custom domains ----------

/** A clean host name, or the reason it is not one. Lower case, no scheme, port or path. */
export function cleanHostname(raw: unknown): { hostname: string } | { problem: string } {
  if (typeof raw !== 'string') return { problem: 'Give the domain as text, like "www.example.com".' };
  const h = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return { problem: 'Give a domain, like "www.example.com".' };
  if (/[/:@\s?#]/.test(h)) return { problem: 'Give only the host name: no "https://", port or path.' };
  if (h.length > 253) return { problem: 'That host name is too long.' };
  const labels = h.split('.');
  if (labels.length < 2) return { problem: 'A domain needs at least two parts, like "example.com".' };
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return { problem: 'A host name is made of letters, digits and hyphens, separated by dots.' };
  const tld = labels[labels.length - 1];
  if (!/^[a-z][a-z0-9-]*[a-z0-9]$/.test(tld)) return { problem: 'That is an address, not a domain name.' };
  if (['localhost', 'local', 'internal', 'invalid', 'test', 'example'].includes(tld)) return { problem: `".${tld}" is not a public domain.` };
  let own = '';
  try {
    own = new URL(config.publicBaseUrl).hostname.toLowerCase();
  } catch {
    /* no base url to protect */
  }
  if (own && h === own) return { problem: "That is Pivot's own public address." };
  return { hostname: h };
}

interface DomainRow {
  hostname: string;
  test_id: string;
  status: 'pending' | 'active';
  created_at: string;
}

export const domainsOf = (testId: string) => all<DomainRow>('SELECT * FROM domains WHERE test_id = ? ORDER BY created_at, hostname', testId);

/** Record a host name for a test as pending. Nothing is served on it until it is marked active. */
export async function attachDomain(test: Test, raw: unknown): Promise<DomainRow> {
  const cleaned = cleanHostname(raw);
  if ('problem' in cleaned) throw new ApiError(400, cleaned.problem);
  const made = await insertIfAbsent('domains', { hostname: cleaned.hostname, test_id: test.id, status: 'pending', created_at: now() });
  const row = (await one<DomainRow>('SELECT * FROM domains WHERE hostname = ?', cleaned.hostname))!;
  if (!made && row.test_id !== test.id) throw new ApiError(409, `${cleaned.hostname} is already attached to another test.`);
  return row;
}

/** The explicit second step: say that DNS points here and the page should be served on this name. */
export async function activateDomain(test: Test, raw: unknown): Promise<DomainRow> {
  const cleaned = cleanHostname(raw);
  if ('problem' in cleaned) throw new ApiError(400, cleaned.problem);
  const changed = await run("UPDATE domains SET status = 'active' WHERE hostname = ? AND test_id = ?", cleaned.hostname, test.id);
  if (!changed) throw new ApiError(404, `${cleaned.hostname} is not attached to this test.`);
  return (await one<DomainRow>('SELECT * FROM domains WHERE hostname = ?', cleaned.hostname))!;
}

export async function detachDomain(test: Test, raw: unknown): Promise<void> {
  const cleaned = cleanHostname(raw);
  if ('problem' in cleaned) throw new ApiError(400, cleaned.problem);
  const changed = await run('DELETE FROM domains WHERE hostname = ? AND test_id = ?', cleaned.hostname, test.id);
  if (!changed) throw new ApiError(404, `${cleaned.hostname} is not attached to this test.`);
}

// ---------- one test in full ----------

export async function testDetail(who: Principal, test: Test) {
  const [hypRows, notes, pageRows, prospects, metrics, variantRows, messageRows, eventRows, runRows, approvalRows, learnings, effects, domains, f] = await Promise.all([
    all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version, created_at', test.id),
    all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at', test.id),
    all<Omit<Page, 'html'>>("SELECT id, test_id, hypothesis_id, slug, title, status, created_at FROM pages WHERE test_id = ? ORDER BY (status <> 'retired') DESC, created_at DESC LIMIT 1", test.id),
    all<Omit<Prospect, 'raw_json'>>(
      'SELECT id, test_id, hypothesis_id, name, first_name, title, company, domain, email, linkedin_url, country, source, source_id, status, created_at FROM prospects WHERE test_id = ? ORDER BY created_at LIMIT 1000',
      test.id,
    ),
    testMetrics(test.id),
    all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY created_at, label', test.id),
    all<Message>('SELECT * FROM messages WHERE test_id = ? ORDER BY COALESCE(sent_at, created_at) DESC, created_at DESC, id LIMIT 1000', test.id),
    all<EventRow>('SELECT * FROM events WHERE test_id = ? ORDER BY created_at DESC, id LIMIT 50', test.id),
    all<Run>('SELECT * FROM runs WHERE test_id = ? ORDER BY started_at DESC, id DESC LIMIT 200', test.id),
    all<Approval>('SELECT * FROM approvals WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 200', test.id),
    all<Learning>('SELECT * FROM learnings WHERE test_id = ? ORDER BY created_at DESC', test.id),
    all<EffectRow>('SELECT * FROM effects WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 200', test.id),
    domainsOf(test.id),
    testFlags(test),
  ]);
  const [origin, repos, panel, candidates, children, from] = await Promise.all([
    originOf(test),
    reposOf(test.id),
    panelOf(test),
    test.kind === 'discovery' ? candidateViews(await all<IdeaCandidate>('SELECT * FROM idea_candidates WHERE source_test_id = ? ORDER BY score DESC NULLS LAST, created_at DESC LIMIT 200', test.id)) : [],
    all<Pick<Test, 'id' | 'slug' | 'idea' | 'stage' | 'status' | 'desk_score' | 'signal_score'>>('SELECT id, slug, idea, stage, status, desk_score, signal_score FROM tests WHERE parent_test_id = ? ORDER BY created_at DESC LIMIT 200', test.id),
    sendsFrom(test),
  ]);

  const hypotheses = hypRows.map((row) => {
    const icp = safeParse(row.icp_json, { summary: '', titles: [], seniorities: [], industries: [], companySizes: [], locations: [], keywords: [] });
    const angles = safeParse(row.angles_json, [] as { name: string; pitch: string }[]);
    const { icp_json: _i, angles_json: _a, ...rest } = row;
    return { ...rest, icp, angles };
  });

  const page = pageRows[0] ? { ...pageRows[0], url: pageUrl(pageRows[0].slug) } : null;
  const prospectById = new Map(prospects.map((p) => [p.id, p]));
  const metricsByVariant = new Map(metrics.byVariant.map((m) => [m.variantId, m]));
  const variantById = new Map(variantRows.map((v) => [v.id, v]));

  const messages = messageRows.map((m) => {
    const p = m.prospect_id ? prospectById.get(m.prospect_id) : undefined;
    const v = m.variant_id ? variantById.get(m.variant_id) : undefined;
    return { ...m, prospect: p ? { id: p.id, name: p.name, title: p.title, company: p.company, email: p.email } : null, variantLabel: v?.label ?? null };
  });

  const signal = explainSignal(metrics);
  const waiting = await whyWaiting(test, f.job, f.flags.pendingApprovals, f.flags.uncertainEffects);

  return {
    test: { ...test, ...f.flags },
    portfolio: {
      deskScore: test.desk_score,
      deskScoreReason: test.desk_score_reason,
      /** The stored score, written when the signal stage last ran. */
      signalScore: test.signal_score,
      /** The same sum on the numbers as they are now, with the sentence that explains it. */
      signal,
      takeoffAt: test.takeoff_at,
      promotedAt: test.promoted_at,
      takeoffRule: { minSent: config.takeoffMinSent, bar: config.takeoffBar },
      inMarket: test.status === 'active' && (MARKET_STAGES as readonly string[]).includes(test.stage),
    },
    job: f.job ? { status: f.job.status, runAt: f.job.run_at, attempts: f.job.attempts, maxAttempts: f.job.max_attempts, lastError: f.job.last_error } : null,
    waiting,
    hypotheses,
    notes,
    page,
    prospects,
    variants: variantRows.map((v) => ({ ...v, metrics: metricsByVariant.get(v.id) ?? null })),
    metrics,
    messages,
    events: {
      pageViews: metrics.pageViews,
      linkClicks: metrics.linkClicks,
      signups: metrics.signups,
      recent: eventRows.map((e) => ({ id: e.id, kind: e.kind, variant_id: e.variant_id, prospect_id: e.prospect_id, data: safeParse<Record<string, unknown> | null>(e.data_json, null), created_at: e.created_at })),
    },
    runs: runRows.map((r) => ({ ...r, log: r.log.length > MAX_LOG_CHARS ? `[earlier lines left out]\n${r.log.slice(-MAX_LOG_CHARS)}` : r.log })),
    approvals: approvalRows.map((a) => {
      const { payload_json, ...rest } = a;
      const payload = safeParse<Partial<SendBatchPayload>>(payload_json, {});
      return { ...rest, messageCount: a.kind === 'send_batch' ? (payload.messageIds?.length ?? 0) : null, sender: a.kind === 'send_batch' ? batchSenderOf(payload) : null };
    }),
    learnings,
    effects: effects.map((e) => effectView({ ...e, test_slug: test.slug, test_idea: test.idea })),
    domains,
    /** The mailbox this test's email goes from (its own, one domain per test), or why it has none. */
    sendsFrom: from,
    /** How the test started and what it came from. */
    origin,
    /** Open-source projects attached to it: the one being sold (subject) and ones it could build on (foundation). */
    repos,
    /** The synthetic panel's read. Synthetic: never market evidence. Null before the panel ran. */
    panel,
    /** For a discovery test: the problems people named, filed as idea candidates. */
    candidates,
    /** Tests started from this one's candidates. */
    children,
    canGraduate: true,
    operator: who.operator,
  };
}

/** The mailbox a send_batch payload names, read defensively. */
function batchSenderOf(payload: Partial<SendBatchPayload>): BatchSender | null {
  const s = payload.sender as Partial<BatchSender> | null | undefined;
  if (!s || typeof s.email !== 'string') return null;
  return { email: s.email, domain: typeof s.domain === 'string' ? s.domain : s.email.split('@')[1] ?? '', identityId: typeof s.identityId === 'string' ? s.identityId : null, shared: s.shared === true };
}

/** Everything a person needs to judge one approval. A fixed number of queries, however large the batch. */
export async function approvalDetail(a: Approval) {
  const { payload_json, ...rest } = a;
  const testRow = a.test_id ? await one<Test>('SELECT * FROM tests WHERE id = ?', a.test_id) : undefined;
  const test = testRow ? { id: testRow.id, slug: testRow.slug, idea: testRow.idea, status: testRow.status } : null;

  if (a.kind === 'send_batch') {
    const payload = safeParse<Partial<SendBatchPayload>>(payload_json, {});
    const messageIds = (Array.isArray(payload.messageIds) ? payload.messageIds : []).filter((x): x is string => typeof x === 'string');
    const variantIds = (Array.isArray(payload.variantIds) ? payload.variantIds : []).filter((x): x is string => typeof x === 'string');
    const messageRows = messageIds.length ? await all<Message>(`SELECT * FROM messages WHERE id IN (${marks(messageIds.length)})`, ...messageIds) : [];
    const prospectIds = [...new Set(messageRows.map((m) => m.prospect_id).filter((x): x is string => !!x))];
    const allVariantIds = [...new Set([...variantIds, ...messageRows.map((m) => m.variant_id).filter((x): x is string => !!x)])];
    const [prospectRows, variantRows, pageRow] = await Promise.all([
      prospectIds.length ? all<Prospect>(`SELECT * FROM prospects WHERE id IN (${marks(prospectIds.length)})`, ...prospectIds) : [],
      allVariantIds.length ? all<Variant>(`SELECT * FROM variants WHERE id IN (${marks(allVariantIds.length)})`, ...allVariantIds) : [],
      typeof payload.pageId === 'string' ? one<Page>('SELECT * FROM pages WHERE id = ?', payload.pageId) : undefined,
    ]);
    const messageById = new Map(messageRows.map((m) => [m.id, m]));
    const prospectById = new Map(prospectRows.map((p) => [p.id, p]));
    const variantById = new Map(variantRows.map((v) => [v.id, v]));
    const messages = messageIds
      .map((id) => messageById.get(id))
      .filter((m): m is Message => !!m)
      .map((m) => {
        const p = m.prospect_id ? prospectById.get(m.prospect_id) : undefined;
        const v = m.variant_id ? variantById.get(m.variant_id) : undefined;
        return {
          id: m.id,
          subject: m.subject,
          body: m.body,
          status: m.status,
          channel: m.channel,
          trackedUrl: trackedUrl(m.id),
          recipient: p ? { name: p.name, title: p.title, company: p.company, email: p.email, country: p.country, linkedin_url: p.linkedin_url } : null,
          variant: v ? { id: v.id, label: v.label, angle: v.angle } : null,
        };
      });
    return {
      ...rest,
      test,
      batch: {
        messages,
        variants: variantIds
          .map((id) => variantById.get(id))
          .filter((v): v is Variant => !!v)
          .map((v) => ({ id: v.id, label: v.label, angle: v.angle, subject: v.subject, body: v.body })),
        page: pageRow ? { id: pageRow.id, title: pageRow.title, slug: pageRow.slug, url: pageUrl(pageRow.slug) } : null,
        heldCount: messages.filter((m) => m.status === 'held').length,
        /** The mailbox the batch was drafted to go from; null when the test had none. */
        sender: batchSenderOf(payload),
        /** What the test holds now, when it differs from the approval or the approval named none. */
        senderNow: testRow ? ((await heldBy(testRow.id))?.identity.email ?? null) : null,
      },
      playbookChange: null,
    };
  }

  const p = safeParse<Partial<PlaybookChangePayload> & { previousContent?: string }>(payload_json, {});
  const name = typeof p.playbook === 'string' ? p.playbook : '';
  // Once decided, "before" is what was in force at that moment (recorded with the decision);
  // while pending, it is what is in force now.
  let before = '';
  if (a.status !== 'pending' && typeof p.previousContent === 'string') before = p.previousContent;
  else if (/^[a-z0-9-]+$/.test(name)) before = await currentPlaybook(name).catch(() => '');
  return { ...rest, test, batch: null, playbookChange: { playbook: name, reason: p.reason ?? '', before, after: p.newContent ?? '' } };
}

/**
 * A person ends a test. Anything still waiting for a decision on it is
 * rejected, so held emails are cancelled rather than left in the inbox.
 */
export async function concludeByPerson(test: Test, verdict: Verdict, reason: string): Promise<Test> {
  for (const a of await pendingApprovals(test.id)) await decide(a.id, 'rejected', 'The test was concluded before this was decided.');
  await concludeTest(test.id, verdict, reason);
  return (await one<Test>('SELECT * FROM tests WHERE id = ?', test.id))!;
}

/** Pending approvals of one workspace, oldest first. */
export const pendingIn = (workspaceId: string, limit = 100) =>
  all<Approval>("SELECT * FROM approvals WHERE workspace_id = ? AND status = 'pending' ORDER BY created_at, id LIMIT ?", workspaceId, limit);

const LOCAL: Principal = { workspaceId: DEFAULT_WORKSPACE, via: 'loopback', operator: true };

export async function statusReport(who: Principal = LOCAL) {
  const missing: string[] = [];
  if (!config.instantlyApiKey) missing.push('INSTANTLY_API_KEY');
  // Each test sends from its own mailbox; the shared one is a setting only when it is allowed.
  if (config.sharedSender === 'allow' && !config.instantlySendingAccount) missing.push('INSTANTLY_SENDING_ACCOUNT');
  if (!config.postalAddress) missing.push('OUTBOUND_POSTAL_ADDRESS');
  if (!config.senderName) missing.push('SENDER_NAME');
  const [sent, pending, stopped, newIdeas, readyMailboxes] = await Promise.all([
    sentToday(),
    count("SELECT COUNT(*)::int AS n FROM approvals WHERE workspace_id = ? AND status = 'pending'", who.workspaceId),
    sendingStopped(),
    count("SELECT COUNT(*)::int AS n FROM idea_candidates WHERE workspace_id = ? AND status = 'new'", who.workspaceId),
    count("SELECT COUNT(*)::int AS n FROM sending_identities WHERE workspace_id = ? AND status = 'ready'", who.workspaceId),
  ]);
  return {
    sendMode: config.sendMode,
    /** True when approving a batch sends real email. */
    live: config.sendMode === 'instantly',
    /** The reason all sending is stopped, or null when it is not. */
    sendingStopped: stopped,
    limits: {
      dailySendCap: config.dailySendCap,
      batchSize: config.batchSize,
      testBudgetUsd: config.testBudgetUsd,
      maxCycles: config.maxCycles,
      signalWindowHours: config.signalWindowHours,
      maxInMarket: config.maxInMarket,
      takeoffMinSent: config.takeoffMinSent,
      takeoffBar: config.takeoffBar,
      maxBulkIdeas: MAX_BULK_IDEAS,
    },
    sentToday: sent,
    keys: { anthropic: !!config.anthropicApiKey, exa: !!config.exaApiKey, apollo: !!config.apolloApiKey, instantly: !!config.instantlyApiKey },
    sending: {
      sendingAccount: !!config.instantlySendingAccount,
      /** "allow": a test with no mailbox of its own may send from the shared one. */
      sharedSender: config.sharedSender,
      /** How many domains are protected (PIVOT_PROTECTED_DOMAINS). The names are on /api/senders. */
      protectedDomains: config.protectedDomains.length,
      /** Mailboxes of this workspace ready to be given to a test. */
      readyMailboxes,
      postalAddress: !!config.postalAddress,
      senderName: !!config.senderName,
      /** Names of settings still needed for real sending. Names only, never values. */
      missing,
    },
    auth: who.via === 'loopback' ? ('loopback' as const) : ('token' as const),
    workspace: who.workspaceId,
    operator: who.operator,
    pendingApprovals: pending,
    /** Idea candidates from the market that nobody has started or dismissed. */
    newIdeas,
    time: now(),
  };
}

// ---------- the system: queue, breakers, uncertain effects, sends, spend ----------

interface BreakerRow {
  provider: string;
  failures: number;
  window_started_at: string | null;
  open_until: string | null;
  updated_at: string;
}

export async function breakers() {
  const t = now();
  return (await all<BreakerRow>('SELECT * FROM provider_state ORDER BY provider')).map((b) => ({
    provider: b.provider,
    open: !!b.open_until && b.open_until > t,
    openUntil: b.open_until && b.open_until > t ? b.open_until : null,
    recentFailures: b.failures,
    updatedAt: b.updated_at,
  }));
}

export const deadJobs = (limit = 100) =>
  all<Job & { test_slug: string | null; test_idea: string | null }>(
    `SELECT j.*, t.slug AS test_slug, t.idea AS test_idea FROM jobs j LEFT JOIN tests t ON t.id = j.test_id
      WHERE j.status = 'dead' ORDER BY j.finished_at DESC NULLS LAST, j.id LIMIT ?`,
    limit,
  );

export async function systemReport(who: Principal = LOCAL) {
  const ws = who.workspaceId;
  const day = today();
  const [stopped, sent, spend, spendToday, llm, effectRows, uncertain, queue, dead, brk] = await Promise.all([
    sendingStopped(),
    sentToday(),
    one<{ spent: number | null; budget: number | null }>('SELECT SUM(spent_usd) AS spent, SUM(budget_usd) AS budget FROM tests WHERE workspace_id = ?', ws),
    one<{ usd: number | null }>('SELECT SUM(r.cost_usd) AS usd FROM runs r JOIN tests t ON t.id = r.test_id WHERE t.workspace_id = ? AND r.started_at >= ?', ws, day),
    one<{ calls: number; failed: number; usd: number | null; calls_today: number; usd_today: number | null }>(
      `SELECT COUNT(*)::int AS calls, COUNT(*) FILTER (WHERE c.ok = 0)::int AS failed, SUM(c.cost_usd) AS usd,
              COUNT(*) FILTER (WHERE c.created_at >= ?)::int AS calls_today, SUM(c.cost_usd) FILTER (WHERE c.created_at >= ?) AS usd_today
         FROM llm_calls c JOIN tests t ON t.id = c.test_id WHERE t.workspace_id = ?`,
      day,
      day,
      ws,
    ),
    all<{ status: string; n: number }>('SELECT e.status, COUNT(*)::int AS n FROM effects e JOIN tests t ON t.id = e.test_id WHERE t.workspace_id = ? GROUP BY e.status', ws),
    effectsOf(who, "e.status = 'uncertain' ORDER BY e.created_at DESC, e.id LIMIT 100"),
    who.operator ? queueStats() : null,
    who.operator ? deadJobs(50) : null,
    who.operator ? breakers() : null,
  ]);
  const effects: Record<string, number> = { pending: 0, done: 0, failed: 0, uncertain: 0 };
  for (const r of effectRows) effects[r.status] = Number(r.n);
  return {
    operator: who.operator,
    stop: { stopped: stopped !== null, reason: stopped },
    sends: { today: sent, cap: config.dailySendCap, mode: config.sendMode, live: config.sendMode === 'instantly' },
    spend: { todayUsd: Number(spendToday?.usd ?? 0), totalUsd: Number(spend?.spent ?? 0), budgetUsd: Number(spend?.budget ?? 0) },
    llm: { calls: Number(llm?.calls ?? 0), failed: Number(llm?.failed ?? 0), costUsd: Number(llm?.usd ?? 0), callsToday: Number(llm?.calls_today ?? 0), costTodayUsd: Number(llm?.usd_today ?? 0) },
    effects,
    uncertain: uncertain.map(effectView),
    /** Shared by every workspace; null unless you operate this Pivot. */
    queue,
    deadJobs:
      dead?.map((j) => ({
        id: j.id,
        kind: j.kind,
        attempts: j.attempts,
        maxAttempts: j.max_attempts,
        lastError: j.last_error,
        finishedAt: j.finished_at,
        test: j.test_id ? { id: j.test_id, slug: j.test_slug, idea: j.test_idea } : null,
      })) ?? null,
    breakers: brk,
    time: now(),
  };
}

const label = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

/** Everything an alert would be written against, in the Prometheus text format. Whole system, every workspace. */
export async function metricsText(): Promise<string> {
  const day = today();
  const t = now();
  const [queue, tests, takeoffs, inMarket, brk, effects, sent, spend, spendToday, llm, approvals, stopped] = await Promise.all([
    queueStats(),
    all<{ status: string; stage: string; n: number }>('SELECT status, stage, COUNT(*)::int AS n FROM tests GROUP BY status, stage ORDER BY status, stage'),
    count('SELECT COUNT(*)::int AS n FROM tests WHERE takeoff_at IS NOT NULL'),
    count(`SELECT COUNT(*)::int AS n FROM tests WHERE status = 'active' AND stage IN (${marks(MARKET_STAGES.length)})`, ...MARKET_STAGES),
    all<BreakerRow>('SELECT * FROM provider_state WHERE open_until > ? ORDER BY provider', t),
    all<{ status: string; n: number; usd: number | null }>('SELECT status, COUNT(*)::int AS n, SUM(cost_usd) AS usd FROM effects GROUP BY status'),
    sentToday(),
    one<{ usd: number | null }>('SELECT SUM(spent_usd) AS usd FROM tests'),
    one<{ usd: number | null }>('SELECT SUM(cost_usd) AS usd FROM runs WHERE started_at >= ?', day),
    all<{ ok: number; n: number; usd: number | null }>('SELECT ok, COUNT(*)::int AS n, SUM(cost_usd) AS usd FROM llm_calls GROUP BY ok'),
    count("SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending'"),
    sendingStopped(),
  ]);

  const out: string[] = [];
  const metric = (name: string, help: string, type: 'gauge' | 'counter', samples: [labels: Record<string, string> | null, value: number][]) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) {
      const l = labels ? `{${Object.entries(labels).map(([k, v]) => `${k}="${label(v)}"`).join(',')}}` : '';
      out.push(`${name}${l} ${Number.isFinite(value) ? value : 0}`);
    }
  };

  const jobsBy = Object.fromEntries((await all<{ status: string; n: number }>('SELECT status, COUNT(*)::int AS n FROM jobs GROUP BY status')).map((r) => [r.status, Number(r.n)]));
  metric('pivot_jobs', 'Jobs in the queue table, by status.', 'gauge', ['queued', 'running', 'done', 'dead', 'cancelled'].map((s) => [{ status: s }, jobsBy[s] ?? 0]));
  metric('pivot_queue_depth', 'Jobs waiting to run (due or scheduled).', 'gauge', [[null, queue.queued]]);
  metric('pivot_queue_due', 'Jobs that are due now and not yet claimed.', 'gauge', [[null, queue.due]]);
  metric('pivot_queue_running', 'Jobs a worker holds right now.', 'gauge', [[null, queue.running]]);
  metric('pivot_queue_dead', 'Jobs that used every attempt. Each one stopped a test.', 'gauge', [[null, queue.dead]]);
  metric('pivot_queue_oldest_due_seconds', 'Age of the oldest due job. Grows when no worker is running or there are too few.', 'gauge', [[null, Math.round(queue.oldestDueSeconds)]]);

  metric('pivot_tests', 'Tests by status and stage.', 'gauge', tests.map((r) => [{ status: r.status, stage: r.stage }, Number(r.n)]));
  metric('pivot_tests_in_market', 'Active tests holding a place in the market.', 'gauge', [[null, inMarket]]);
  metric('pivot_tests_in_market_limit', 'PIVOT_MAX_IN_MARKET.', 'gauge', [[null, config.maxInMarket]]);
  metric('pivot_tests_taken_off', 'Tests whose real signal crossed the takeoff bar.', 'gauge', [[null, takeoffs]]);
  metric('pivot_approvals_pending', 'Decisions waiting for a person.', 'gauge', [[null, approvals]]);

  metric('pivot_circuit_breakers_open', 'Providers whose calls are paused right now.', 'gauge', [[null, brk.length]]);
  metric('pivot_circuit_breaker_open', 'One per provider whose breaker is open.', 'gauge', brk.map((b) => [{ provider: b.provider }, 1]));

  const eff = Object.fromEntries(effects.map((e) => [e.status, e]));
  metric('pivot_effects', 'Outside actions in the ledger, by status.', 'gauge', ['pending', 'done', 'failed', 'uncertain'].map((s) => [{ status: s }, Number(eff[s]?.n ?? 0)]));
  metric('pivot_effects_uncertain', 'Outside actions whose outcome is unknown. Each one stopped a test until a person resolves it.', 'gauge', [[null, Number(eff.uncertain?.n ?? 0)]]);
  metric('pivot_effects_cost_usd_total', 'Money recorded against outside actions.', 'counter', [[null, effects.reduce((s, e) => s + Number(e.usd ?? 0), 0)]]);

  metric('pivot_sending_stopped', '1 while the stop switch is set: no send stage runs anywhere.', 'gauge', [[null, stopped === null ? 0 : 1]]);
  metric('pivot_sending_live', '1 when approving a batch sends real email (PIVOT_SEND_MODE=instantly).', 'gauge', [[null, config.sendMode === 'instantly' ? 1 : 0]]);
  metric('pivot_sends_today', 'Emails actually sent today (UTC).', 'gauge', [[null, sent]]);
  metric('pivot_sends_daily_cap', 'PIVOT_DAILY_SEND_CAP.', 'gauge', [[null, config.dailySendCap]]);

  metric('pivot_spend_usd_today', 'Money spent by stage runs started today (UTC).', 'gauge', [[null, Number(spendToday?.usd ?? 0)]]);
  metric('pivot_spend_usd_total', 'Money spent by all tests.', 'counter', [[null, Number(spend?.usd ?? 0)]]);
  metric('pivot_llm_calls_total', 'Model calls, by whether they succeeded.', 'counter', [0, 1].map((ok) => [{ ok: ok ? 'true' : 'false' }, Number(llm.find((r) => Number(r.ok) === ok)?.n ?? 0)]));
  metric('pivot_llm_cost_usd_total', 'Money spent on model calls.', 'counter', [[null, llm.reduce((s, r) => s + Number(r.usd ?? 0), 0)]]);
  return out.join('\n') + '\n';
}

/** Is the database reachable and fully migrated? */
export async function readiness(): Promise<{ ready: boolean; reason?: string }> {
  try {
    const files = readdirSync(join(config.root, 'migrations')).filter((f) => f.endsWith('.sql')).length;
    const applied = await Promise.race([
      count('SELECT COUNT(*)::int AS n FROM schema_migrations'),
      new Promise<never>((_, no) => setTimeout(() => no(new Error('the database did not answer in 3 seconds')), 3000).unref()),
    ]);
    if (applied < files) return { ready: false, reason: `${files - applied} migration(s) not applied` };
    return { ready: true };
  } catch (e) {
    return { ready: false, reason: `database: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) };
  }
}

// ---------- stopping everything ----------

export interface CampaignPause {
  paused: number;
  failed: string[];
}

/** Replaceable in tests. The real one (src/campaigns.ts) pauses, at the sending provider, every campaign Pivot switched on. */
export const deps = {
  pauseActiveCampaigns: (): Promise<CampaignPause> => pauseActiveCampaigns(),
  /** The structured desk check for one test (src/deskreport.ts). Read defensively: see deskReportView. */
  deskReport: (testId: string): Promise<unknown> => deskReport(testId),
  /** The index of open-source projects (src/repos/store.ts). */
  listRepos: (q: RepoQuery): Promise<unknown> => listRepos(q as Parameters<typeof listRepos>[0]),
  getRepo: (idOrFullName: string): Promise<Repo | null | undefined> => getRepo(idOrFullName),
  addRepo: (fullNameOrUrl: string): Promise<Repo> => addRepo(fullNameOrUrl),
  dismissRepo: (id: string): Promise<unknown> => dismissRepo(id),
  /** Who outreach is written as (src/sender.ts). */
  getSenderProfile: (workspaceId: string): Promise<SenderProfile | null> => getSenderProfile(workspaceId),
  setSenderProfile: (profile: SenderProfile, workspaceId: string): Promise<void> => setSenderProfile(profile, workspaceId),
  /** Read every mailbox from the sending provider (src/senders.ts). A read: nothing there changes. */
  syncIdentities: (workspaceId: string): Promise<SyncResult> => syncIdentities({ workspaceId }),
};

// ---------- sending mailboxes: one per test, one test per domain ----------

/** Every mailbox of a workspace, who holds it, and the rules they are given out by. */
export async function sendingMailboxes(workspaceId: string): Promise<{
  mailboxes: IdentityView[];
  rules: { readyWarmupScore: number; cooldownDays: number; sharedSender: 'allow' | 'refuse'; sharedSet: boolean; protectedDomains: string[] };
}> {
  return {
    mailboxes: await listIdentities(workspaceId),
    rules: {
      readyWarmupScore: READY_WARMUP_SCORE,
      cooldownDays: DOMAIN_COOLDOWN_DAYS,
      sharedSender: config.sharedSender,
      sharedSet: !!config.instantlySendingAccount,
      protectedDomains: config.protectedDomains,
    },
  };
}

/** A person gives a test a mailbox: the best free one, or the one named. */
export async function assignByPerson(test: Test, rawEmail?: unknown): Promise<IdentityView> {
  if (test.status === 'concluded') throw new ApiError(409, 'This test is concluded; a concluded test holds no mailbox.');
  const email = rawEmail === undefined || rawEmail === null || rawEmail === '' ? undefined : cleanAddress(rawEmail);
  const r = await assignSender(test.id, { email, by: 'person' });
  if (!r.ok) throw new ApiError(409, `No mailbox was given to ${test.slug}: ${r.reason}.`);
  log.info('sending identity assigned by a person', { test: test.id, identity: r.identity.id });
  return (await listIdentities(test.workspace_id)).find((i) => i.id === r.identity.id)!;
}

/** A person takes a test's mailbox away. If the test sent from it, its domain cools down first. */
export async function releaseByPerson(test: Test, reason?: unknown): Promise<{ released: boolean; cooldownUntil: string | null; email: string | null }> {
  const held = await heldBy(test.id);
  const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'released by a person';
  const r = await releaseSender(test.id, why);
  return { released: !!r, cooldownUntil: r && r.sent > 0 ? r.cooldown_until : null, email: held?.identity.email ?? null };
}

async function needIdentity(workspaceId: string, rawEmail: unknown) {
  const email = cleanAddress(rawEmail);
  const i = await identityByEmail(email);
  if (!i || i.workspace_id !== workspaceId) throw new ApiError(404, `No mailbox ${email} in this workspace (sync first: pivot senders sync).`);
  return i;
}

/** Take a mailbox out of use for good, for example when its domain is burned. */
export async function retireMailbox(workspaceId: string, rawEmail: unknown, reason?: unknown) {
  const i = await needIdentity(workspaceId, rawEmail);
  const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'retired by a person';
  const r = (await retireIdentity(i.email, why))!;
  return { email: r.identity.email, status: r.identity.status, releasedFrom: r.released?.test_id ?? null };
}

/** Lift Pivot's own pause on a mailbox (after the governor), once a person has looked. */
export async function resumeMailbox(workspaceId: string, rawEmail: unknown) {
  const i = await needIdentity(workspaceId, rawEmail);
  if (i.status === 'retired') throw new ApiError(409, `${i.email} is retired and stays retired.`);
  const r = (await resumeIdentity(i.email))!;
  return { email: r.email, status: r.status };
}

/**
 * Stop all sending: set the switch every worker reads, then pause what is
 * already running at the sending provider. The switch is set first and stays
 * set whatever happens to the second step; a campaign that could not be
 * paused is named so a person can pause it by hand.
 */
export async function stopEverything(reason: string): Promise<{ stopped: true; reason: string; campaigns: CampaignPause }> {
  await stopSending(reason);
  let campaigns: CampaignPause;
  try {
    campaigns = await deps.pauseActiveCampaigns();
  } catch (e) {
    campaigns = { paused: 0, failed: [`Campaigns at the sending provider could not be paused (${e instanceof Error ? e.message : String(e)}). Pause them there by hand.`] };
  }
  log.warn('all sending stopped by a person', { reason, campaignsPaused: campaigns.paused, campaignsFailed: campaigns.failed.length });
  return { stopped: true, reason: (await sendingStopped()) ?? reason, campaigns };
}

// ---------- data requests: never contact again, and forget ----------

const EMAIL_SHAPE = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const SUPPRESS_REASONS = ['manual', 'unsubscribe', 'bounce', 'replied'] as const;
export type SuppressReason = (typeof SUPPRESS_REASONS)[number];

function cleanAddress(raw: unknown): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL_SHAPE.test(email)) throw new ApiError(400, 'Give one email address, like name@example.com.');
  return email;
}

/** Never contact this address again from this workspace. Returns false when it was already on the list. */
export async function suppressAddress(workspaceId: string, rawEmail: unknown, reason: unknown = 'manual'): Promise<{ added: boolean }> {
  const email = cleanAddress(rawEmail);
  const why = (reason ?? 'manual') as SuppressReason;
  if (!SUPPRESS_REASONS.includes(why)) throw new ApiError(400, `reason must be one of: ${SUPPRESS_REASONS.join(', ')}.`);
  const before = await count('SELECT COUNT(*)::int AS n FROM suppression WHERE workspace_id = ? AND email = ?', workspaceId, email);
  await suppress(email, why, workspaceId);
  return { added: before === 0 };
}

export interface Forgotten {
  /** Prospect rows whose personal fields were emptied. The rows and their status stay, so counts stay true. */
  prospects: number;
  /** Messages from this person whose text was removed. */
  repliesRemoved: number;
  /** Messages written to this person whose text was removed. */
  sentRemoved: number;
  /** Sign-ups with this address that were deleted. */
  signupsRemoved: number;
  /** True when the address was newly added to the never-contact list. */
  suppressed: boolean;
}

/**
 * Forget a person: one transaction that puts the address on the never-contact
 * list and removes what Pivot holds about them in this workspace. The address
 * itself stays on that list, because that is how "never again" is kept.
 */
export async function forgetPerson(workspaceId: string, rawEmail: unknown): Promise<Forgotten> {
  const email = cleanAddress(rawEmail);
  return tx(async () => {
    const already = await count('SELECT COUNT(*)::int AS n FROM suppression WHERE workspace_id = ? AND email = ?', workspaceId, email);
    await suppress(email, 'manual', workspaceId);

    const people = await all<{ id: string }>(
      'SELECT p.id FROM prospects p JOIN tests t ON t.id = p.test_id WHERE t.workspace_id = ? AND lower(p.email) = ?',
      workspaceId,
      email,
    );
    let repliesRemoved = 0;
    let sentRemoved = 0;
    if (people.length) {
      const ids = people.map((p) => p.id);
      const inList = marks(ids.length);
      repliesRemoved = await run(`UPDATE messages SET body = '[removed]', subject = CASE WHEN subject IS NULL THEN NULL ELSE '[removed]' END WHERE direction = 'in' AND prospect_id IN (${inList})`, ...ids);
      sentRemoved = await run(`UPDATE messages SET body = '[removed]', subject = CASE WHEN subject IS NULL THEN NULL ELSE '[removed]' END WHERE direction = 'out' AND prospect_id IN (${inList})`, ...ids);
      await run(`UPDATE prospects SET name = NULL, first_name = NULL, email = NULL, linkedin_url = NULL, title = NULL, raw_json = NULL WHERE id IN (${inList})`, ...ids);
    }

    // Sign-ups keep the address inside a JSON text column. Narrow by text, then check each one properly.
    const candidates = await all<{ id: string; data_json: string | null }>(
      `SELECT e.id, e.data_json FROM events e JOIN tests t ON t.id = e.test_id
        WHERE t.workspace_id = ? AND e.kind = 'signup' AND lower(e.data_json) LIKE ?`,
      workspaceId,
      `%${email.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`,
    );
    const signupIds = candidates.filter((e) => String(safeParse<{ email?: unknown }>(e.data_json, {}).email ?? '').trim().toLowerCase() === email).map((e) => e.id);
    if (signupIds.length) await run(`DELETE FROM events WHERE id IN (${marks(signupIds.length)})`, ...signupIds);

    return { prospects: people.length, repliesRemoved, sentRemoved, signupsRemoved: signupIds.length, suppressed: already === 0 };
  });
}

// ---------- playbooks ----------

/** Every playbook with its history. Texts are left out of the list; ask for one playbook to read them. */
export async function playbookSummaries() {
  return Promise.all(
    listPlaybooks().map(async (name) => {
      const history = await playbookHistory(name);
      const current = history[0];
      return {
        name,
        /** Approved changes and rollbacks on top of the shipped file. */
        changes: history.length - 1,
        current: { id: current.id, createdAt: current.created_at || null, note: current.note, hash: current.hash.slice(0, 12) },
        /** True when the text in force is the same as the shipped file. */
        asShipped: current.hash === history[history.length - 1].hash,
      };
    }),
  );
}

export async function playbookDetail(name: string) {
  if (!/^[a-z0-9-]+$/.test(name) || !listPlaybooks().includes(name)) throw new ApiError(404, `No playbook ${name}`);
  const history = await playbookHistory(name);
  return {
    name,
    versions: history.map((v, i) => ({ id: v.id, createdAt: v.created_at || null, note: v.note, approvalId: v.approval_id, hash: v.hash.slice(0, 12), inForce: i === 0, content: v.content })),
  };
}

export async function rollBack(name: string, to?: string) {
  if (!/^[a-z0-9-]+$/.test(name) || !listPlaybooks().includes(name)) throw new ApiError(404, `No playbook ${name}`);
  try {
    const made = await rollbackPlaybook(name, to || undefined);
    log.warn('playbook rolled back by a person', { playbook: name, version: made.id, note: made.note });
    return made;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/No version|no earlier version/.test(message)) throw new ApiError(409, message);
    throw e;
  }
}

// ---------- the paths: where a test came from ----------

const repoRow = (id: string) => one<Repo>('SELECT * FROM repos WHERE id = ?', id);

/** What each licence class lets Pivot do. Said the same way in the dashboard, the CLI and docs/PATHS.md. */
export const LICENSE_MEANING: Record<LicenseClass, string> = {
  permissive: 'Permissive licence: it may be sold as a product or a service. Keep the licence and copyright notices.',
  restricted: 'Copyleft or source-available licence: selling it may be limited or carry obligations. A person reads the licence before a test starts.',
  none: 'No licence: nobody has the right to use, change or sell this code. Pivot will not start a test on it.',
};

export function repoView(r: Repo) {
  const { topics_json, ...rest } = r;
  const topics = safeParse<unknown>(topics_json, []);
  return {
    ...rest,
    topics: Array.isArray(topics) ? topics.filter((t): t is string => typeof t === 'string').slice(0, 30) : [],
    licenseMeaning: LICENSE_MEANING[r.license_class] ?? LICENSE_MEANING.none,
    /** True only when the licence class allows a test to start without a person reading the licence. */
    canStart: r.license_class !== 'none',
  };
}
export type RepoView = ReturnType<typeof repoView>;

async function originOf(test: Test) {
  const [parent, candidate, repo] = await Promise.all([
    test.parent_test_id ? one<Pick<Test, 'id' | 'slug' | 'idea' | 'kind'>>('SELECT id, slug, idea, kind FROM tests WHERE id = ? AND workspace_id = ?', test.parent_test_id, test.workspace_id) : undefined,
    test.candidate_id ? getCandidate(test.candidate_id, test.workspace_id) : undefined,
    test.repo_id ? repoRow(test.repo_id) : undefined,
  ]);
  return {
    kind: test.kind,
    deskOnly: !!test.desk_only,
    parent: parent ?? null,
    candidate: candidate ? { id: candidate.id, title: candidate.title, source: candidate.source, score: candidate.score } : null,
    repo: repo ? repoView(repo) : null,
  };
}

async function reposOf(testId: string) {
  const rows = await all<Repo & { relation: string; relation_reason: string | null }>(
    `SELECT r.*, tr.relation, tr.reason AS relation_reason FROM test_repos tr JOIN repos r ON r.id = tr.repo_id
      WHERE tr.test_id = ? ORDER BY (tr.relation = 'subject') DESC, r.stars DESC, r.full_name`,
    testId,
  );
  return rows.map(({ relation, relation_reason, ...r }) => ({ relation: relation === 'subject' ? ('subject' as const) : ('foundation' as const), reason: relation_reason, repo: repoView(r as Repo) }));
}

// ---------- the synthetic panel ----------

const SYNTHETIC_NOTE = 'Synthetic: these are made-up members of the customer profile, played by a model. It is a fast first read, never market evidence, and it is never part of the signal score.';

const tallyOf = <K extends string>(keys: readonly K[], values: string[]): Record<K, number> => {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) if (v in out) out[v as K]++;
  return out;
};

/**
 * The synthetic panel's answers for a test: those for the active hypothesis,
 * or for the latest hypothesis the panel was asked about. Null before any.
 */
export async function panelOf(test: Test) {
  const rows = await all<PanelResponse & { hyp_status: string | null; hyp_version: number | null }>(
    `SELECT p.*, h.status AS hyp_status, h.version AS hyp_version FROM panel_responses p LEFT JOIN hypotheses h ON h.id = p.hypothesis_id
      WHERE p.test_id = ? ORDER BY p.created_at DESC, p.seat LIMIT 500`,
    test.id,
  );
  if (!rows.length) {
    if (test.panel_score == null && !test.panel_summary) return null;
    return { synthetic: true as const, note: SYNTHETIC_NOTE, score: test.panel_score, summary: test.panel_summary, hypothesisId: null, hypothesisVersion: null, size: 0, hasPain: tallyOf(['yes', 'somewhat', 'no'] as const, []), wouldReply: tallyOf(['yes', 'maybe', 'no'] as const, []), angles: [], objections: [], responses: [] };
  }
  const hypId = (rows.find((r) => r.hyp_status === 'active') ?? rows[0]).hypothesis_id;
  const mine = rows.filter((r) => r.hypothesis_id === hypId).sort((a, b) => a.seat - b.seat);
  const angles = new Map<string, number>();
  for (const r of mine) if (r.best_angle?.trim()) angles.set(r.best_angle.trim(), (angles.get(r.best_angle.trim()) ?? 0) + 1);
  return {
    synthetic: true as const,
    note: SYNTHETIC_NOTE,
    score: test.panel_score,
    summary: test.panel_summary,
    hypothesisId: hypId,
    hypothesisVersion: mine[0].hyp_version,
    size: mine.length,
    hasPain: tallyOf(['yes', 'somewhat', 'no'] as const, mine.map((r) => r.has_pain)),
    wouldReply: tallyOf(['yes', 'maybe', 'no'] as const, mine.map((r) => r.would_reply)),
    angles: [...angles].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count),
    objections: mine.map((r) => r.objection?.trim()).filter((o): o is string => !!o),
    responses: mine.map((r) => {
      const persona = safeParse<Partial<PanelPersona>>(r.persona_json, {});
      return {
        id: r.id,
        seat: r.seat,
        persona: { name: text(persona.name) ?? `Seat ${r.seat + 1}`, title: text(persona.title), company: text(persona.company), context: text(persona.context) },
        hasPain: r.has_pain,
        currentSolution: r.current_solution,
        wouldReply: r.would_reply,
        bestAngle: r.best_angle,
        objection: r.objection,
        quote: r.quote,
      };
    }),
  };
}
export type PanelView = NonNullable<Awaited<ReturnType<typeof panelOf>>>;

// ---------- the desk report ----------

export type DeskVerdict = 'promising' | 'unclear' | 'shoot_down';
const DESK_VERDICTS: DeskVerdict[] = ['promising', 'unclear', 'shoot_down'];
export const DESK_VERDICT_NAME: Record<DeskVerdict, string> = { promising: 'Promising', unclear: 'Unclear', shoot_down: 'Shoot it down' };

type Loose = Record<string, unknown>;
const isObj = (v: unknown): v is Loose => !!v && typeof v === 'object' && !Array.isArray(v);
const objOf = (v: unknown): Loose => (isObj(v) ? v : {});
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** A non-empty string, cut to a sane length; anything else is null. */
function text(v: unknown, max = 2000): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}
const pick = (o: Loose, ...keys: string[]): unknown => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function httpUrl(v: unknown): string | null {
  const s = text(v, 2000);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}
const tallyFrom = <K extends string>(keys: readonly K[], v: unknown): Record<K, number> | null => {
  if (!isObj(v)) return null;
  return Object.fromEntries(keys.map((k) => [k, Math.max(0, Math.round(num(v[k]) ?? 0))])) as Record<K, number>;
};

interface SourcedClaim {
  claim: string;
  /** The page the claim was read on. Null when it is a guess. */
  url: string | null;
  sourceTitle: string | null;
  /** True when no page backs the claim. */
  guess: boolean;
}

/** A claim with its source, from a report entry or a research note. A claim without a readable http link is a guess. */
function sourcedClaim(v: unknown): SourcedClaim | null {
  if (!isObj(v)) return text(v) ? { claim: text(v)!, url: null, sourceTitle: null, guess: true } : null;
  const claim = text(pick(v, 'claim', 'text', 'summary', 'name'));
  if (!claim) return null;
  const url = httpUrl(pick(v, 'source_url', 'sourceUrl', 'url'));
  const guess = !url || v.guess === true || v.confidence === 'guess';
  return { claim, url: guess ? null : url, sourceTitle: guess ? null : text(pick(v, 'source_title', 'sourceTitle'), 300), guess };
}

export interface DeskReportView {
  /** False when src/deskreport.ts is missing or could not produce a report; the rest is then what the rows alone say. */
  available: boolean;
  unavailableReason: string | null;
  /** True once the desk check has finished (the test is past its desk stages). */
  finished: boolean;
  /** A desk verdict. It is not the test's verdict, which only real replies and sign-ups can set. Null when no report could be read. */
  verdict: DeskVerdict | null;
  verdictName: string | null;
  /** Plain sentences, most important first. */
  reasons: string[];
  desk: { score: number | null; summary: string | null; factors: { factor: string; rating: number; max: number; reason: string }[]; forActiveHypothesis: boolean };
  buyer: { summary: string | null; titles: string[]; industries: string[]; companySizes: string[]; pain: string | null; offer: string | null; notes: SourcedClaim[] } | null;
  /** What it is up against, each with the page it was read on, or marked a guess. */
  competitors: (SourcedClaim & { charges: string | null })[];
  /** Synthetic. Counts, objections and quotes from made-up members of the customer profile. */
  panel: {
    synthetic: true;
    label: string;
    size: number;
    score: number | null;
    summary: string | null;
    hasPain: { yes: number; somewhat: number; no: number };
    wouldReply: { yes: number; maybe: number; no: number };
    angles: { angle: string; count: number }[];
    objections: { label: string | null; count: number; example: string | null }[];
    quotes: { text: string; name: string | null; title: string | null; company: string | null; hasPain: string | null; wouldReply: string | null }[];
  } | null;
  /** What a real market test would have to show. */
  marketTest: { successCriteria: string | null; killCriteria: string | null; note: string } | null;
}

const MARKET_TEST_NOTE = 'Only replies and sign-ups from real people can meet these. Nothing the synthetic panel said counts towards them.';

/**
 * Turn what src/deskreport.ts returned into the shape the dashboard and the
 * CLI show, reading it defensively and filling what it left out from the
 * test's own rows. Nothing is invented: with no report there is no verdict
 * and there are no reasons.
 */
export function deskReportView(
  raw: unknown,
  ctx: { test: Test; panel: PanelView | null; hypothesis: HypothesisRow | undefined; notes: ResearchNote[] },
  unavailableReason: string | null = null,
): DeskReportView {
  const r = objOf(raw);
  const { test, panel, hypothesis, notes } = ctx;
  const strs = (v: unknown) => listOf(v).map((x) => text(x, 200)).filter((x): x is string => !!x).slice(0, 20);

  const v = text(r.verdict)?.toLowerCase().replace(/[\s-]+/g, '_') as DeskVerdict | undefined;
  const verdict = v && DESK_VERDICTS.includes(v) ? v : null;

  const d = objOf(r.desk);
  const desk: DeskReportView['desk'] = {
    score: num(d.score) ?? test.desk_score,
    summary: text(d.summary) ?? (isObj(r.desk) ? null : test.desk_score_reason),
    factors: listOf(d.factors)
      .filter(isObj)
      .map((f) => ({ factor: text(f.factor, 80) ?? '', rating: num(f.rating) ?? 0, max: num(f.max) ?? 0, reason: text(f.reason) ?? '' }))
      .filter((f) => f.factor)
      .slice(0, 12),
    forActiveHypothesis: d.forActiveHypothesis !== false,
  };

  const b = objOf(r.buyer);
  const icp = { ...safeParse<Loose>(hypothesis?.icp_json ?? null, {}), ...objOf(b.icp) };
  const h = objOf(r.hypothesis);
  const buyerSummary = text(r.buyer) ?? text(b.summary) ?? text(icp.summary);
  const buyerNotes = isObj(r.buyer) ? listOf(b.notes) : notes.filter((n) => n.kind === 'buyer');
  const buyer: DeskReportView['buyer'] =
    buyerSummary || hypothesis
      ? {
          summary: buyerSummary,
          titles: strs(icp.titles),
          industries: strs(icp.industries),
          companySizes: strs(icp.companySizes),
          pain: text(h.pain) ?? hypothesis?.pain ?? null,
          offer: text(h.offer) ?? hypothesis?.offer ?? null,
          notes: buyerNotes.map(sourcedClaim).filter((c): c is SourcedClaim => !!c).slice(0, 30),
        }
      : null;

  const given = Array.isArray(r.competitors) ? r.competitors : notes.filter((n) => n.kind === 'competitor');
  const competitors = given
    .map((c) => {
      const s = sourcedClaim(c);
      return s ? { ...s, charges: isObj(c) ? text(c.charges, 200) : null } : null;
    })
    .filter((c): c is SourcedClaim & { charges: string | null } => !!c)
    .slice(0, 40);

  const p = objOf(r.panel);
  const t = objOf(p.tallies);
  const hasPain = tallyFrom(['yes', 'somewhat', 'no'] as const, t.hasPain) ?? panel?.hasPain ?? null;
  const wouldReply = tallyFrom(['yes', 'maybe', 'no'] as const, t.wouldReply) ?? panel?.wouldReply ?? null;
  const size = Math.round(num(t.seats) ?? panel?.size ?? 0);
  const fromReport = isObj(r.panel);
  const panelView: DeskReportView['panel'] =
    hasPain && wouldReply && size > 0
      ? {
          synthetic: true,
          label: SYNTHETIC_NOTE,
          size,
          score: fromReport ? num(p.score) : test.panel_score,
          summary: text(p.summary) ?? test.panel_summary,
          hasPain,
          wouldReply,
          angles: fromReport
            ? listOf(t.angles).filter(isObj).map((a) => ({ angle: text(a.angle, 200) ?? '', count: Math.round(num(a.count) ?? 0) })).filter((a) => a.angle)
            : (panel?.angles ?? []).map((a) => ({ angle: a.name, count: a.count })),
          objections: fromReport
            ? listOf(p.topObjections).filter(isObj).map((o) => ({ label: text(o.label, 200), count: Math.round(num(o.count) ?? 1), example: text(o.example, 600) })).filter((o) => o.label || o.example)
            : (panel?.objections ?? []).map((o) => ({ label: null, count: 1, example: o })),
          quotes: fromReport
            ? listOf(p.quotes).filter(isObj).map((q) => ({ text: text(q.quote) ?? '', name: text(q.name, 80), title: text(q.title, 160), company: text(q.company, 200), hasPain: text(q.has_pain, 20), wouldReply: text(q.would_reply, 20) })).filter((q) => q.text).slice(0, 12)
            : (panel?.responses ?? []).slice(0, 4).map((x) => ({ text: x.quote, name: x.persona.name, title: x.persona.title, company: x.persona.company, hasPain: x.hasPain, wouldReply: x.wouldReply })),
        }
      : null;

  const m = objOf(r.marketTest);
  const success = text(m.success_criteria) ?? hypothesis?.success_criteria ?? null;
  const kill = text(m.kill_criteria) ?? hypothesis?.kill_criteria ?? null;

  return {
    available: unavailableReason === null && isObj(raw),
    unavailableReason,
    finished: !['research', 'hypothesize', 'panel', 'screen'].includes(test.stage),
    verdict,
    verdictName: verdict ? DESK_VERDICT_NAME[verdict] : null,
    reasons: listOf(r.reasons).map((x) => text(x)).filter((x): x is string => !!x).slice(0, 30),
    desk,
    buyer,
    competitors,
    panel: panelView,
    marketTest: success || kill ? { successCriteria: success, killCriteria: kill, note: text(m.note, 400) ?? MARKET_TEST_NOTE } : null,
  };
}

/** The desk report for one test. Never throws for a missing report: it says so and shows what the rows hold. */
export async function deskReportFor(test: Test): Promise<DeskReportView> {
  const [panel, hypothesis, notes] = await Promise.all([
    panelOf(test),
    one<HypothesisRow>("SELECT * FROM hypotheses WHERE test_id = ? ORDER BY (status = 'active') DESC, version DESC LIMIT 1", test.id),
    all<ResearchNote>("SELECT * FROM research_notes WHERE test_id = ? AND kind IN ('competitor', 'buyer') ORDER BY created_at, id LIMIT 500", test.id),
  ]);
  let raw: unknown = null;
  let why: string | null = null;
  try {
    raw = await deps.deskReport(test.id);
    if (!isObj(raw)) why = 'The desk report came back empty.';
  } catch (e) {
    why = e instanceof ApiError ? e.message : `The desk report could not be built: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    if (!(e instanceof ApiError)) log.warn('desk report failed', { test: test.id, error: e instanceof Error ? e.message : String(e) });
  }
  return deskReportView(raw, { test, panel, hypothesis, notes }, why);
}

// ---------- idea candidates ----------

const CANDIDATE_STATUSES: IdeaCandidate['status'][] = ['new', 'started', 'dismissed'];
const CANDIDATE_SOURCES: IdeaCandidate['source'][] = ['discovery', 'repo'];

/** Candidates with what they rest on and what they link to. Three queries, however many candidates. */
export async function candidateViews(rows: IdeaCandidate[]) {
  const ids = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))];
  const repoIds = ids(rows.map((r) => r.repo_id));
  const testIds = ids(rows.flatMap((r) => [r.source_test_id, r.test_id]));
  const [repos, tests] = await Promise.all([
    repoIds.length ? all<Repo>(`SELECT * FROM repos WHERE id IN (${marks(repoIds.length)})`, ...repoIds) : [],
    testIds.length ? all<Pick<Test, 'id' | 'slug' | 'idea' | 'stage' | 'status'>>(`SELECT id, slug, idea, stage, status FROM tests WHERE id IN (${marks(testIds.length)})`, ...testIds) : [],
  ]);
  const repoById = new Map(repos.map((r) => [r.id, r]));
  const testById = new Map(tests.map((t) => [t.id, t]));
  return rows.map((c) => {
    const { evidence_json, dedupe_key: _key, ...rest } = c;
    const evidence = safeParse<unknown>(evidence_json, []);
    const repo = c.repo_id ? repoById.get(c.repo_id) : undefined;
    return {
      ...rest,
      evidence: (Array.isArray(evidence) ? evidence : [])
        .filter(isObj)
        .map((e) => ({ kind: e.kind === 'repo' ? ('repo' as const) : e.kind === 'reply' ? ('reply' as const) : ('other' as const), text: text(e.text) ?? '', url: httpUrl(e.url) }) satisfies { kind: CandidateEvidence['kind'] | 'other'; text: string; url: string | null })
        .filter((e) => e.text),
      repo: repo ? repoView(repo) : null,
      sourceTest: (c.source_test_id && testById.get(c.source_test_id)) || null,
      test: (c.test_id && testById.get(c.test_id)) || null,
    };
  });
}
export type CandidateView = Awaited<ReturnType<typeof candidateViews>>[number];

export async function needCandidate(workspaceId: string, id: string | undefined): Promise<IdeaCandidate> {
  const c = id ? await getCandidate(id, workspaceId) : undefined;
  if (!c) throw new ApiError(404, `No idea candidate ${id ?? ''}`.trim());
  return c;
}

export async function ideaList(workspaceId: string, opts: { status?: string; source?: string; limit?: number; offset?: number } = {}) {
  const status = opts.status && opts.status !== 'all' ? opts.status : undefined;
  if (status && !CANDIDATE_STATUSES.includes(status as IdeaCandidate['status'])) throw new ApiError(400, `status must be all or one of: ${CANDIDATE_STATUSES.join(', ')}.`);
  if (opts.source && !CANDIDATE_SOURCES.includes(opts.source as IdeaCandidate['source'])) throw new ApiError(400, `source must be one of: ${CANDIDATE_SOURCES.join(', ')}.`);
  const [rows, counts] = await Promise.all([
    listCandidates({ workspaceId, status: status as IdeaCandidate['status'] | undefined, source: opts.source as IdeaCandidate['source'] | undefined, limit: opts.limit, offset: opts.offset }),
    all<{ status: string; source: string; n: number }>('SELECT status, source, COUNT(*)::int AS n FROM idea_candidates WHERE workspace_id = ? GROUP BY status, source', workspaceId),
  ]);
  const totals = { new: 0, started: 0, dismissed: 0, bySource: { discovery: 0, repo: 0 } };
  for (const r of counts) {
    if (r.status in totals) (totals as unknown as Record<string, number>)[r.status] += Number(r.n);
    if (r.status === 'new' && r.source in totals.bySource) totals.bySource[r.source as 'discovery' | 'repo'] += Number(r.n);
  }
  return { ideas: await candidateViews(rows), totals };
}

/** Start a test from a candidate. A candidate starts one test; asking again returns it. */
export async function startIdea(workspaceId: string, id: string | undefined, opts: { deskOnly?: boolean; budgetUsd?: number; licenseReviewed?: boolean } = {}): Promise<{ test: Test; already: boolean }> {
  const c = await needCandidate(workspaceId, id);
  if (!c.test_id && c.repo_id) {
    const repo = await repoRow(c.repo_id);
    if (repo) checkLicense(repo, !!opts.licenseReviewed);
  }
  const test = await startFromCandidate(c.id, { workspaceId, deskOnly: opts.deskOnly, budgetUsd: opts.budgetUsd });
  return { test, already: !!c.test_id };
}

export async function dismissIdea(workspaceId: string, id: string | undefined): Promise<void> {
  const c = await needCandidate(workspaceId, id);
  if (c.status !== 'new') throw new ApiError(409, c.status === 'started' ? 'A test was already started from this idea. Conclude the test instead.' : 'This idea was already dismissed.');
  await dismissCandidate(c.id, workspaceId);
}

// ---------- open-source projects ----------

export const REPO_SORTS = ['growth', 'gap', 'stars'] as const;
export type RepoSort = (typeof REPO_SORTS)[number];
const LICENSE_CLASSES: LicenseClass[] = ['permissive', 'restricted', 'none'];
export interface RepoQuery {
  sort?: RepoSort;
  licenseClass?: LicenseClass;
  minStars?: number;
  limit?: number;
  offset?: number;
}

/** "owner/name" in lower case, from a name or a GitHub URL. Anything else is refused before it goes anywhere. */
export function parseRepoRef(raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input || input.length > 300) throw new ApiError(400, 'Give the project as owner/name or as its GitHub URL.');
  let path = input;
  if (/^(https?:\/\/|git@|www\.|github\.com)/i.test(input)) {
    const m = input.replace(/^git@github\.com:/i, 'https://github.com/').match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^?#]+)/i);
    if (!m) throw new ApiError(400, 'Only GitHub projects are indexed for now. Give owner/name or a github.com URL.');
    path = m[1];
  }
  const [owner, name, ...rest] = path.replace(/\.git$/i, '').split('/').filter(Boolean);
  const clean = (name ?? '').replace(/\.git$/i, '');
  if (!owner || !clean || (rest.length > 0 && !/^(https?:\/\/|git@|www\.|github\.com)/i.test(input))) throw new ApiError(400, 'Give the project as owner/name or as its GitHub URL.');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner) || !/^[a-z0-9._-]{1,100}$/i.test(clean) || clean === '.' || clean === '..') throw new ApiError(400, `"${input.slice(0, 80)}" is not a GitHub project name.`);
  return `${owner}/${clean}`.toLowerCase();
}

/** A project by id or owner/name. */
export async function needRepo(ref: string | undefined): Promise<Repo> {
  const r = ref?.trim();
  if (!r) throw new ApiError(400, 'Which project? Give owner/name.');
  const repo = await deps.getRepo(r.includes('/') ? parseRepoRef(r) : r);
  if (!repo) throw new ApiError(404, `No project ${r} in the index. Add it first.`);
  return repo;
}

function checkLicense(repo: Repo, reviewed: boolean): void {
  if (repo.license_class === 'none') throw new ApiError(409, `${repo.full_name} has no licence, so nobody has the right to use or sell it. Pivot will not start a test on it.`);
  if (repo.license_class === 'restricted' && !reviewed) {
    throw new ApiError(409, `${repo.full_name} is under ${repo.license_spdx ?? 'a restricted licence'}: copyleft or source-available. Read the licence, then start the test again saying you have reviewed it.`);
  }
}

export async function repoList(workspaceId: string, opts: { sort?: string; licenseClass?: string; minStars?: unknown; limit?: unknown; offset?: unknown; dismissed?: boolean } = {}) {
  const sort = (opts.sort || 'gap') as RepoSort;
  if (!REPO_SORTS.includes(sort)) throw new ApiError(400, `sort must be one of: ${REPO_SORTS.join(', ')}.`);
  if (opts.licenseClass && !LICENSE_CLASSES.includes(opts.licenseClass as LicenseClass)) throw new ApiError(400, `licenseClass must be one of: ${LICENSE_CLASSES.join(', ')}.`);
  const whole = (v: unknown, name: string, max: number) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new ApiError(400, `${name} must be a whole number, 0 or more.`);
    return Math.min(max, n);
  };
  const got = await deps.listRepos({
    sort,
    licenseClass: (opts.licenseClass as LicenseClass) || undefined,
    minStars: whole(opts.minStars, 'minStars', 10_000_000),
    limit: whole(opts.limit, 'limit', 500) ?? 100,
    offset: whole(opts.offset, 'offset', 1_000_000) ?? 0,
  });
  const listed = (Array.isArray(got) ? got : isObj(got) && Array.isArray(got.repos) ? got.repos : isObj(got) && Array.isArray(got.rows) ? got.rows : []) as Repo[];
  const rows = listed.filter((r) => isObj(r) && typeof r.id === 'string' && (opts.dismissed || r.status !== 'dismissed'));
  const [mine, counts, job, last] = await Promise.all([
    rows.length
      ? all<{ repo_id: string; id: string; status: string; test_id: string | null; slug: string | null }>(
          `SELECT c.repo_id, c.id, c.status, c.test_id, t.slug FROM idea_candidates c LEFT JOIN tests t ON t.id = c.test_id
            WHERE c.workspace_id = ? AND c.source = 'repo' AND c.repo_id IN (${marks(rows.length)})`,
          workspaceId,
          ...rows.map((r) => r.id),
        )
      : [],
    all<{ license_class: string; n: number }>("SELECT license_class, COUNT(*)::int AS n FROM repos WHERE status <> 'dismissed' GROUP BY license_class"),
    one<{ status: string; run_at: string }>("SELECT status, run_at FROM jobs WHERE kind = 'system.repo_index' AND status IN ('queued', 'running') ORDER BY run_at LIMIT 1"),
    one<{ at: string | null }>('SELECT MAX(fetched_at) AS at FROM repos'),
  ]);
  const byRepo = new Map(mine.map((m) => [m.repo_id, m]));
  const byLicense = { permissive: 0, restricted: 0, none: 0 };
  for (const c of counts) if (c.license_class in byLicense) byLicense[c.license_class as LicenseClass] = Number(c.n);
  return {
    repos: rows.map((r) => {
      const m = byRepo.get(r.id);
      return { ...repoView(r), candidate: m ? { id: m.id, status: m.status, testId: m.test_id, testSlug: m.slug } : null };
    }),
    sort,
    totals: { indexed: byLicense.permissive + byLicense.restricted + byLicense.none, byLicense },
    index: { running: job?.status === 'running', queued: job?.status === 'queued', nextRunAt: job?.status === 'queued' ? job.run_at : null, lastFetchedAt: last?.at ?? null },
    licenseMeaning: LICENSE_MEANING,
  };
}

/** Add a project to the index by owner/name or URL. Reads GitHub; writes nothing there. */
export async function addRepoByRef(raw: unknown): Promise<Repo> {
  const fullName = parseRepoRef(raw);
  const repo = await deps.addRepo(fullName);
  if (!repo) throw new ApiError(404, `GitHub has no public project ${fullName}.`);
  return repo;
}

/** Queue a refresh of the index. One run is open at a time; a second request says so. */
export async function queueRepoIndex(): Promise<{ queued: boolean; message: string }> {
  const job = await enqueue({ kind: 'system.repo_index' });
  return job
    ? { queued: true, message: 'Queued. A worker refreshes the index and files the best projects as ideas. If nothing happens, no worker is running.' }
    : { queued: false, message: 'An index run is already queued or running.' };
}

/**
 * Start a test that takes an open-source project to market. The project's
 * idea candidate is filed (or the one already filed is reused), and the test
 * is started from it, so a project has one test per workspace.
 */
export async function startRepoTest(workspaceId: string, repo: Repo, opts: { deskOnly?: boolean; budgetUsd?: number; licenseReviewed?: boolean } = {}): Promise<{ test: Test; already: boolean }> {
  const existing = await one<IdeaCandidate>("SELECT * FROM idea_candidates WHERE workspace_id = ? AND source = 'repo' AND dedupe_key = ?", workspaceId, repo.full_name.toLowerCase());
  if (existing?.test_id) return { test: (await one<Test>('SELECT * FROM tests WHERE id = ?', existing.test_id))!, already: true };
  checkLicense(repo, !!opts.licenseReviewed);
  const facts: CandidateEvidence[] = [
    { kind: 'repo', text: `${repo.stars.toLocaleString('en-US')} stars, ${repo.forks.toLocaleString('en-US')} forks${repo.stars_per_day != null ? `, about ${Number(repo.stars_per_day.toFixed(1))} new stars a day` : ''}.`, url: repo.url },
    { kind: 'repo', text: `Licence: ${repo.license_spdx ?? 'none'} (${repo.license_class}).`, url: repo.url },
  ];
  if (repo.gtm_gap_reason) facts.push({ kind: 'repo', text: repo.gtm_gap_reason.slice(0, 600), url: repo.url });
  const candidate = await fileCandidate({
    workspaceId,
    source: 'repo',
    repoId: repo.id,
    dedupeKey: repo.full_name,
    title: repo.full_name,
    idea: `Take the open-source project ${repo.full_name} to market as its own company${repo.description ? `: ${repo.description.trim().slice(0, 600)}` : '.'}`,
    evidence: facts,
    score: repo.gtm_gap_score ?? undefined,
  });
  const test = await startFromCandidate(candidate.id, { workspaceId, deskOnly: opts.deskOnly, budgetUsd: opts.budgetUsd });
  return { test, already: false };
}

// ---------- starting a test, whichever way ----------

/** Start a test of any kind from what a person typed. A repo test goes through its project's candidate. */
export async function startTest(
  workspaceId: string,
  input: { idea?: unknown; kind?: unknown; deskOnly?: unknown; repo?: unknown; budgetUsd?: number; licenseReviewed?: unknown },
): Promise<Test> {
  const kind = (input.kind ?? 'idea') as TestKind;
  if (!KINDS.includes(kind)) throw new ApiError(400, `kind must be one of: ${KINDS.join(', ')}.`);
  if (input.deskOnly !== undefined && input.deskOnly !== null && typeof input.deskOnly !== 'boolean') throw new ApiError(400, 'deskOnly must be true or false.');
  const deskOnly = input.deskOnly === true;
  if (kind === 'repo') {
    if (typeof input.repo !== 'string' || !input.repo.trim()) throw new ApiError(400, 'A repo test needs the project: repo, as owner/name or its id.');
    return (await startRepoTest(workspaceId, await needRepo(input.repo), { deskOnly, budgetUsd: input.budgetUsd, licenseReviewed: input.licenseReviewed === true })).test;
  }
  const idea = typeof input.idea === 'string' ? input.idea.trim() : '';
  if (!idea) throw new ApiError(400, kind === 'discovery' ? 'Say who to ask, in a sentence: a role, at a kind of company.' : 'Describe the idea in a sentence or two.');
  if (idea.length > MAX_IDEA_CHARS) throw new ApiError(400, `${kind === 'discovery' ? 'That' : 'The idea'} is longer than ${MAX_IDEA_CHARS} characters.`);
  if (kind === 'discovery' && deskOnly) throw new ApiError(400, 'A discovery test has no desk check: there is no idea to check yet. It asks people, and nothing is sent until you approve it.');
  return createTest(idea, { budgetUsd: input.budgetUsd, workspaceId, kind, deskOnly });
}

/** A person sends a finished desk check on to the market. */
export async function promoteByPerson(test: Test): Promise<Test> {
  if (test.stage !== 'desk_done') throw new ApiError(409, `Only a finished desk check can be promoted; this test is ${test.stage.replace(/_/g, ' ')}.`);
  return promoteTest(test.id);
}

// ---------- the sender profile ----------

/**
 * Check the shape of what a person typed as their sender profile. The limits
 * (how many facts, how long, plain text only) are src/sender.ts's and are
 * applied when it is saved.
 */
export function cleanSenderProfile(raw: unknown): SenderProfile {
  if (!isObj(raw)) throw new ApiError(400, 'Give the sender profile as an object: name, role, company, facts.');
  const line = (key: 'name' | 'role' | 'company', what: string, required: boolean) => {
    const v = raw[key] ?? '';
    if (typeof v !== 'string') throw new ApiError(400, `${what} must be text.`);
    if (required && !v.trim()) throw new ApiError(400, `${what} is required.`);
    return v.trim();
  };
  const name = line('name', 'The name', true);
  const role = line('role', 'The role', true);
  const company = line('company', 'The company', false);
  const given = raw.facts ?? [];
  if (!Array.isArray(given) || given.some((f) => typeof f !== 'string')) throw new ApiError(400, 'facts must be a list of sentences.');
  return { name, role, company, facts: (given as string[]).map((f) => f.trim()).filter(Boolean) };
}

export async function readSenderProfile(workspaceId: string): Promise<SenderProfile | null> {
  const p = await deps.getSenderProfile(workspaceId);
  if (!p || !isObj(p)) return null;
  return { name: text(p.name, 200) ?? '', role: text(p.role, 200) ?? '', company: text(p.company, 200) ?? '', facts: Array.isArray(p.facts) ? p.facts.filter((f): f is string => typeof f === 'string' && !!f.trim()) : [] };
}

export async function saveSenderProfile(workspaceId: string, raw: unknown): Promise<SenderProfile> {
  const profile = cleanSenderProfile(raw);
  try {
    await deps.setSenderProfile(profile, workspaceId);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/^not built/i.test(message)) throw new ApiError(501, 'Saving the sender profile is not built yet (src/sender.ts).');
    if (/^The sender profile was not saved/.test(message)) throw new ApiError(400, message);
    throw e;
  }
  log.info('sender profile saved by a person', { workspace: workspaceId, facts: profile.facts.length });
  return (await readSenderProfile(workspaceId)) ?? profile;
}

// ---------- the UI files ----------

const DIST = join(config.root, 'web', 'dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-src 'self' about:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function serveUi(c: Context): Response {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'Not found' }, 404);
  let pathname = '/';
  try {
    pathname = decodeURIComponent(new URL(c.req.url).pathname);
  } catch {
    return c.text('Bad request', 400);
  }
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': UI_CSP,
  };

  let file = resolve(DIST, `.${pathname}`);
  const inside = file === DIST || file.startsWith(DIST + sep);
  const isFile = inside && existsSync(file) && statSync(file).isFile();
  if (!isFile) {
    // A missing asset is a 404; any other path is a dashboard route.
    if (extname(pathname)) return c.text('Not found', 404, headers);
    file = join(DIST, 'index.html');
    if (!existsSync(file)) return c.text('The dashboard is not built yet. Run: npm run web:build', 503, headers);
  }
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const immutable = file.startsWith(join(DIST, 'assets') + sep);
  return new Response(readFileSync(file), {
    status: 200,
    headers: { ...headers, 'Content-Type': type, 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' },
  });
}

// ---------- request helpers ----------

type Body = Record<string, unknown>;

async function readBody(c: Context): Promise<Body> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'The request body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, 'The request body must be a JSON object.');
  return parsed as Body;
}

function optionalNote(body: Body): string | undefined {
  if (body.note === undefined || body.note === null) return undefined;
  if (typeof body.note !== 'string') throw new ApiError(400, 'note must be text.');
  const note = body.note.trim();
  if (note.length > MAX_NOTE_CHARS) throw new ApiError(400, `note is longer than ${MAX_NOTE_CHARS} characters.`);
  return note || undefined;
}

function positiveUsd(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10_000) throw new ApiError(400, `${name} must be a dollar amount above 0.`);
  return n;
}

const flag = (v: string | undefined) => v === '1' || v === 'true' || v === 'yes';

function needOperator(who: Principal, what: string): void {
  if (!who.operator) throw new ApiError(403, `${what} is shared by every workspace. Only the operator of this Pivot can do that.`);
}

/** Clean a list of ideas for a bulk create, or say which line is wrong. */
export function cleanIdeas(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ApiError(400, 'ideas must be a list of text, one idea each.');
  const seen = new Set<string>();
  const out: string[] = [];
  raw.forEach((item, i) => {
    if (typeof item !== 'string') throw new ApiError(400, `Idea ${i + 1} is not text.`);
    const idea = item.trim();
    if (!idea) return;
    if (idea.length > MAX_IDEA_CHARS) throw new ApiError(400, `Idea ${i + 1} is longer than ${MAX_IDEA_CHARS} characters.`);
    const key = idea.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(idea);
  });
  if (!out.length) throw new ApiError(400, 'There are no ideas in that list.');
  if (out.length > MAX_BULK_IDEAS) throw new ApiError(400, `That is ${out.length} ideas. Send at most ${MAX_BULK_IDEAS} at a time.`);
  return out;
}

// ---------- the apps ----------

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * True when the request is addressed to a test's own domain. Such a request
 * belongs to the public edge alone: it must never reach /api, /metrics or the
 * dashboard, whatever process it lands on. Both the Host header and the name
 * a proxy says it was asked for are checked, so neither can be used to slip by.
 */
async function isCustomDomainRequest(c: Context): Promise<boolean> {
  const names = new Set<string>();
  for (const raw of [c.req.header('host'), (c.req.header('x-forwarded-host') ?? '').split(',').at(-1)]) {
    const h = cleanHost(raw);
    if (h && !LOCAL_HOSTS.has(h)) names.add(h);
  }
  if (!names.size) return false;
  const list = [...names];
  return !!(await one(`SELECT 1 AS x FROM domains WHERE status = 'active' AND hostname IN (${marks(list.length)}) LIMIT 1`, ...list));
}

/** /healthz and /readyz: no access check, no secrets, nothing about tests. Not answered on a test's own domain. */
function mountHealth(app: Hono<any>, role: string): void {
  app.get('/healthz', (c) => c.json({ ok: true, role }));
  app.get('/readyz', async (c) => {
    const r = await readiness();
    return c.json(r, r.ready ? 200 : 503);
  });
}

function createApi(): Hono<Env> {
  const api = new Hono<Env>();

  api.use('*', async (c, next) => {
    const result = await authenticate(c);
    if ('refusal' in result) return c.json({ error: result.refusal.error }, result.refusal.status);
    c.set('who', result.principal);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    await next();
  });
  // A bulk create carries up to MAX_BULK_IDEAS ideas; everything else is small.
  const small = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'The request body is too large.' }, 413) });
  const large = bodyLimit({ maxSize: 3 * 1024 * 1024, onError: (c) => c.json({ error: 'The request body is too large.' }, 413) });
  api.use('*', (c, next) => (c.req.path.endsWith('/tests/bulk') ? large(c, next) : small(c, next)));

  api.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.message }, err.status);
    log.error('api error', { path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: 'Something went wrong on the server. The log has the details.' }, 500);
  });

  const who = (c: Ctx) => c.get('who');
  const ws = (c: Ctx) => c.get('who').workspaceId;

  api.get('/status', async (c) => c.json(await statusReport(who(c))));

  // ----- the scoreboard

  api.get('/tests', async (c) => {
    const query = c.req.query();
    const status = query.status as TestStatus | undefined;
    if (status && !['active', 'paused', 'concluded'].includes(status)) throw new ApiError(400, 'status must be active, paused or concluded.');
    const stage = query.stage as Stage | 'desk' | 'market' | undefined;
    if (stage && stage !== 'desk' && stage !== 'market' && !ALL_STAGES.includes(stage)) throw new ApiError(400, `stage must be desk, market or one of: ${ALL_STAGES.join(', ')}.`);
    const sort = query.sort as Sort | undefined;
    if (sort && !SORTS.includes(sort)) throw new ApiError(400, `sort must be one of: ${SORTS.join(', ')}.`);
    const kind = query.kind as TestKind | undefined;
    if (kind && !KINDS.includes(kind)) throw new ApiError(400, `kind must be one of: ${KINDS.join(', ')}.`);
    const board = await scoreboard({
      workspaceId: ws(c),
      page: Number(query.page) || 1,
      pageSize: Number(query.pageSize) || undefined,
      sort,
      dir: query.dir === 'asc' ? 'asc' : 'desc',
      status,
      stage,
      kind,
      needsMe: flag(query.needs),
      takeoff: flag(query.takeoff),
      q: query.q,
    });
    return c.json({ ...board, tests: board.rows, rows: undefined });
  });

  /** What deserves a person right now: takeoffs, decisions, stopped tests, actions with an unknown outcome. */
  api.get('/attention', async (c) => {
    const w = ws(c);
    const [takeoffs, approvals, paused, pausedCount, uncertain, deskDone, deskDoneCount] = await Promise.all([
      all<Test>("SELECT * FROM tests WHERE workspace_id = ? AND takeoff_at IS NOT NULL AND status <> 'concluded' ORDER BY takeoff_at DESC, id LIMIT 12", w),
      all<Approval & { test_slug: string | null; test_idea: string | null }>(
        `SELECT a.*, t.slug AS test_slug, t.idea AS test_idea FROM approvals a LEFT JOIN tests t ON t.id = a.test_id
          WHERE a.workspace_id = ? AND a.status = 'pending' ORDER BY a.created_at, a.id LIMIT 25`,
        w,
      ),
      // A test stopped by an unknown outcome is listed with that outcome, not twice.
      all<Test>(
        `SELECT t.* FROM tests t WHERE t.workspace_id = ? AND t.status = 'paused' AND t.pause_reason IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.test_id = t.id AND e.status = 'uncertain')
          ORDER BY t.updated_at DESC, t.id LIMIT 25`,
        w,
      ),
      count(
        `SELECT COUNT(*)::int AS n FROM tests t WHERE t.workspace_id = ? AND t.status = 'paused' AND t.pause_reason IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.test_id = t.id AND e.status = 'uncertain')`,
        w,
      ),
      effectsOf(who(c), "e.status = 'uncertain' ORDER BY e.created_at DESC, e.id LIMIT 25"),
      // Finished desk checks: nothing was sent; a person promotes or concludes each.
      all<Test>("SELECT * FROM tests WHERE workspace_id = ? AND status = 'active' AND stage = 'desk_done' ORDER BY desk_score DESC NULLS LAST, updated_at DESC, id LIMIT 25", w),
      count("SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = ? AND status = 'active' AND stage = 'desk_done'", w),
    ]);
    const [approvalCount, uncertainCount, numbers] = await Promise.all([
      count("SELECT COUNT(*)::int AS n FROM approvals WHERE workspace_id = ? AND status = 'pending'", w),
      count("SELECT COUNT(*)::int AS n FROM effects e JOIN tests t ON t.id = e.test_id WHERE t.workspace_id = ? AND e.status = 'uncertain'", w),
      takeoffs.length
        ? all<{ test_id: string; sent: number; positive: number; signups: number }>(
            `SELECT t.id AS test_id,
                    (SELECT COUNT(*)::int FROM messages m WHERE m.test_id = t.id AND m.direction = 'out' AND m.status = 'sent') AS sent,
                    (SELECT COUNT(*)::int FROM messages m WHERE m.test_id = t.id AND m.direction = 'in' AND m.classification = 'positive') AS positive,
                    (SELECT COUNT(*)::int FROM events e WHERE e.test_id = t.id AND e.kind = 'signup') AS signups
               FROM tests t WHERE t.id IN (${marks(takeoffs.length)})`,
            ...takeoffs.map((t) => t.id),
          )
        : [],
    ]);
    const byTest = new Map(numbers.map((r) => [r.test_id, r]));
    return c.json({
      takeoffs: takeoffs.map((t) => {
        const m = byTest.get(t.id) ?? { sent: 0, positive: 0, signups: 0 };
        return {
          id: t.id,
          slug: t.slug,
          idea: t.idea,
          stage: t.stage,
          status: t.status,
          takeoffAt: t.takeoff_at,
          signalScore: t.signal_score,
          positive: Number(m.positive),
          signups: Number(m.signups),
          signal: explainSignal({ sent: Number(m.sent), positive: Number(m.positive), signups: Number(m.signups) }),
        };
      }),
      approvals: {
        count: approvalCount,
        items: approvals.map((a) => ({ id: a.id, kind: a.kind, summary: a.summary, createdAt: a.created_at, test: a.test_id ? { id: a.test_id, slug: a.test_slug, idea: a.test_idea } : null })),
      },
      paused: { count: pausedCount, items: paused.map((t) => ({ id: t.id, slug: t.slug, idea: t.idea, stage: t.stage, reason: t.pause_reason, since: t.updated_at })) },
      uncertain: { count: uncertainCount, items: uncertain.map(effectView) },
      deskDone: {
        count: deskDoneCount,
        items: deskDone.map((t) => ({ id: t.id, slug: t.slug, idea: t.idea, kind: t.kind, deskScore: t.desk_score, panelScore: t.panel_score, since: t.updated_at })),
      },
    });
  });

  // ----- creating tests

  api.post('/tests', async (c) => {
    const body = await readBody(c);
    const budgetUsd = positiveUsd(body.budgetUsd ?? body.budget, 'budgetUsd');
    // kind: idea (default), discovery (idea is who to ask) or repo (repo is owner/name). deskOnly stops after the desk check.
    const test = await startTest(ws(c), { idea: body.idea, kind: body.kind, deskOnly: body.deskOnly, repo: body.repo ?? body.repoId, budgetUsd, licenseReviewed: body.licenseReviewed });
    return c.json({ test: await testSummary(test) }, 201);
  });

  /** Many ideas at once. Blank lines and repeats within the list are skipped. */
  api.post('/tests/bulk', async (c) => {
    const body = await readBody(c);
    const budgetUsd = positiveUsd(body.budgetUsd ?? body.budget, 'budgetUsd');
    const ideas = cleanIdeas(body.ideas);
    const given = Array.isArray(body.ideas) ? body.ideas.length : 0;
    if (body.deskOnly !== undefined && body.deskOnly !== null && typeof body.deskOnly !== 'boolean') throw new ApiError(400, 'deskOnly must be true or false.');
    const made = await createTests(ideas, { budgetUsd, workspaceId: ws(c), deskOnly: body.deskOnly === true });
    return c.json({ created: made.length, skipped: given - made.length, tests: made.map((t) => ({ id: t.id, slug: t.slug, idea: t.idea })) }, 201);
  });

  // ----- one test

  api.get('/tests/:id', async (c) => c.json(await testDetail(who(c), await needTest(ws(c), c.req.param('id')))));

  /** The landing page's HTML, for the sandboxed preview. Fetched once per page, not on every poll. */
  api.get('/tests/:id/page', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const page = await one<Page>("SELECT * FROM pages WHERE test_id = ? ORDER BY (status <> 'retired') DESC, created_at DESC LIMIT 1", test.id);
    if (!page) throw new ApiError(404, 'This test has no page yet.');
    return c.json({ id: page.id, slug: page.slug, title: page.title, status: page.status, url: pageUrl(page.slug), html: page.html });
  });

  const fresh = async (id: string) => testSummary((await one<Test>('SELECT * FROM tests WHERE id = ?', id))!);

  api.post('/tests/:id/pause', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    if (test.status === 'concluded') throw new ApiError(409, 'This test is concluded.');
    const body = await readBody(c);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : 'Paused by you.';
    await pauseTest(test.id, reason);
    return c.json({ test: await fresh(test.id) });
  });

  api.post('/tests/:id/resume', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    if (test.status === 'concluded') throw new ApiError(409, 'This test is concluded.');
    const body = await readBody(c);
    const addBudgetUsd = positiveUsd(body.addBudgetUsd, 'addBudgetUsd');
    const uncertain = await count("SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ? AND status = 'uncertain'", test.id);
    if (uncertain > 0) throw new ApiError(409, 'This test has an outside action whose outcome is unknown. Resolve it first, then resume.');
    await resumeTest(test.id, { addBudgetUsd });
    return c.json({ test: await fresh(test.id) });
  });

  /** Raise the budget without touching the test's status or its wait. */
  api.post('/tests/:id/budget', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    if (test.status === 'concluded') throw new ApiError(409, 'This test is concluded.');
    const body = await readBody(c);
    const add = positiveUsd(body.addBudgetUsd, 'addBudgetUsd');
    if (add === undefined) throw new ApiError(400, 'addBudgetUsd is required.');
    await run('UPDATE tests SET budget_usd = budget_usd + ?, updated_at = ? WHERE id = ?', add, now(), test.id);
    return c.json({ test: await fresh(test.id) });
  });

  api.post('/tests/:id/conclude', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    if (test.status === 'concluded') throw new ApiError(409, 'This test is already concluded.');
    const body = await readBody(c);
    const verdict = body.verdict as Verdict;
    if (!VERDICTS.includes(verdict)) throw new ApiError(400, `verdict must be one of: ${VERDICTS.join(', ')}.`);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) throw new ApiError(400, 'Say why, so the verdict has a reason next to it.');
    await concludeByPerson(test, verdict, reason.slice(0, MAX_NOTE_CHARS));
    return c.json({ test: await fresh(test.id) });
  });

  /** Queue the next stage to run as soon as a worker is free, ignoring any wait. A worker does the work, not this process. */
  api.post('/tests/:id/run', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    if (test.status !== 'active') throw new ApiError(409, `This test is ${test.status}.`);
    if (!RUNNABLE.has(test.stage)) {
      throw new ApiError(409, test.stage === 'awaiting_approval' ? 'This test is waiting for your approval, so there is nothing to run.' : `Nothing to run: the test is ${test.stage.replace(/_/g, ' ')}.`);
    }
    await runNow(test.id);
    return c.json({ queued: true, stage: test.stage, message: 'Queued. A worker picks it up within a second or two. If nothing happens, no worker is running: start one with `pivot worker` (or `pivot serve`).' }, 202);
  });

  /** Export the test as a company workspace: a folder on the machine running the API. */
  api.post('/tests/:id/graduate', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const outDir = test.workspace_id === DEFAULT_WORKSPACE ? undefined : join(config.root, 'companies', test.workspace_id, test.slug);
    try {
      const out = await graduate(test.id, { outDir });
      return c.json({ dir: out.dir, files: out.files });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/already exists/.test(message)) throw new ApiError(409, `${message}. This test was graduated before; move or empty that folder to export it again.`);
      throw e;
    }
  });

  // ----- desk checks and the synthetic panel

  /** Send a finished desk check on to the market: it joins the queue for a place. Nothing is sent without an approval later. */
  api.post('/tests/:id/promote', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    await promoteByPerson(test);
    return c.json({ test: await fresh(test.id) });
  });

  /** The desk report: verdict, reasons, competitors with sources, the buyer, the synthetic panel, and the criteria. */
  api.get('/tests/:id/desk', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    return c.json({ test: { id: test.id, slug: test.slug, idea: test.idea, kind: test.kind, stage: test.stage, status: test.status, deskOnly: !!test.desk_only }, report: await deskReportFor(test) });
  });

  /** What the synthetic panel said. Synthetic: never market evidence. */
  api.get('/tests/:id/panel', async (c) => c.json({ panel: await panelOf(await needTest(ws(c), c.req.param('id'))) }));

  // ----- idea candidates: ideas that came from the market

  api.get('/ideas', async (c) => {
    const q = c.req.query();
    return c.json(await ideaList(ws(c), { status: q.status ?? 'new', source: q.source || undefined, limit: Number(q.limit) || undefined, offset: Number(q.offset) || undefined }));
  });

  api.get('/ideas/:id', async (c) => c.json({ idea: (await candidateViews([await needCandidate(ws(c), c.req.param('id'))]))[0] }));

  api.post('/ideas/:id/start', async (c) => {
    const body = await readBody(c);
    const started = await startIdea(ws(c), c.req.param('id'), { deskOnly: body.deskOnly === true, budgetUsd: positiveUsd(body.budgetUsd, 'budgetUsd'), licenseReviewed: body.licenseReviewed === true });
    return c.json({ test: await testSummary(started.test), already: started.already }, started.already ? 200 : 201);
  });

  api.post('/ideas/:id/dismiss', async (c) => {
    await dismissIdea(ws(c), c.req.param('id'));
    return c.json({ idea: (await candidateViews([await needCandidate(ws(c), c.req.param('id'))]))[0] });
  });

  // ----- open-source projects. The index is shared by every workspace; a test started from it is not.

  api.get('/repos', async (c) => {
    const q = c.req.query();
    return c.json(await repoList(ws(c), { sort: q.sort, licenseClass: q.licenseClass ?? q.license, minStars: q.minStars, limit: q.limit, offset: q.offset, dismissed: flag(q.dismissed) }));
  });

  api.post('/repos', async (c) => {
    const body = await readBody(c);
    return c.json({ repo: repoView(await addRepoByRef(body.repo ?? body.fullName ?? body.url)) }, 201);
  });

  api.post('/repos/index', async (c) => {
    needOperator(who(c), 'The index of open-source projects');
    return c.json(await queueRepoIndex(), 202);
  });

  // A project is named by its id, or by owner/name (two path parts).
  const repoRef = (c: Ctx) => (c.req.param('name') ? `${c.req.param('owner')}/${c.req.param('name')}` : c.req.param('owner')!);
  const getRepoRoute = async (c: Ctx) => c.json({ repo: repoView(await needRepo(repoRef(c))) });
  const startRepoRoute = async (c: Ctx) => {
    const body = await readBody(c);
    const started = await startRepoTest(ws(c), await needRepo(repoRef(c)), { deskOnly: body.deskOnly === true, budgetUsd: positiveUsd(body.budgetUsd, 'budgetUsd'), licenseReviewed: body.licenseReviewed === true });
    return c.json({ test: await testSummary(started.test), already: started.already }, started.already ? 200 : 201);
  };
  const dismissRepoRoute = async (c: Ctx) => {
    needOperator(who(c), 'The index of open-source projects');
    const repo = await needRepo(repoRef(c));
    await deps.dismissRepo(repo.id);
    return c.json({ dismissed: true, id: repo.id });
  };
  api.post('/repos/:owner/:name/start', startRepoRoute);
  api.post('/repos/:owner/:name/dismiss', dismissRepoRoute);
  api.post('/repos/:owner/start', startRepoRoute);
  api.post('/repos/:owner/dismiss', dismissRepoRoute);
  api.get('/repos/:owner/:name', getRepoRoute);
  api.get('/repos/:owner', getRepoRoute);

  // ----- the sender profile: who outreach is written as. True facts, entered by the owner.

  api.get('/sender', async (c) => c.json({ profile: await readSenderProfile(ws(c)), limits: { maxFacts: MAX_FACTS, maxFactChars: MAX_FACT_CHARS } }));

  api.put('/sender', async (c) => c.json({ profile: await saveSenderProfile(ws(c), await readBody(c)) }));

  // ----- the effects ledger

  api.get('/tests/:id/effects', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const rows = await all<EffectRow>('SELECT * FROM effects WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 500', test.id);
    return c.json({ effects: rows.map((e) => effectView({ ...e, test_slug: test.slug, test_idea: test.idea })) });
  });

  api.get('/effects', async (c) => {
    const status = c.req.query('status') ?? 'uncertain';
    if (!['uncertain', 'pending', 'failed', 'done', 'all'].includes(status)) throw new ApiError(400, 'status must be uncertain, pending, failed, done or all.');
    const rows = status === 'all' ? await effectsOf(who(c), '1 = 1 ORDER BY e.created_at DESC, e.id LIMIT 200') : await effectsOf(who(c), 'e.status = ? ORDER BY e.created_at DESC, e.id LIMIT 200', status);
    return c.json({ effects: rows.map(effectView) });
  });

  /** A person settles an action whose outcome was unknown, after checking the provider. The test stays paused until they resume it. */
  api.post('/effects/resolve', async (c) => {
    const body = await readBody(c);
    const key = typeof body.key === 'string' ? body.key : '';
    if (!key) throw new ApiError(400, 'key is required: the key of the effect to resolve.');
    const outcome = body.outcome;
    if (outcome !== 'done' && outcome !== 'failed') throw new ApiError(400, 'outcome must be "done" (it happened) or "failed" (it did not).');
    const [effect] = await effectsOf(who(c), 'e.idempotency_key = ? LIMIT 1', key);
    if (!effect) throw new ApiError(404, 'No such effect.');
    if (effect.status !== 'uncertain') throw new ApiError(409, `That effect is ${effect.status}, not uncertain. There is nothing to resolve.`);
    await resolveEffect(key, outcome, outcome === 'done' ? body.response : undefined);
    const [after] = await effectsOf(who(c), 'e.idempotency_key = ? LIMIT 1', key);
    const test = effect.test_id ? await one<Test>('SELECT * FROM tests WHERE id = ?', effect.test_id) : undefined;
    return c.json({
      effect: effectView(after),
      test: test ? { id: test.id, slug: test.slug, status: test.status, pause_reason: test.pause_reason } : null,
      next: test && test.status === 'paused' ? 'Resolved. The test is still paused: resume it to continue.' : 'Resolved.',
    });
  });

  // ----- custom domains

  api.get('/tests/:id/domains', async (c) => c.json({ domains: await domainsOf((await needTest(ws(c), c.req.param('id'))).id) }));

  api.post('/tests/:id/domains', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const body = await readBody(c);
    const domain = await attachDomain(test, body.hostname);
    return c.json({ domain, domains: await domainsOf(test.id) }, 201);
  });

  api.post('/tests/:id/domains/:hostname/activate', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const domain = await activateDomain(test, c.req.param('hostname'));
    return c.json({ domain, domains: await domainsOf(test.id) });
  });

  api.delete('/tests/:id/domains/:hostname', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    await detachDomain(test, c.req.param('hostname'));
    return c.json({ domains: await domainsOf(test.id) });
  });

  // ----- approvals

  const mode = () => ({ sendMode: config.sendMode, live: config.sendMode === 'instantly' });

  // ----- sending mailboxes

  api.get('/senders', async (c) => c.json(await sendingMailboxes(ws(c))));

  /** Read every mailbox from Instantly. A read: nothing there is created, changed, paused or switched on. */
  api.post('/senders/sync', async (c) => {
    needOperator(who(c), 'Syncing mailboxes from the sending provider');
    const result = await deps.syncIdentities(ws(c));
    return c.json({ sync: result, ...(await sendingMailboxes(ws(c))) });
  });

  api.post('/senders/retire', async (c) => {
    const body = await readBody(c);
    return c.json({ retired: await retireMailbox(ws(c), body.email, body.reason), ...(await sendingMailboxes(ws(c))) });
  });

  api.post('/senders/resume', async (c) => {
    const body = await readBody(c);
    return c.json({ resumed: await resumeMailbox(ws(c), body.email), ...(await sendingMailboxes(ws(c))) });
  });

  api.get('/tests/:id/sender', async (c) => c.json({ sendsFrom: await sendsFrom(await needTest(ws(c), c.req.param('id'))) }));

  api.post('/tests/:id/sender', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const body = await readBody(c);
    const mailbox = await assignByPerson(test, body.email);
    return c.json({ mailbox, sendsFrom: await sendsFrom(test) });
  });

  api.delete('/tests/:id/sender', async (c) => {
    const test = await needTest(ws(c), c.req.param('id'));
    const released = await releaseByPerson(test);
    return c.json({ ...released, sendsFrom: await sendsFrom(test) });
  });

  api.get('/approvals', async (c) => {
    const status = c.req.query('status') ?? 'pending';
    const rows = status === 'all' ? await all<Approval>('SELECT * FROM approvals WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', ws(c)) : await pendingIn(ws(c), 50);
    const total = status === 'all' ? rows.length : await count("SELECT COUNT(*)::int AS n FROM approvals WHERE workspace_id = ? AND status = 'pending'", ws(c));
    return c.json({ approvals: await Promise.all(rows.map(approvalDetail)), total, ...mode() });
  });

  api.get('/approvals/:id', async (c) => c.json({ approval: await approvalDetail(await needApproval(ws(c), c.req.param('id'))), ...mode() }));

  const decideRoute = (decision: 'approved' | 'rejected') => async (c: Ctx) => {
    const a = await needApproval(ws(c), c.req.param('id')!);
    if (a.status !== 'pending') throw new ApiError(409, `This was already ${a.status}.`);
    // A playbook is the prompt every workspace's tests run on.
    if (a.kind === 'playbook_change' && decision === 'approved') needOperator(who(c), 'A playbook');
    const note = optionalNote(await readBody(c));
    let decided: Approval;
    try {
      decided = await decide(a.id, decision, note);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/already (approved|rejected)/.test(message)) throw new ApiError(409, 'This was already decided.');
      throw e;
    }
    return c.json({ approval: await approvalDetail(decided), ...mode() });
  };
  api.post('/approvals/:id/approve', decideRoute('approved'));
  api.post('/approvals/:id/reject', decideRoute('rejected'));

  // ----- learnings

  api.get('/learnings', async (c) => {
    const rows = await all<Learning & { test_slug: string | null; test_idea: string | null }>(
      `SELECT l.*, t.slug AS test_slug, t.idea AS test_idea
         FROM learnings l LEFT JOIN tests t ON t.id = l.test_id
        WHERE l.workspace_id = ?
        ORDER BY l.created_at DESC, l.id DESC LIMIT 500`,
      ws(c),
    );
    return c.json({ learnings: rows });
  });

  // ----- the system

  api.get('/system', async (c) => c.json(await systemReport(who(c))));

  api.get('/system/queue', async (c) => {
    needOperator(who(c), 'The job queue');
    return c.json({ queue: await queueStats() });
  });

  api.get('/system/jobs/dead', async (c) => {
    needOperator(who(c), 'The job queue');
    return c.json({ jobs: await deadJobs(200) });
  });

  api.get('/system/breakers', async (c) => {
    needOperator(who(c), 'Circuit breakers');
    return c.json({ breakers: await breakers() });
  });

  api.post('/system/breakers/:provider/reset', async (c) => {
    needOperator(who(c), 'A circuit breaker');
    const provider = c.req.param('provider');
    const removed = await resetBreaker(provider);
    if (!removed) throw new ApiError(404, `No circuit breaker for "${provider}".`);
    log.info('circuit breaker reset by a person', { provider });
    return c.json({ breakers: await breakers() });
  });

  /** The stop switch: no send stage runs anywhere while it is set. */
  api.get('/system/sending', async (c) => {
    const reason = await sendingStopped();
    return c.json({ stopped: reason !== null, reason });
  });

  api.post('/system/sending/stop', async (c) => {
    needOperator(who(c), 'The stop switch');
    const body = await readBody(c);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : 'Stopped from the dashboard.';
    return c.json(await stopEverything(reason));
  });

  // ----- playbooks: the prompts every workspace's tests run on

  api.get('/system/playbooks', async (c) => {
    needOperator(who(c), 'The playbooks');
    return c.json({ playbooks: await playbookSummaries() });
  });

  api.get('/system/playbooks/:name', async (c) => {
    needOperator(who(c), 'The playbooks');
    return c.json(await playbookDetail(c.req.param('name')));
  });

  /** Go back to the version before the one in force, or to a named one ("shipped" for the file). Recorded as a new version. */
  api.post('/system/playbooks/:name/rollback', async (c) => {
    needOperator(who(c), 'A playbook');
    const body = await readBody(c);
    if (body.to !== undefined && body.to !== null && typeof body.to !== 'string') throw new ApiError(400, 'to must be a version id.');
    const made = await rollBack(c.req.param('name'), (body.to as string | undefined) ?? undefined);
    return c.json({ version: { id: made.id, note: made.note, createdAt: made.created_at }, ...(await playbookDetail(c.req.param('name'))) });
  });

  // ----- data requests. Answers are counts only; the address is never echoed or logged.

  api.post('/people/suppress', async (c) => {
    const body = await readBody(c);
    return c.json(await suppressAddress(ws(c), body.email, body.reason ?? 'manual'));
  });

  api.post('/people/forget', async (c) => {
    const body = await readBody(c);
    const done = await forgetPerson(ws(c), body.email);
    log.info('a person was forgotten on request', { workspace: ws(c), prospects: done.prospects, repliesRemoved: done.repliesRemoved, sentRemoved: done.sentRemoved, signupsRemoved: done.signupsRemoved });
    return c.json(done);
  });

  api.post('/system/sending/allow', async (c) => {
    needOperator(who(c), 'The stop switch');
    await allowSending();
    log.warn('sending allowed again by a person');
    return c.json({ stopped: false, reason: null, next: 'Sending is allowed again. Tests that were paused by the stop stay paused: resume each one you want to continue.' });
  });

  // Unknown API paths end here rather than falling through to the public routes or the UI.
  api.all('*', (c) => c.json({ error: 'Not found' }, 404));
  return api;
}

/**
 * The API app. mode "api" serves the dashboard and its API only; "serve"
 * also mounts the public routes, for one process that does everything.
 */
export function createApp(opts: { mode?: 'api' | 'serve' } = {}): Hono {
  const mode = opts.mode ?? 'serve';
  const app = new Hono();

  // A test's own domain is the public edge and nothing else. In `serve` the public app answers it
  // (its page, its form, its links, 404 for the rest); the API process on its own answers nothing.
  app.use('*', async (c, next) => {
    if (!(await isCustomDomainRequest(c))) return next();
    if (mode === 'serve') return publicApp.fetch(c.req.raw, c.env as object);
    return c.text('Not found', 404, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  });
  mountHealth(app, mode);

  // The same access rule as /api, and only for the operator: these numbers span every workspace.
  app.get('/metrics', async (c) => {
    const result = await authenticate(c);
    if ('refusal' in result) return c.json({ error: result.refusal.error }, result.refusal.status);
    if (!result.principal.operator) return c.json({ error: 'Metrics cover every workspace. Only the operator of this Pivot can read them.' }, 403);
    c.header('Cache-Control', 'no-store');
    return c.text(await metricsText(), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
  });

  // /api first, so nothing mounted later can answer for it.
  app.route('/api', createApi());
  if (mode === 'serve') app.route('/', publicApp);
  app.all('*', (c) => serveUi(c));
  return app;
}

/**
 * The public edge on its own (`pivot public`): the public app's own fetch,
 * and nothing else, for every request. The one addition is a health check
 * for the load balancer, answered only when the request is not for a test's
 * own domain. No /api, no /metrics, no dashboard.
 */
export function createPublicEdgeApp(): Hono {
  const app = new Hono();
  const pass = (c: Context) => publicApp.fetch(c.req.raw, c.env as object);
  app.get('/healthz', async (c) => ((await isCustomDomainRequest(c)) ? pass(c) : c.json({ ok: true, role: 'public' })));
  app.get('/readyz', async (c) => {
    if (await isCustomDomainRequest(c)) return pass(c);
    const r = await readiness();
    return c.json(r, r.ready ? 200 : 503);
  });
  app.all('*', pass);
  return app;
}

export interface Listening {
  url: string;
  host: string;
  port: number;
  /** Stop accepting connections, let requests in flight finish (up to graceMs), then resolve. */
  close: (graceMs?: number) => Promise<void>;
}

export function startServer(opts: { app?: Hono; port?: number; host?: string } = {}): Promise<Listening> {
  const host = opts.host ?? (process.env.HOST?.trim() || '127.0.0.1');
  const port = opts.port ?? config.port;
  const app = opts.app ?? createApp();
  return new Promise((ok, no) => {
    const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
      ok({
        url: `http://${host.includes(':') ? `[${host}]` : host}:${info.port}`,
        host,
        port: info.port,
        close: (graceMs = 10_000) =>
          new Promise<void>((done) => {
            const http = server as unknown as Server;
            const force = setTimeout(() => http.closeAllConnections?.(), graceMs);
            server.close(() => {
              clearTimeout(force);
              done();
            });
            http.closeIdleConnections?.();
          }),
      });
    });
    server.once('error', (e: NodeJS.ErrnoException) => no(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is already in use. Is another Pivot running? Set PORT (or PUBLIC_PORT) to use another.`) : e));
  });
}
