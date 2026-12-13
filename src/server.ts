// The API process: JSON under /api, health and metrics at the root, and the built dashboard for
// every other path. The public edge (src/public.ts) is mounted here only in `pivot serve`.
// Every /api request belongs to a workspace (src/access/auth.ts) and sees only that workspace's rows:
// a test id from another workspace is a 404, the same as one that does not exist.

import { bookingDraft, review } from './company/runs/review';
import { explorationList, explorationSchema, loadProposals, queueExploration } from './company/runs/explorations';
import { companies, launchCompanies, launchSchema, publish, publishSchema } from './company/runs/companies';
import { companyPage, expired } from './company/runs/company-runtime';
import { createAuthRoutes, createCompanyOsApi } from './company/router';
import { createHouseApi, renderBootstrapPageHtml, renderHousePageHtml } from './house/router';
import { studyEvidence, studyModeLive, type SpendPayload } from './market/studies';
import { jeanConfigProblem } from './tools/jean';
import { generateJson } from './model/llm';
import { getMemo, memoNow } from './market/memo';
import { MAX_DROP_CHARS, MAX_IDEA_CHARS } from './market/intake';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { authenticate, DEFAULT_WORKSPACE, type Principal } from './access/auth';
import { pauseActiveCampaigns } from './market/campaigns';
import { deskReport } from './market/deskreport';
import { addRepo, dismissRepo, getRepo, listRepos } from './repos/store';
import { config } from './core/config';
import { allowSending, sendingStopped, stopSending } from './core/control';
import { all, count, insertIfAbsent, now, one, run, suppress, tx } from './core/db';
import { resolveEffect, type EffectRow } from './core/effects';
import { concludeTest, createTest, createTests, pauseTest, promoteTest, reshapeTest, resumeTest, runNow } from './core/engine';
import { decide, getApproval, pendingApprovals } from './core/gate';
import { graduate } from './company/runs/graduate';
import { dismissCandidate, fileCandidate, getCandidate, listCandidates, startFromCandidate } from './portfolio/ideas';
import { resetBreaker } from './core/http';
import { enqueue, queueStats, type Job } from './core/jobs';
import { pageUrl, trackedUrl } from './market/links';
import { log } from './core/log';
import { sentToday, testMetrics } from './market/metrics';
import { currentPlaybook, listPlaybooks, playbookHistory, rollbackPlaybook } from './model/playbooks';
import { MARKET_STAGES, wilsonLower } from './portfolio/portfolio';
import { cleanHost, publicApp } from './public';
import { KINDS, scoreboard, SORTS, STAGES as ALL_STAGES, type Sort } from './portfolio/scoreboard';
import { getSenderProfile, MAX_FACT_CHARS, MAX_FACTS, setSenderProfile, type SenderProfile } from './sending/sender';
import { assignSender, DOMAIN_COOLDOWN_DAYS, heldBy, identityByEmail, listIdentities, READY_WARMUP_SCORE, releaseSender } from './sending/senders';
import { resumeIdentity, retireIdentity, sendsFrom, syncIdentities, type IdentityView, type SyncResult } from './sending/senders';
import type { Approval, BatchSender, CandidateEvidence, EventRow, HypothesisRow, IdeaCandidate, Learning, LicenseClass } from './core/types';
import type { Message, Page, PanelPersona, PanelResponse, PlaybookChangePayload, Prospect, Repo, ResearchNote, Run } from './core/types';
import type { SendBatchPayload, Stage, Test, TestKind, TestStatus, Variant, Verdict } from './core/types';

const VERDICTS: Verdict[] = ['pull', 'no_pull', 'inconclusive'];
const RUNNABLE = new Set<string>(['research', 'hypothesize', 'panel', 'screen', 'page', 'prospects', 'outreach', 'send', 'signal', 'learn']);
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
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Trimmed text cut to max, or the fallback when there is none. */
const textOr = (v: unknown, fallback: string, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fallback);
const strings = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string');
const uniq = (xs: unknown[]) => [...new Set(xs.filter((x): x is string => typeof x === 'string' && !!x))];
const pickOf = <T, K extends keyof T>(o: T, keys: K[]) => Object.fromEntries(keys.map((k) => [k, o[k]])) as Pick<T, K>;

function safeParse<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

/** `sql` ends in "IN"; the ids fill the list. No ids, no query. */
const allIn = <T>(sql: string, ids: string[], ...before: (string | number)[]): Promise<T[]> =>
  ids.length ? all<T>(`${sql} (${marks(ids.length)})`, ...before, ...ids) : Promise.resolve([]);

/** Run fn; an error whose message matches a rule is answered as that rule says. */
async function mapErrors<T>(fn: () => Promise<T>, rules: [RegExp, ApiError['status'], ((message: string) => string)?][]): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const rule = rules.find(([re]) => re.test(errMsg(e)));
    if (rule) throw new ApiError(rule[1], rule[2] ? rule[2](errMsg(e)) : errMsg(e));
    throw e;
  }
}

const IN_MARKET = `stage IN (${marks(MARKET_STAGES.length)})`;
const testById = async (id: string) => (await one<Test>('SELECT * FROM tests WHERE id = ?', id))!;
const pendingCount = (workspaceId: string) => count("SELECT COUNT(*)::int AS n FROM approvals WHERE workspace_id = ? AND status = 'pending'", workspaceId);
const uncertainCount = (testId: string) => count("SELECT COUNT(*)::int AS n FROM effects WHERE status = 'uncertain' AND test_id = ?", testId);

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
export function explainSignal(m: import('./portfolio/portfolio').SignalInput): SignalExplained {
  if (m.sent <= 0) return { sent: 0, responses: 0, rate: null, lower: null, text: 'No email has been sent for this test yet, so there is no signal to score.' };
  const responses = Math.min(m.sent, m.company?.bookedProspects ?? (m.positive + m.signups));
  const lower = wilsonLower(responses, m.sent);
  const text = m.company
    ? `${responses} distinct recipients booked from ${m.sent} emails sent. Conservative rate ${pct(lower)}.`
    : responses === 0
      ? `No positive responses out of ${m.sent} sent.`
      : `${responses} positive response${responses === 1 ? '' : 's'} out of ${m.sent} sent; cautiously at least ${pct(lower)}.`;
  return { sent: m.sent, responses, rate: responses / m.sent, lower, text };
}

// ---------- shapes the API returns ----------

type OpenJob = Pick<Job, 'id' | 'status' | 'run_at' | 'attempts' | 'max_attempts' | 'last_error'>;

async function testFlags(test: Test) {
  const [pending, uncertain, job] = await Promise.all([
    count("SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending' AND test_id = ?", test.id),
    uncertainCount(test.id),
    one<OpenJob>("SELECT * FROM jobs WHERE test_id = ? AND kind = 'stage' AND status IN ('queued', 'running') LIMIT 1", test.id),
  ]);
  const open = test.status !== 'concluded';
  const needsReason = !open ? null : pending > 0 ? 'approval' : uncertain > 0 ? 'uncertain_effect'
    : test.status === 'paused' && test.pause_reason ? 'paused' : test.stage === 'desk_done' ? 'desk_done' : null;
  return {
    flags: {
      ...{ pendingApprovals: pending, uncertainEffects: uncertain, needsMe: needsReason !== null, needsReason, waitingOnYou: open && pending > 0 },
      ...{ running: job?.status === 'running', nextRunAt: job?.status === 'queued' ? job.run_at : null, jobAttempts: job?.attempts ?? null },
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
    const score = test.desk_score ?? -1;
    const [inMarket, ahead] = await Promise.all([
      count(`SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = ? AND status = 'active' AND ${IN_MARKET}`, test.workspace_id, ...MARKET_STAGES),
      count(
        `SELECT COUNT(*)::int AS n FROM tests WHERE workspace_id = ? AND status = 'active' AND stage = 'awaiting_capacity' AND id <> ?
           AND (COALESCE(desk_score, -1) > ? OR (COALESCE(desk_score, -1) = ? AND created_at < ?))`,
        test.workspace_id, test.id, score, score, test.created_at,
      ),
    ]);
    const queue = ahead === 0 ? 'it is next in line' : `${ahead} test${ahead === 1 ? ' is' : 's are'} ahead of it`;
    return `Scored and waiting for a place in the market: ${inMarket} of ${config.maxInMarket} places are in use, and ${queue}.`;
  }
  if (!job) return 'Nothing is queued for this test. Use "Run next stage now" to queue it.';
  if (job.status === 'running') return `Running now (attempt ${job.attempts} of ${job.max_attempts}).`;
  if (job.run_at > now()) {
    if (job.attempts > 0 && job.last_error) {
      return `The last attempt failed (${job.last_error.slice(0, 300)}). It tries again at the time shown; attempt ${job.attempts + 1} of ${job.max_attempts}.`;
    }
    if (test.stage === 'signal') {
      return `Collecting replies and page visits. It looks again at the time shown, and decides what to change once the ${config.signalWindowHours}-hour window closes.`;
    }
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
        ? 'Open Apollo and look at the credit usage and recent activity for this account.'
        : `Open your ${e.provider} account and look at its recent activity.`;
  return `${where} You are checking whether "${what}" went through. If it did, choose "It happened"; a later step may need what it produced (an id, for example), which you can paste as JSON. If it did not, choose "It did not happen" and Company in a Box will do it again. Then resume the test.`;
}

type EffectWithTest = EffectRow & { test_slug: string | null; test_idea: string | null };

function effectView(e: EffectWithTest) {
  const uncertain = e.status === 'uncertain';
  const request = e.request_json && e.request_json.length > 2000 ? `${e.request_json.slice(0, 2000)}…` : e.request_json || null;
  return {
    ...{ id: e.id, key: e.idempotency_key, kind: e.kind, provider: e.provider, status: e.status, uncertain, error: e.error, costUsd: e.cost_usd, request },
    ...{ hasResult: !!e.response_json && e.response_json !== 'null', createdAt: e.created_at, finishedAt: e.finished_at },
    check: uncertain ? whatToCheck(e) : null,
    test: e.test_id ? { id: e.test_id, slug: e.test_slug ?? null, idea: e.test_idea ?? null } : null,
  };
}
const effectsOfTest = (test: Test, rows: EffectRow[]) => rows.map((e) => effectView({ ...e, test_slug: test.slug, test_idea: test.idea }));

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
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    return { problem: 'A host name is made of letters, digits and hyphens, separated by dots.' };
  }
  const tld = labels[labels.length - 1];
  if (!/^[a-z][a-z0-9-]*[a-z0-9]$/.test(tld)) return { problem: 'That is an address, not a domain name.' };
  if (['localhost', 'local', 'internal', 'invalid', 'test', 'example'].includes(tld)) return { problem: `".${tld}" is not a public domain.` };
  let own = '';
  try {
    own = new URL(config.publicBaseUrl).hostname.toLowerCase();
  } catch {
    /* no base url to protect */
  }
  if (own && h === own) return { problem: "That is Company in a Box's own public address." };
  return { hostname: h };
}

interface DomainRow {
  hostname: string;
  test_id: string;
  status: 'pending' | 'active';
  created_at: string;
}

export const domainsOf = (testId: string) => all<DomainRow>('SELECT * FROM domains WHERE test_id = ? ORDER BY created_at, hostname', testId);
const domainRow = async (hostname: string) => (await one<DomainRow>('SELECT * FROM domains WHERE hostname = ?', hostname))!;

function needHostname(raw: unknown): string {
  const cleaned = cleanHostname(raw);
  if ('problem' in cleaned) throw new ApiError(400, cleaned.problem);
  return cleaned.hostname;
}

/** Record a host name for a test as pending. Nothing is served on it until it is marked active. */
export async function attachDomain(test: Test, raw: unknown): Promise<DomainRow> {
  const hostname = needHostname(raw);
  const made = await insertIfAbsent('domains', { hostname, test_id: test.id, status: 'pending', created_at: now() });
  const row = await domainRow(hostname);
  if (!made && row.test_id !== test.id) throw new ApiError(409, `${hostname} is already attached to another test.`);
  return row;
}

/** Change one of this test's domains, or say it is not attached to it. */
async function changeDomain(test: Test, raw: unknown, sql: string): Promise<string> {
  const hostname = needHostname(raw);
  if (!(await run(sql, hostname, test.id))) throw new ApiError(404, `${hostname} is not attached to this test.`);
  return hostname;
}

/** The explicit second step: say that DNS points here and the page should be served on this name. */
export const activateDomain = async (test: Test, raw: unknown): Promise<DomainRow> =>
  domainRow(await changeDomain(test, raw, "UPDATE domains SET status = 'active' WHERE hostname = ? AND test_id = ?"));

export async function detachDomain(test: Test, raw: unknown): Promise<void> {
  await changeDomain(test, raw, 'DELETE FROM domains WHERE hostname = ? AND test_id = ?');
}

// ---------- one test in full ----------

const RETURNED_PROSPECT = 'id, test_id, hypothesis_id, name, first_name, title, company, domain, email, linkedin_url, country, source, source_id, status, fit, fit_reason, created_at';

export async function testDetail(who: Principal, test: Test) {
  const id = test.id;
  const [hypRows, notes, pageRows, prospects, metrics, variantRows, messageRows, eventRows, runRows, approvalRows, learnings, effects, domains, f] =
    await Promise.all([
      all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version, created_at', id),
      all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at', id),
      all<Omit<Page, 'html'>>(
        "SELECT id, test_id, hypothesis_id, slug, title, status, created_at FROM pages WHERE test_id = ? ORDER BY (status <> 'retired') DESC, created_at DESC LIMIT 1",
        id,
      ),
      all<Omit<Prospect, 'raw_json'>>(`SELECT ${RETURNED_PROSPECT} FROM prospects WHERE test_id = ? ORDER BY created_at LIMIT 1000`, id),
      testMetrics(id),
      all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY created_at, label', id),
      all<Message>('SELECT * FROM messages WHERE test_id = ? ORDER BY COALESCE(sent_at, created_at) DESC, created_at DESC, id LIMIT 1000', id),
      all<EventRow>('SELECT * FROM events WHERE test_id = ? ORDER BY created_at DESC, id LIMIT 50', id),
      all<Run>('SELECT * FROM runs WHERE test_id = ? ORDER BY started_at DESC, id DESC LIMIT 200', id),
      all<Approval>('SELECT * FROM approvals WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 200', id),
      all<Learning>('SELECT * FROM learnings WHERE test_id = ? ORDER BY created_at DESC', id),
      all<EffectRow>('SELECT * FROM effects WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 200', id),
      domainsOf(id),
      testFlags(test),
    ]);
  const [memo, origin, repos, panel, candidates, children, from, waiting] = await Promise.all([
    getMemo(id, hypRows.find((h) => h.status === 'active')?.id),
    originOf(test),
    reposOf(id),
    panelOf(test),
    test.kind === 'discovery'
      ? candidateViews(await all<IdeaCandidate>('SELECT * FROM idea_candidates WHERE source_test_id = ? ORDER BY score DESC NULLS LAST, created_at DESC LIMIT 200', id))
      : [],
    all<Pick<Test, 'id' | 'slug' | 'idea' | 'stage' | 'status' | 'desk_score' | 'signal_score'>>(
      'SELECT id, slug, idea, stage, status, desk_score, signal_score FROM tests WHERE parent_test_id = ? ORDER BY created_at DESC LIMIT 200',
      id,
    ),
    sendsFrom(test),
    whyWaiting(test, f.job, f.flags.pendingApprovals, f.flags.uncertainEffects),
  ]);

  const prospectById = new Map(prospects.map((p) => [p.id, p]));
  const metricsByVariant = new Map(metrics.byVariant.map((m) => [m.variantId, m]));
  const variantById = new Map(variantRows.map((v) => [v.id, v]));
  const page = pageRows[0] ? { ...pageRows[0], url: pageUrl(pageRows[0].slug) } : null;
  const job = f.job;

  return {
    test: { ...test, ...f.flags },
    /** The decision memo for the active hypothesis, or null when none was written (src/market/memo.ts). */
    memo,
    portfolio: {
      deskScore: test.desk_score,
      deskScoreReason: test.desk_score_reason,
      /** The stored score, written when the signal stage last ran. */
      signalScore: test.signal_score,
      /** The same sum on the numbers as they are now, with the sentence that explains it. */
      signal: explainSignal(metrics),
      takeoffAt: test.takeoff_at,
      promotedAt: test.promoted_at,
      takeoffRule: { minSent: config.takeoffMinSent, bar: config.takeoffBar },
      inMarket: test.status === 'active' && (MARKET_STAGES as readonly string[]).includes(test.stage),
    },
    job: job ? { status: job.status, runAt: job.run_at, attempts: job.attempts, maxAttempts: job.max_attempts, lastError: job.last_error } : null,
    waiting,
    hypotheses: hypRows.map(({ icp_json, angles_json, ...rest }) => ({
      ...rest,
      icp: safeParse(icp_json, { summary: '', titles: [], seniorities: [], industries: [], companySizes: [], locations: [], keywords: [] }),
      angles: safeParse(angles_json, [] as { name: string; pitch: string }[]),
    })),
    notes,
    page,
    prospects,
    variants: variantRows.map((v) => ({ ...v, metrics: metricsByVariant.get(v.id) ?? null })),
    metrics,
    messages: messageRows.map((m) => {
      const p = m.prospect_id ? prospectById.get(m.prospect_id) : undefined;
      const prospect = p ? { id: p.id, name: p.name, title: p.title, company: p.company, email: p.email } : null;
      return { ...m, prospect, variantLabel: m.variant_id ? (variantById.get(m.variant_id)?.label ?? null) : null };
    }),
    events: {
      pageViews: metrics.pageViews,
      linkClicks: metrics.linkClicks,
      signups: metrics.signups,
      recent: eventRows.map(({ id, kind, variant_id, prospect_id, data_json, created_at }) =>
        ({ id, kind, variant_id, prospect_id, data: safeParse<Record<string, unknown> | null>(data_json, null), created_at })),
    },
    runs: runRows.map((r) => ({ ...r, log: r.log.length > MAX_LOG_CHARS ? `[earlier lines left out]\n${r.log.slice(-MAX_LOG_CHARS)}` : r.log })),
    approvals: approvalRows.map(({ payload_json, ...rest }) => {
      const batch = rest.kind === 'send_batch' ? safeParse<Partial<SendBatchPayload>>(payload_json, {}) : null;
      return { ...rest, messageCount: batch ? (batch.messageIds?.length ?? 0) : null, sender: batch ? batchSenderOf(batch) : null };
    }),
    learnings,
    effects: effectsOfTest(test, effects),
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
  return {
    email: s.email,
    domain: typeof s.domain === 'string' ? s.domain : (s.email.split('@')[1] ?? ''),
    identityId: typeof s.identityId === 'string' ? s.identityId : null,
    shared: s.shared === true,
  };
}

/** Everything a person needs to judge one approval. A fixed number of queries, however large the batch. */
export async function approvalDetail(a: Approval) {
  const { payload_json, ...rest } = a;
  const testRow = a.test_id ? await one<Test>('SELECT * FROM tests WHERE id = ?', a.test_id) : undefined;
  const test = testRow ? { id: testRow.id, slug: testRow.slug, idea: testRow.idea, status: testRow.status } : null;

  if (a.kind === 'spend') {
    return { ...rest, test, batch: null, playbookChange: null, spend: JSON.parse(payload_json) as SpendPayload };
  }
  if (a.kind === 'send_batch') {
    const payload = safeParse<Partial<SendBatchPayload>>(payload_json, {});
    const messageIds = strings(payload.messageIds);
    const variantIds = strings(payload.variantIds);
    const messageRows = await allIn<Message>('SELECT * FROM messages WHERE id IN', messageIds);
    const [prospectRows, variantRows, pageRow] = await Promise.all([
      allIn<Prospect>('SELECT * FROM prospects WHERE id IN', uniq(messageRows.map((m) => m.prospect_id))),
      allIn<Variant>('SELECT * FROM variants WHERE id IN', uniq([...variantIds, ...messageRows.map((m) => m.variant_id)])),
      typeof payload.pageId === 'string' ? one<Page>('SELECT * FROM pages WHERE id = ?', payload.pageId) : undefined,
    ]);
    const sources = testRow?.kind==='population'
      ? await all<import('./company/runs/explorations').Source>('SELECT * FROM run_sources WHERE test_id=?',testRow.id) : [];
    const messageById = new Map(messageRows.map((m) => [m.id, m]));
    const prospectById = new Map(prospectRows.map((p) => [p.id, p]));
    const variantById = new Map(variantRows.map((v) => [v.id, v]));
    const messages = messageIds.flatMap((id) => {
      const m = messageById.get(id);
      if (!m) return [];
      const p = m.prospect_id ? prospectById.get(m.prospect_id) : undefined;
      const v = m.variant_id ? variantById.get(m.variant_id) : undefined;
      const recipient = p ? { name: p.name, title: p.title, company: p.company, email: p.email, country: p.country, linkedin_url: p.linkedin_url } : null;
      const variant = v ? { id: v.id, label: v.label, angle: v.angle } : null;
      const source=sources.find(s=>s.domain===p?.domain?.toLowerCase().replace(/^www\./,''));
      return [{ ...(source?{source}:{}),id: m.id, subject: m.subject, body: m.body, status: m.status, channel: m.channel, trackedUrl: trackedUrl(m.id), recipient, variant }];
    });
    return {
      ...rest,
      test,
      batch: {
        messages,
        variants: variantIds.flatMap((id) => {
          const v = variantById.get(id);
          return v ? [{ id: v.id, label: v.label, angle: v.angle, subject: v.subject, body: v.body }] : [];
        }),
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
  // Once decided, "before" is what was in force then (recorded with the decision); while pending, what is in force now.
  let before = '';
  if (a.status !== 'pending' && typeof p.previousContent === 'string') before = p.previousContent;
  else if (/^[a-z0-9-]+$/.test(name)) before = await currentPlaybook(name).catch(() => '');
  return { ...rest, test, batch: null, playbookChange: { playbook: name, reason: p.reason ?? '', before, after: p.newContent ?? '' } };
}

/** A person ends a test. Anything still waiting for a decision is rejected, so held emails are cancelled, not left waiting. */
export async function concludeByPerson(test: Test, verdict: Verdict, reason: string): Promise<Test> {
  for (const a of await pendingApprovals(test.id)) await decide(a.id, 'rejected', 'The test was concluded before this was decided.');
  await concludeTest(test.id, verdict, reason);
  return testById(test.id);
}

/** Pending approvals of one workspace, oldest first. */
export const pendingIn = (workspaceId: string, limit = 100) =>
  all<Approval>("SELECT * FROM approvals WHERE workspace_id = ? AND status = 'pending' ORDER BY created_at, id LIMIT ?", workspaceId, limit);

const LOCAL: Principal = { workspaceId: DEFAULT_WORKSPACE, via: 'loopback', operator: true };

export async function statusReport(who: Principal = LOCAL) {
  // Each test sends from its own mailbox; the shared one is a setting only when it is allowed.
  const needed: [boolean, string][] = [
    [!config.instantlyApiKey, 'INSTANTLY_API_KEY'],
    [config.sharedSender === 'allow' && !config.instantlySendingAccount, 'INSTANTLY_SENDING_ACCOUNT'],
    [!config.postalAddress, 'OUTBOUND_POSTAL_ADDRESS'],
    [!config.senderName, 'SENDER_NAME'],
  ];
  const ws = who.workspaceId;
  const [sent, pending, stopped, newIdeas, readyMailboxes] = await Promise.all([
    sentToday(),
    pendingCount(ws),
    sendingStopped(),
    count("SELECT COUNT(*)::int AS n FROM idea_candidates WHERE workspace_id = ? AND status = 'new'", ws),
    count("SELECT COUNT(*)::int AS n FROM sending_identities WHERE workspace_id = ? AND status = 'ready'", ws),
  ]);
  const limitKeys = ['dailySendCap', 'batchSize', 'testBudgetUsd', 'maxCycles', 'signalWindowHours', 'maxInMarket', 'takeoffMinSent', 'takeoffBar'] as const;
  return {
    sendMode: config.sendMode,
    /** True when approving a batch sends real email. */
    live: config.sendMode === 'instantly',
    /** The reason all sending is stopped, or null when it is not. */
    sendingStopped: stopped,
    limits: { ...pickOf(config, [...limitKeys]), maxBulkIdeas: MAX_BULK_IDEAS },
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
      missing: needed.filter(([missing]) => missing).map(([, name]) => name),
    },
    auth: who.via === 'loopback' ? ('loopback' as const) : who.via === 'viewer' ? ('viewer' as const) : ('token' as const),
    workspace: ws,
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
  return (await all<BreakerRow>('SELECT * FROM provider_state ORDER BY provider')).map((b) => {
    const open = !!b.open_until && b.open_until > t;
    return { provider: b.provider, open, openUntil: open ? b.open_until : null, recentFailures: b.failures, updatedAt: b.updated_at };
  });
}

export const deadJobs = (limit = 100) =>
  all<Job & { test_slug: string | null; test_idea: string | null }>(
    `SELECT j.*, t.slug AS test_slug, t.idea AS test_idea FROM jobs j LEFT JOIN tests t ON t.id = j.test_id
      WHERE j.status = 'dead' ORDER BY j.finished_at DESC NULLS LAST, j.id LIMIT ?`,
    limit,
  );

type Sum = { usd: number | null };
/** A number from a SUM or COUNT that may be null or come back as text. */
const toNum = (v: number | null | undefined) => Number(v ?? 0);
const usd = (r: Sum | undefined) => toNum(r?.usd);

export async function systemReport(who: Principal = LOCAL) {
  const ws = who.workspaceId;
  const day = today();
  const [stopped, sent, spend, spendToday, llm, effectRows, uncertain, queue, dead, brk] = await Promise.all([
    sendingStopped(),
    sentToday(),
    one<{ spent: number | null; budget: number | null }>('SELECT SUM(spent_usd) AS spent, SUM(budget_usd) AS budget FROM tests WHERE workspace_id = ?', ws),
    one<Sum>('SELECT SUM(r.cost_usd) AS usd FROM runs r JOIN tests t ON t.id = r.test_id WHERE t.workspace_id = ? AND r.started_at >= ?', ws, day),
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
    spend: { todayUsd: usd(spendToday), totalUsd: toNum(spend?.spent), budgetUsd: toNum(spend?.budget) },
    llm: {
      calls: toNum(llm?.calls), failed: toNum(llm?.failed), costUsd: toNum(llm?.usd),
      callsToday: toNum(llm?.calls_today), costTodayUsd: toNum(llm?.usd_today),
    },
    effects,
    uncertain: uncertain.map(effectView),
    /** Shared by every workspace; null unless you operate this Company in a Box. */
    queue,
    deadJobs:
      dead?.map((j) => ({
        ...{ id: j.id, kind: j.kind, attempts: j.attempts, maxAttempts: j.max_attempts, lastError: j.last_error, finishedAt: j.finished_at },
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
  const [queue, tests, takeoffs, inMarket, brk, effects, sent, spend, spendToday, llm, approvals, stopped, jobRows] = await Promise.all([
    queueStats(),
    all<{ status: string; stage: string; n: number }>('SELECT status, stage, COUNT(*)::int AS n FROM tests GROUP BY status, stage ORDER BY status, stage'),
    count('SELECT COUNT(*)::int AS n FROM tests WHERE takeoff_at IS NOT NULL'),
    count(`SELECT COUNT(*)::int AS n FROM tests WHERE status = 'active' AND ${IN_MARKET}`, ...MARKET_STAGES),
    all<BreakerRow>('SELECT * FROM provider_state WHERE open_until > ? ORDER BY provider', now()),
    all<{ status: string; n: number; usd: number | null }>('SELECT status, COUNT(*)::int AS n, SUM(cost_usd) AS usd FROM effects GROUP BY status'),
    sentToday(),
    one<Sum>('SELECT SUM(spent_usd) AS usd FROM tests'),
    one<Sum>('SELECT SUM(cost_usd) AS usd FROM runs WHERE started_at >= ?', day),
    all<{ ok: number; n: number; usd: number | null }>('SELECT ok, COUNT(*)::int AS n, SUM(cost_usd) AS usd FROM llm_calls GROUP BY ok'),
    count("SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending'"),
    sendingStopped(),
    all<{ status: string; n: number }>('SELECT status, COUNT(*)::int AS n FROM jobs GROUP BY status'),
  ]);

  const out: string[] = [];
  type Sample = [labels: Record<string, string> | null, value: number];
  const metric = (name: string, help: string, samples: Sample[] | number, type: 'gauge' | 'counter' = 'gauge') => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of typeof samples === 'number' ? [[null, samples] as Sample] : samples) {
      const l = labels ? `{${Object.entries(labels).map(([k, v]) => `${k}="${label(v)}"`).join(',')}}` : '';
      out.push(`${name}${l} ${Number.isFinite(value) ? value : 0}`);
    }
  };
  const sumUsd = (rows: { usd: number | null }[]) => rows.reduce((s, r) => s + Number(r.usd ?? 0), 0);

  const jobsBy = Object.fromEntries(jobRows.map((r) => [r.status, Number(r.n)]));
  metric('pivot_jobs', 'Jobs in the queue table, by status.', ['queued', 'running', 'done', 'dead', 'cancelled'].map((s) => [{ status: s }, jobsBy[s] ?? 0]));
  metric('pivot_queue_depth', 'Jobs waiting to run (due or scheduled).', queue.queued);
  metric('pivot_queue_due', 'Jobs that are due now and not yet claimed.', queue.due);
  metric('pivot_queue_running', 'Jobs a worker holds right now.', queue.running);
  metric('pivot_queue_dead', 'Jobs that used every attempt. Each one stopped a test.', queue.dead);
  metric('pivot_queue_oldest_due_seconds', 'Age of the oldest due job. Grows when no worker is running or there are too few.', Math.round(queue.oldestDueSeconds));

  metric('pivot_tests', 'Tests by status and stage.', tests.map((r) => [{ status: r.status, stage: r.stage }, Number(r.n)]));
  metric('pivot_tests_in_market', 'Active tests holding a place in the market.', inMarket);
  metric('pivot_tests_in_market_limit', 'PIVOT_MAX_IN_MARKET.', config.maxInMarket);
  metric('pivot_tests_taken_off', 'Tests whose real signal crossed the takeoff bar.', takeoffs);
  metric('pivot_approvals_pending', 'Decisions waiting for a person.', approvals);

  metric('pivot_circuit_breakers_open', 'Providers whose calls are paused right now.', brk.length);
  metric('pivot_circuit_breaker_open', 'One per provider whose breaker is open.', brk.map((b) => [{ provider: b.provider }, 1]));

  const eff = Object.fromEntries(effects.map((e) => [e.status, Number(e.n)]));
  metric('pivot_effects', 'Outside actions in the ledger, by status.', ['pending', 'done', 'failed', 'uncertain'].map((s) => [{ status: s }, eff[s] ?? 0]));
  metric('pivot_effects_uncertain', 'Outside actions whose outcome is unknown. Each one stopped a test until a person resolves it.', eff.uncertain ?? 0);
  metric('pivot_effects_cost_usd_total', 'Money recorded against outside actions.', sumUsd(effects), 'counter');

  metric('pivot_sending_stopped', '1 while the stop switch is set: no send stage runs anywhere.', stopped === null ? 0 : 1);
  metric('pivot_sending_live', '1 when approving a batch sends real email (PIVOT_SEND_MODE=instantly).', config.sendMode === 'instantly' ? 1 : 0);
  metric('pivot_sends_today', 'Emails actually sent today (UTC).', sent);
  metric('pivot_sends_daily_cap', 'PIVOT_DAILY_SEND_CAP.', config.dailySendCap);

  metric('pivot_spend_usd_today', 'Money spent by stage runs started today (UTC).', usd(spendToday));
  metric('pivot_spend_usd_total', 'Money spent by all tests.', usd(spend), 'counter');
  const llmCalls: Sample[] = [0, 1].map((ok) => [{ ok: ok ? 'true' : 'false' }, Number(llm.find((r) => Number(r.ok) === ok)?.n ?? 0)]);
  metric('pivot_llm_calls_total', 'Model calls, by whether they succeeded.', llmCalls, 'counter');
  metric('pivot_llm_cost_usd_total', 'Money spent on model calls.', sumUsd(llm), 'counter');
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
    return { ready: false, reason: `database: ${errMsg(e)}`.slice(0, 300) };
  }
}

// ---------- stopping everything ----------

export interface CampaignPause {
  paused: number;
  failed: string[];
}

/** Replaceable in tests. */
export const deps = {
  /** Pauses, at the sending provider, every campaign Company in a Box switched on (src/market/campaigns.ts). */
  pauseActiveCampaigns: (): Promise<CampaignPause> => pauseActiveCampaigns(),
  /** The structured desk check for one test (src/market/deskreport.ts). Read defensively: see deskReportView. */
  deskReport: (testId: string): Promise<unknown> => deskReport(testId),
  /** The index of open-source projects (src/repos/store.ts). */
  listRepos: (q: RepoQuery): Promise<unknown> => listRepos(q as Parameters<typeof listRepos>[0]),
  getRepo: (idOrFullName: string): Promise<Repo | null | undefined> => getRepo(idOrFullName),
  addRepo: (fullNameOrUrl: string): Promise<Repo> => addRepo(fullNameOrUrl),
  dismissRepo: (id: string): Promise<unknown> => dismissRepo(id),
  /** Who outreach is written as (src/sending/sender.ts). */
  getSenderProfile: (workspaceId: string): Promise<SenderProfile | null> => getSenderProfile(workspaceId),
  setSenderProfile: (profile: SenderProfile, workspaceId: string): Promise<void> => setSenderProfile(profile, workspaceId),
  /** Read every mailbox from the sending provider (src/sending/senders.ts). A read: nothing there changes. */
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
  const r = await releaseSender(test.id, textOr(reason, 'released by a person', 300));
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
  const r = (await retireIdentity(i.email, textOr(reason, 'retired by a person', 300)))!;
  return { email: r.identity.email, status: r.identity.status, releasedFrom: r.released?.test_id ?? null };
}

/** Lift Company in a Box's own pause on a mailbox (after the governor), once a person has looked. */
export async function resumeMailbox(workspaceId: string, rawEmail: unknown) {
  const i = await needIdentity(workspaceId, rawEmail);
  if (i.status === 'retired') throw new ApiError(409, `${i.email} is retired and stays retired.`);
  const r = (await resumeIdentity(i.email))!;
  return { email: r.email, status: r.status };
}

/**
 * Stop all sending: set the switch every worker reads, then pause what is already running at the
 * sending provider. The switch stays set whatever happens to the second step; a campaign that could
 * not be paused is named so a person can pause it by hand.
 */
export async function stopEverything(reason: string): Promise<{ stopped: true; reason: string; campaigns: CampaignPause }> {
  await stopSending(reason);
  let campaigns: CampaignPause;
  try {
    campaigns = await deps.pauseActiveCampaigns();
  } catch (e) {
    campaigns = { paused: 0, failed: [`Campaigns at the sending provider could not be paused (${errMsg(e)}). Pause them there by hand.`] };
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

const suppressed = (workspaceId: string, email: string) => count('SELECT COUNT(*)::int AS n FROM suppression WHERE workspace_id = ? AND email = ?', workspaceId, email);

/** Never contact this address again from this workspace. Returns false when it was already on the list. */
export async function suppressAddress(workspaceId: string, rawEmail: unknown, reason: unknown = 'manual'): Promise<{ added: boolean }> {
  const email = cleanAddress(rawEmail);
  const why = (reason ?? 'manual') as SuppressReason;
  if (!SUPPRESS_REASONS.includes(why)) throw new ApiError(400, `reason must be one of: ${SUPPRESS_REASONS.join(', ')}.`);
  const before = await suppressed(workspaceId, email);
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
 * Forget a person: one transaction that puts the address on the never-contact list and removes what
 * Company in a Box holds about them in this workspace. The address stays on that list: that is how "never again" is kept.
 */
export async function forgetPerson(workspaceId: string, rawEmail: unknown): Promise<Forgotten> {
  const email = cleanAddress(rawEmail);
  return tx(async () => {
    const already = await suppressed(workspaceId, email);
    await suppress(email, 'manual', workspaceId);

    const people = await all<{ id: string }>(
      'SELECT p.id FROM prospects p JOIN tests t ON t.id = p.test_id WHERE t.workspace_id = ? AND lower(p.email) = ?',
      workspaceId,
      email,
    );
    const ids = people.map((p) => p.id);
    const inList = marks(ids.length);
    const blank = (direction: 'in' | 'out') =>
      run(
        `UPDATE messages SET body = '[removed]', subject = CASE WHEN subject IS NULL THEN NULL ELSE '[removed]' END
          WHERE direction = '${direction}' AND prospect_id IN (${inList})`,
        ...ids,
      );
    const repliesRemoved = ids.length ? await blank('in') : 0;
    const sentRemoved = ids.length ? await blank('out') : 0;
    if (ids.length) {
      await run(`UPDATE prospects SET name = NULL, first_name = NULL, email = NULL, linkedin_url = NULL, title = NULL, raw_json = NULL WHERE id IN (${inList})`, ...ids);
    }

    // Sign-ups keep the address inside a JSON text column. Narrow by text, then check each one properly.
    const candidates = await all<{ id: string; data_json: string | null }>(
      `SELECT e.id, e.data_json FROM events e JOIN tests t ON t.id = e.test_id
        WHERE t.workspace_id = ? AND e.kind = 'signup' AND lower(e.data_json) LIKE ?`,
      workspaceId,
      `%${email.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`,
    );
    const signupIds = candidates
      .filter((e) => String(safeParse<{ email?: unknown }>(e.data_json, {}).email ?? '').trim().toLowerCase() === email)
      .map((e) => e.id);
    if (signupIds.length) await run(`DELETE FROM events WHERE id IN (${marks(signupIds.length)})`, ...signupIds);

    return { prospects: people.length, repliesRemoved, sentRemoved, signupsRemoved: signupIds.length, suppressed: already === 0 };
  });
}

// ---------- playbooks ----------

function needPlaybook(name: string): void {
  if (!/^[a-z0-9-]+$/.test(name) || !listPlaybooks().includes(name)) throw new ApiError(404, `No playbook ${name}`);
}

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
  needPlaybook(name);
  const history = await playbookHistory(name);
  return {
    name,
    versions: history.map((v, i) => ({ id: v.id, createdAt: v.created_at || null, note: v.note, approvalId: v.approval_id, hash: v.hash.slice(0, 12),
      inForce: i === 0, content: v.content })),
  };
}

export async function rollBack(name: string, to?: string) {
  needPlaybook(name);
  const made = await mapErrors(() => rollbackPlaybook(name, to || undefined), [[/No version|no earlier version/, 409]]);
  log.warn('playbook rolled back by a person', { playbook: name, version: made.id, note: made.note });
  return made;
}

// ---------- the paths: where a test came from ----------

const repoRow = (id: string) => one<Repo>('SELECT * FROM repos WHERE id = ?', id);

/** What each licence class lets Company in a Box do. Said the same way in the dashboard, the CLI and docs/PATHS.md. */
export const LICENSE_MEANING: Record<LicenseClass, string> = {
  permissive: 'Permissive licence: it may be sold as a product or a service. Keep the licence and copyright notices.',
  restricted: 'Copyleft or source-available licence: selling it may be limited or carry obligations. A person reads the licence before a test starts.',
  none: 'No licence: nobody has the right to use, change or sell this code. Company in a Box will not start a test on it.',
};

export function repoView(r: Repo) {
  const { topics_json, ...rest } = r;
  return {
    ...rest,
    topics: strings(safeParse<unknown>(topics_json, [])).slice(0, 30),
    licenseMeaning: LICENSE_MEANING[r.license_class] ?? LICENSE_MEANING.none,
    /** True only when the licence class allows a test to start without a person reading the licence. */
    canStart: r.license_class !== 'none',
  };
}
export type RepoView = ReturnType<typeof repoView>;

async function originOf(test: Test) {
  const [parent, candidate, repo] = await Promise.all([
    test.parent_test_id
      ? one<Pick<Test, 'id' | 'slug' | 'idea' | 'kind'>>('SELECT id, slug, idea, kind FROM tests WHERE id = ? AND workspace_id = ?', test.parent_test_id, test.workspace_id)
      : undefined,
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
  return rows.map(({ relation, relation_reason, ...r }) => ({
    relation: relation === 'subject' ? ('subject' as const) : ('foundation' as const),
    reason: relation_reason,
    repo: repoView(r as Repo),
  }));
}

// ---------- the synthetic panel ----------

const SYNTHETIC_NOTE =
  'Synthetic: these are made-up members of the customer profile, played by a model. It is a fast first read, never market evidence, and it is never part of the signal score.';
const PAIN = ['yes', 'somewhat', 'no'] as const;
const REPLY = ['yes', 'maybe', 'no'] as const;

const tallyOf = <K extends string>(keys: readonly K[], values: string[]): Record<K, number> => {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) if (v in out) out[v as K]++;
  return out;
};

/** The panel's answers for the active hypothesis, or the latest one the panel was asked about. Null before any. */
export async function panelOf(test: Test) {
  const rows = await all<PanelResponse & { hyp_status: string | null; hyp_version: number | null }>(
    `SELECT p.*, h.status AS hyp_status, h.version AS hyp_version FROM panel_responses p LEFT JOIN hypotheses h ON h.id = p.hypothesis_id
      WHERE p.test_id = ? ORDER BY p.created_at DESC, p.seat LIMIT 500`,
    test.id,
  );
  if (!rows.length && test.panel_score == null && !test.panel_summary) return null;
  const hypId = rows.length ? (rows.find((r) => r.hyp_status === 'active') ?? rows[0]).hypothesis_id : null;
  const mine = rows.filter((r) => r.hypothesis_id === hypId).sort((a, b) => a.seat - b.seat);
  const angles = new Map<string, number>();
  for (const r of mine) if (r.best_angle?.trim()) angles.set(r.best_angle.trim(), (angles.get(r.best_angle.trim()) ?? 0) + 1);
  return {
    synthetic: true as const,
    note: SYNTHETIC_NOTE,
    score: test.panel_score,
    summary: test.panel_summary,
    hypothesisId: hypId,
    hypothesisVersion: mine[0]?.hyp_version ?? null,
    size: mine.length,
    hasPain: tallyOf(PAIN, mine.map((r) => r.has_pain)),
    wouldReply: tallyOf(REPLY, mine.map((r) => r.would_reply)),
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
export const DESK_VERDICT_NAME: Record<DeskVerdict, string> = { promising: 'Promising', unclear: 'Unclear', shoot_down: 'Shoot it down' };

type Loose = Record<string, unknown>;
const isObj = (v: unknown): v is Loose => !!v && typeof v === 'object' && !Array.isArray(v);
const objOf = (v: unknown): Loose => (isObj(v) ? v : {});
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const objsOf = (v: unknown): Loose[] => listOf(v).filter(isObj);
/** A non-empty string, cut to a sane length; anything else is null. */
function text(v: unknown, max = 2000): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}
const pick = (o: Loose, ...keys: string[]): unknown => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const whole = (v: unknown, fallback: number) => Math.round(num(v) ?? fallback);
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
const tallyFrom = <K extends string>(keys: readonly K[], v: unknown): Record<K, number> | null =>
  isObj(v) ? (Object.fromEntries(keys.map((k) => [k, Math.max(0, whole(v[k], 0))])) as Record<K, number>) : null;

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
  /** False when src/market/deskreport.ts is missing or could not produce a report; the rest is then what the rows alone say. */
  available: boolean;
  unavailableReason: string | null;
  /** True once the desk check has finished (the test is past its desk stages). */
  finished: boolean;
  /** A desk verdict, not the test's verdict, which only real replies and sign-ups can set. Null when no report could be read. */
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
 * Turn what src/market/deskreport.ts returned into the shape the dashboard and the CLI show, reading it
 * defensively and filling what it left out from the test's own rows. Nothing is invented: with no
 * report there is no verdict and there are no reasons.
 */
export function deskReportView(
  raw: unknown,
  ctx: { test: Test; panel: PanelView | null; hypothesis: HypothesisRow | undefined; notes: ResearchNote[] },
  unavailableReason: string | null = null,
): DeskReportView {
  const r = objOf(raw);
  const { test, panel, hypothesis, notes } = ctx;
  const strs = (v: unknown) => listOf(v).map((x) => text(x, 200)).filter((x): x is string => !!x).slice(0, 20);
  const claims = (v: unknown[]) => v.map(sourcedClaim).filter((c): c is SourcedClaim => !!c);

  const v = text(r.verdict)?.toLowerCase().replace(/[\s-]+/g, '_') as DeskVerdict | undefined;
  const verdict = v && (Object.keys(DESK_VERDICT_NAME) as DeskVerdict[]).includes(v) ? v : null;

  const d = objOf(r.desk);
  const desk: DeskReportView['desk'] = {
    score: num(d.score) ?? test.desk_score,
    summary: text(d.summary) ?? (isObj(r.desk) ? null : test.desk_score_reason),
    factors: objsOf(d.factors)
      .map((f) => ({ factor: text(f.factor, 80) ?? '', rating: num(f.rating) ?? 0, max: num(f.max) ?? 0, reason: text(f.reason) ?? '' }))
      .filter((f) => f.factor)
      .slice(0, 12),
    forActiveHypothesis: d.forActiveHypothesis !== false,
  };

  const b = objOf(r.buyer);
  const icp = { ...safeParse<Loose>(hypothesis?.icp_json ?? null, {}), ...objOf(b.icp) };
  const h = objOf(r.hypothesis);
  const buyerSummary = text(r.buyer) ?? text(b.summary) ?? text(icp.summary);
  const buyer: DeskReportView['buyer'] =
    buyerSummary || hypothesis
      ? {
          summary: buyerSummary,
          titles: strs(icp.titles),
          industries: strs(icp.industries),
          companySizes: strs(icp.companySizes),
          pain: text(h.pain) ?? hypothesis?.pain ?? null,
          offer: text(h.offer) ?? hypothesis?.offer ?? null,
          notes: claims(isObj(r.buyer) ? listOf(b.notes) : notes.filter((n) => n.kind === 'buyer')).slice(0, 30),
        }
      : null;

  const given: unknown[] = Array.isArray(r.competitors) ? r.competitors : notes.filter((n) => n.kind === 'competitor');
  const competitors = given
    .flatMap((c) => {
      const s = sourcedClaim(c);
      return s ? [{ ...s, charges: isObj(c) ? text(c.charges, 200) : null }] : [];
    })
    .slice(0, 40);

  const p = objOf(r.panel);
  const t = objOf(p.tallies);
  const hasPain = tallyFrom(PAIN, t.hasPain) ?? panel?.hasPain ?? null;
  const wouldReply = tallyFrom(REPLY, t.wouldReply) ?? panel?.wouldReply ?? null;
  const size = whole(t.seats, panel?.size ?? 0);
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
            ? objsOf(t.angles).map((a) => ({ angle: text(a.angle, 200) ?? '', count: whole(a.count, 0) })).filter((a) => a.angle)
            : (panel?.angles ?? []).map((a) => ({ angle: a.name, count: a.count })),
          objections: fromReport
            ? objsOf(p.topObjections)
                .map((o) => ({ label: text(o.label, 200), count: whole(o.count, 1), example: text(o.example, 600) }))
                .filter((o) => o.label || o.example)
            : (panel?.objections ?? []).map((o) => ({ label: null, count: 1, example: o })),
          quotes: fromReport
            ? objsOf(p.quotes)
                .map((q) => ({ text: text(q.quote) ?? '', name: text(q.name, 80), title: text(q.title, 160), company: text(q.company, 200),
                  hasPain: text(q.has_pain, 20), wouldReply: text(q.would_reply, 20) }))
                .filter((q) => q.text)
                .slice(0, 12)
            : (panel?.responses ?? []).slice(0, 4).map((x) => ({ text: x.quote, name: x.persona.name, title: x.persona.title, company: x.persona.company,
                hasPain: x.hasPain, wouldReply: x.wouldReply })),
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
    why = e instanceof ApiError ? e.message : `The desk report could not be built: ${errMsg(e)}`.slice(0, 500);
    if (!(e instanceof ApiError)) log.warn('desk report failed', { test: test.id, error: errMsg(e) });
  }
  return deskReportView(raw, { test, panel, hypothesis, notes }, why);
}

// ---------- idea candidates ----------

const CANDIDATE_STATUSES: IdeaCandidate['status'][] = ['new', 'started', 'dismissed'];
const CANDIDATE_SOURCES: IdeaCandidate['source'][] = ['discovery', 'repo'];

/** Candidates with what they rest on and what they link to. Three queries, however many candidates. */
export async function candidateViews(rows: IdeaCandidate[]) {
  const [repos, tests] = await Promise.all([
    allIn<Repo>('SELECT * FROM repos WHERE id IN', uniq(rows.map((r) => r.repo_id))),
    allIn<Pick<Test, 'id' | 'slug' | 'idea' | 'stage' | 'status'>>(
      'SELECT id, slug, idea, stage, status FROM tests WHERE id IN',
      uniq(rows.flatMap((r) => [r.source_test_id, r.test_id])),
    ),
  ]);
  const repoById = new Map(repos.map((r) => [r.id, r]));
  const testById = new Map(tests.map((t) => [t.id, t]));
  type Evidence = { kind: CandidateEvidence['kind'] | 'other'; text: string; url: string | null };
  return rows.map(({ evidence_json, dedupe_key: _key, ...rest }) => {
    const repo = rest.repo_id ? repoById.get(rest.repo_id) : undefined;
    return {
      ...rest,
      evidence: objsOf(safeParse<unknown>(evidence_json, []))
        .map((e): Evidence => ({ kind: e.kind === 'repo' || e.kind === 'reply' ? e.kind : 'other', text: text(e.text) ?? '', url: httpUrl(e.url) }))
        .filter((e) => e.text),
      repo: repo ? repoView(repo) : null,
      sourceTest: (rest.source_test_id && testById.get(rest.source_test_id)) || null,
      test: (rest.test_id && testById.get(rest.test_id)) || null,
    };
  });
}

export async function needCandidate(workspaceId: string, id: string | undefined): Promise<IdeaCandidate> {
  const c = id ? await getCandidate(id, workspaceId) : undefined;
  if (!c) throw new ApiError(404, `No idea candidate ${id ?? ''}`.trim());
  return c;
}

/** v when it is one of the allowed values (or empty), else a 400 that names them. */
function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], name: string, prefix = ''): T | undefined {
  if (v && !allowed.includes(v as T)) throw new ApiError(400, `${name} must be ${prefix}one of: ${allowed.join(', ')}.`);
  return (v || undefined) as T | undefined;
}

export async function ideaList(workspaceId: string, opts: { status?: string; source?: string; limit?: number; offset?: number } = {}) {
  const status = oneOf(opts.status === 'all' ? undefined : opts.status, CANDIDATE_STATUSES, 'status', 'all or ');
  const source = oneOf(opts.source, CANDIDATE_SOURCES, 'source');
  const [rows, counts] = await Promise.all([
    listCandidates({ workspaceId, status, source, limit: opts.limit, offset: opts.offset }),
    all<{ status: string; source: string; n: number }>('SELECT status, source, COUNT(*)::int AS n FROM idea_candidates WHERE workspace_id = ? GROUP BY status, source', workspaceId),
  ]);
  const totals = { new: 0, started: 0, dismissed: 0, bySource: { discovery: 0, repo: 0 } };
  for (const r of counts) {
    if (r.status in totals) (totals as unknown as Record<string, number>)[r.status] += Number(r.n);
    if (r.status === 'new' && r.source in totals.bySource) totals.bySource[r.source as 'discovery' | 'repo'] += Number(r.n);
  }
  return { ideas: await candidateViews(rows), totals };
}

type StartOpts = { deskOnly?: boolean; budgetUsd?: number; licenseReviewed?: boolean };

/** Start a test from a candidate. A candidate starts one test; asking again returns it. */
export async function startIdea(workspaceId: string, id: string | undefined, opts: StartOpts = {}): Promise<{ test: Test; already: boolean }> {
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
  if (c.status !== 'new') {
    throw new ApiError(409, c.status === 'started' ? 'A test was already started from this idea. Conclude the test instead.' : 'This idea was already dismissed.');
  }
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

const REPO_REF_HELP = 'Give the project as owner/name or as its GitHub URL.';

/** "owner/name" in lower case, from a name or a GitHub URL. Anything else is refused before it goes anywhere. */
export function parseRepoRef(raw: unknown): string {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input || input.length > 300) throw new ApiError(400, REPO_REF_HELP);
  const isUrl = /^(https?:\/\/|git@|www\.|github\.com)/i.test(input);
  let path = input;
  if (isUrl) {
    const m = input.replace(/^git@github\.com:/i, 'https://github.com/').match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^?#]+)/i);
    if (!m) throw new ApiError(400, 'Only GitHub projects are indexed for now. Give owner/name or a github.com URL.');
    path = m[1];
  }
  const [owner, name, ...rest] = path.replace(/\.git$/i, '').split('/').filter(Boolean);
  const clean = (name ?? '').replace(/\.git$/i, '');
  if (!owner || !clean || (rest.length > 0 && !isUrl)) throw new ApiError(400, REPO_REF_HELP);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner) || !/^[a-z0-9._-]{1,100}$/i.test(clean) || clean === '.' || clean === '..') {
    throw new ApiError(400, `"${input.slice(0, 80)}" is not a GitHub project name.`);
  }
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
  if (repo.license_class === 'none') {
    throw new ApiError(409, `${repo.full_name} has no licence, so nobody has the right to use or sell it. Company in a Box will not start a test on it.`);
  }
  if (repo.license_class === 'restricted' && !reviewed) {
    const licence = repo.license_spdx ?? 'a restricted licence';
    throw new ApiError(409, `${repo.full_name} is under ${licence}: copyleft or source-available. Read the licence, then start the test again saying you have reviewed it.`);
  }
}

/** A whole number from a query string, capped; empty is undefined. */
function wholeParam(v: unknown, name: string, max: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new ApiError(400, `${name} must be a whole number, 0 or more.`);
  return Math.min(max, n);
}

export async function repoList(
  workspaceId: string,
  opts: { sort?: string; licenseClass?: string; minStars?: unknown; limit?: unknown; offset?: unknown; dismissed?: boolean } = {},
) {
  const sort = oneOf(opts.sort || 'gap', REPO_SORTS, 'sort')!;
  const got = await deps.listRepos({
    sort,
    licenseClass: oneOf(opts.licenseClass, LICENSE_CLASSES, 'licenseClass'),
    minStars: wholeParam(opts.minStars, 'minStars', 10_000_000),
    limit: wholeParam(opts.limit, 'limit', 500) ?? 100,
    offset: wholeParam(opts.offset, 'offset', 1_000_000) ?? 0,
  });
  const listed = (Array.isArray(got) ? got : isObj(got) && Array.isArray(got.repos) ? got.repos : isObj(got) && Array.isArray(got.rows) ? got.rows : []) as Repo[];
  const rows = listed.filter((r) => isObj(r) && typeof r.id === 'string' && (opts.dismissed || r.status !== 'dismissed'));
  const [mine, counts, job, last] = await Promise.all([
    allIn<{ repo_id: string; id: string; status: string; test_id: string | null; slug: string | null }>(
      `SELECT c.repo_id, c.id, c.status, c.test_id, t.slug FROM idea_candidates c LEFT JOIN tests t ON t.id = c.test_id
        WHERE c.workspace_id = ? AND c.source = 'repo' AND c.repo_id IN`,
      rows.map((r) => r.id),
      workspaceId,
    ),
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
  return (await enqueue({ kind: 'system.repo_index' }))
    ? { queued: true, message: 'Queued. A worker refreshes the index and files the best projects as ideas. If nothing happens, no worker is running.' }
    : { queued: false, message: 'An index run is already queued or running.' };
}

/**
 * Start a test that takes an open-source project to market. The project's idea candidate is filed
 * (or the one already filed is reused) and the test starts from it: one test per project per workspace.
 */
export async function startRepoTest(workspaceId: string, repo: Repo, opts: StartOpts = {}): Promise<{ test: Test; already: boolean }> {
  const existing = await one<IdeaCandidate>(
    "SELECT * FROM idea_candidates WHERE workspace_id = ? AND source = 'repo' AND dedupe_key = ?",
    workspaceId,
    repo.full_name.toLowerCase(),
  );
  if (existing?.test_id) return { test: await testById(existing.test_id), already: true };
  checkLicense(repo, !!opts.licenseReviewed);
  const perDay = repo.stars_per_day != null ? `, about ${Number(repo.stars_per_day.toFixed(1))} new stars a day` : '';
  const facts: CandidateEvidence[] = [
    { kind: 'repo', text: `${repo.stars.toLocaleString('en-US')} stars, ${repo.forks.toLocaleString('en-US')} forks${perDay}.`, url: repo.url },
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

function optionalBool(v: unknown, name: string): boolean {
  if (v !== undefined && v !== null && typeof v !== 'boolean') throw new ApiError(400, `${name} must be true or false.`);
  return v === true;
}

/** Start a test of any kind from what a person typed. A repo test goes through its project's candidate. */
export async function startTest(
  workspaceId: string,
  input: { idea?: unknown; kind?: unknown; deskOnly?: unknown; repo?: unknown; budgetUsd?: number; licenseReviewed?: unknown },
): Promise<Test> {
  const kind = (input.kind ?? 'idea') as TestKind;
  if (kind==='population') throw new ApiError(400, 'Start with a verified population in Companies.');
  if (!KINDS.includes(kind)) throw new ApiError(400, `kind must be one of: ${KINDS.join(', ')}.`);
  const deskOnly = optionalBool(input.deskOnly, 'deskOnly');
  if (kind === 'repo') {
    if (typeof input.repo !== 'string' || !input.repo.trim()) throw new ApiError(400, 'A repo test needs the project: repo, as owner/name or its id.');
    const opts = { deskOnly, budgetUsd: input.budgetUsd, licenseReviewed: input.licenseReviewed === true };
    return (await startRepoTest(workspaceId, await needRepo(input.repo), opts)).test;
  }
  const discovery = kind === 'discovery';
  const idea = typeof input.idea === 'string' ? input.idea.trim() : '';
  if (!idea) throw new ApiError(400, discovery ? 'Say who to ask, in a sentence: a role, at a kind of company.' : 'Describe the idea in a sentence or two.');
  // An idea may be dropped in as a long note with links (src/market/intake.ts); who to ask is a sentence.
  const limit = discovery ? MAX_IDEA_CHARS : MAX_DROP_CHARS;
  if (idea.length > limit) throw new ApiError(400, `${discovery ? 'That' : 'The idea'} is longer than ${limit} characters.`);
  if (discovery && deskOnly) {
    throw new ApiError(400, 'A discovery test has no desk check: there is no idea to check yet. It asks people, and nothing is sent until you approve it.');
  }
  return createTest(idea, { budgetUsd: input.budgetUsd, workspaceId, kind, deskOnly });
}

/** A person sends a finished desk check on to the market. */
export async function promoteByPerson(test: Test): Promise<Test> {
  if (test.stage !== 'desk_done') throw new ApiError(409, `Only a finished desk check can be promoted; this test is ${test.stage.replace(/_/g, ' ')}.`);
  return promoteTest(test.id);
}

// ---------- the sender profile ----------

/** Check the shape of a typed sender profile. The limits (how many facts, how long) are src/sending/sender.ts's, applied on save. */
export function cleanSenderProfile(raw: unknown): SenderProfile {
  if (!isObj(raw)) throw new ApiError(400, 'Give the sender profile as an object: name, role, company, facts.');
  const line = (key: 'name' | 'role' | 'company', required: boolean) => {
    const v = raw[key] ?? '';
    const what = `The ${key}`;
    if (typeof v !== 'string') throw new ApiError(400, `${what} must be text.`);
    if (required && !v.trim()) throw new ApiError(400, `${what} is required.`);
    return v.trim();
  };
  const [name, role, company] = [line('name', true), line('role', true), line('company', false)];
  const given = raw.facts ?? [];
  if (!Array.isArray(given) || given.some((f) => typeof f !== 'string')) throw new ApiError(400, 'facts must be a list of sentences.');
  return { name, role, company, facts: (given as string[]).map((f) => f.trim()).filter(Boolean) };
}

export async function readSenderProfile(workspaceId: string): Promise<SenderProfile | null> {
  const p = await deps.getSenderProfile(workspaceId);
  if (!p || !isObj(p)) return null;
  const facts = strings(p.facts).filter((f) => !!f.trim());
  return { name: text(p.name, 200) ?? '', role: text(p.role, 200) ?? '', company: text(p.company, 200) ?? '', facts };
}

export async function saveSenderProfile(workspaceId: string, raw: unknown): Promise<SenderProfile> {
  const profile = cleanSenderProfile(raw);
  await mapErrors(
    () => deps.setSenderProfile(profile, workspaceId),
    [
      [/^not built/i, 501, () => 'Saving the sender profile is not built yet (src/sending/sender.ts).'],
      [/^The sender profile was not saved/, 400],
    ],
  );
  log.info('sender profile saved by a person', { workspace: workspaceId, facts: profile.facts.length });
  return (await readSenderProfile(workspaceId)) ?? profile;
}

// ---------- the UI files ----------

const DIST = join(config.root, 'web', 'dist');
const UTF8 = '; charset=utf-8';
const MIME: Record<string, string> = {
  '.html': `text/html${UTF8}`,
  '.js': `text/javascript${UTF8}`,
  '.css': `text/css${UTF8}`,
  '.json': `application/json${UTF8}`,
  '.map': `application/json${UTF8}`,
  '.txt': `text/plain${UTF8}`,
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const UI_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-src 'self' about:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function serveUi(c: Context): Response {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'Not found' }, 404);
  let pathname = '/';
  try {
    pathname = decodeURIComponent(new URL(c.req.url).pathname);
  } catch {
    return c.text('Bad request', 400);
  }
  let file = resolve(DIST, `.${pathname}`);
  const inside = file === DIST || file.startsWith(DIST + sep);
  if (!(inside && existsSync(file) && statSync(file).isFile())) {
    // A missing asset is a 404; any other path is a dashboard route.
    if (extname(pathname)) return c.text('Not found', 404, UI_HEADERS);
    file = join(DIST, 'index.html');
    if (!existsSync(file)) return c.text('The dashboard is not built yet. Run: npm run web:build', 503, UI_HEADERS);
  }
  const immutable = file.startsWith(join(DIST, 'assets') + sep);
  return new Response(readFileSync(file), {
    status: 200,
    headers: {
      ...UI_HEADERS,
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    },
  });
}

// ---------- request helpers ----------

type Body = Record<string, unknown>;

async function readBody(c: Context): Promise<Body> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'The request body is not valid JSON.');
  }
  if (!isObj(parsed)) throw new ApiError(400, 'The request body must be a JSON object.');
  return parsed;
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

const startOpts = (body: Body): StartOpts => ({
  deskOnly: body.deskOnly === true,
  budgetUsd: positiveUsd(body.budgetUsd, 'budgetUsd'),
  licenseReviewed: body.licenseReviewed === true,
});

const flag = (v: string | undefined) => v === '1' || v === 'true' || v === 'yes';

function needOperator(who: Principal, what: string): void {
  if (!who.operator) throw new ApiError(403, `${what} is shared by every workspace. Only the operator of this Company in a Box can do that.`);
}

/** Clean a list of ideas for a bulk create, or say which line is wrong. */
export function cleanIdeas(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ApiError(400, 'ideas must be a list of text, one idea each.');
  const seen = new Map<string, string>();
  raw.forEach((item, i) => {
    if (typeof item !== 'string') throw new ApiError(400, `Idea ${i + 1} is not text.`);
    const idea = item.trim();
    if (idea.length > MAX_IDEA_CHARS) throw new ApiError(400, `Idea ${i + 1} is longer than ${MAX_IDEA_CHARS} characters.`);
    if (idea && !seen.has(idea.toLowerCase())) seen.set(idea.toLowerCase(), idea);
  });
  const out = [...seen.values()];
  if (!out.length) throw new ApiError(400, 'There are no ideas in that list.');
  if (out.length > MAX_BULK_IDEAS) throw new ApiError(400, `That is ${out.length} ideas. Send at most ${MAX_BULK_IDEAS} at a time.`);
  return out;
}

// ---------- the apps ----------

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * True when the request is addressed to a test's own domain. Such a request belongs to the public edge
 * alone: it never reaches /api, /metrics or the dashboard, whatever process it lands on. Both the Host
 * header and the name a proxy says it was asked for are checked, so neither can be used to slip by.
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

/** /readyz: no access check, no secrets, nothing about tests. */
async function readyz(c: Context): Promise<Response> {
  const r = await readiness();
  return c.json(r, r.ready ? 200 : 503);
}

const tooLarge = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: 'The request body is too large.' }, 413) });

/** An address with its name hidden: d•••@acme.com. The company stays; the person cannot be written to from it. */
const EMAIL_IN_TEXT = /([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
export const maskEmails = (text: string): string => text.replace(EMAIL_IN_TEXT, '$1•••@$2');
/** "Dana Example" as "Dana E.". */
const shortName = (name: string | null): string | null => {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1]![0]}.` : (parts[0] ?? null);
};

/**
 * A test as a visitor to the public showcase sees it: everything, with the people Company in a Box found shown by
 * first name and initial and without their profile address. Their email addresses are masked for every
 * answer a visitor gets (the middleware in createApi), so a public link is never a list of people to write to.
 */
function forViewer<T extends Awaited<ReturnType<typeof testDetail>>>(d: T): T {
  return {
    ...d,
    prospects: d.prospects.map((p) => ({ ...p, name: shortName(p.name), linkedin_url: null })),
    messages: d.messages.map((m) => ({ ...m, prospect: m.prospect ? { ...m.prospect, name: shortName(m.prospect.name) } : null })),
  };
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
    // A visitor to the public showcase sees everything except whole email addresses.
    if (result.principal.readOnly && (c.res.headers.get('content-type') ?? '').includes('application/json')) {
      const masked = maskEmails(await c.res.text());
      c.res = new Response(masked, { status: c.res.status, headers: c.res.headers });
    }
  });
  // A bulk create carries up to MAX_BULK_IDEAS ideas; everything else is small.
  const small = tooLarge(64 * 1024);
  const large = tooLarge(3 * 1024 * 1024);
  api.use('*', (c, next) => (c.req.path.endsWith('/tests/bulk') || c.req.path.endsWith('/companies') || c.req.path.endsWith('/explorations') ? large(c, next) : small(c, next)));

  api.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.message }, err.status);
    log.error('api error', { path: c.req.path, error: errMsg(err) });
    return c.json({ error: 'Something went wrong on the server. The log has the details.' }, 500);
  });

  const who = (c: Ctx) => c.get('who');
  const ws = (c: Ctx) => c.get('who').workspaceId;
  /** The test the path names, in the caller's workspace. */
  const theTest = (c: Ctx) => needTest(ws(c), c.req.param('id')!);
  const openTest = async (c: Ctx, concluded = 'This test is concluded.') => {
    const test = await theTest(c);
    if (test.status === 'concluded') throw new ApiError(409, concluded);
    return test;
  };
  const fresh = async (c: Ctx, id: string) => c.json({ test: await testSummary(await testById(id)) });
  const started = async (c: Ctx, s: { test: Test; already: boolean }) =>
    c.json({ test: await testSummary(s.test), already: s.already }, s.already ? 200 : 201);
  const mode = () => ({ sendMode: config.sendMode, live: config.sendMode === 'instantly' });
  /** An operator-only GET. */
  const opGet = (path: string, what: string, answer: (c: Ctx) => Promise<unknown>) =>
    api.get(path, async (c) => {
      needOperator(who(c), what);
      return c.json(await answer(c));
    });

  api.get('/status', async (c) => c.json(await statusReport(who(c))));

  // ----- the scoreboard

  api.get('/tests', async (c) => {
    const query = c.req.query();
    const status = query.status as TestStatus | undefined;
    if (status && !['active', 'paused', 'concluded'].includes(status)) throw new ApiError(400, 'status must be active, paused or concluded.');
    const stage = query.stage as Stage | 'desk' | 'market' | undefined;
    if (stage && stage !== 'desk' && stage !== 'market' && !ALL_STAGES.includes(stage)) {
      throw new ApiError(400, `stage must be desk, market or one of: ${ALL_STAGES.join(', ')}.`);
    }
    const board = await scoreboard({
      workspaceId: ws(c),
      page: Number(query.page) || 1,
      pageSize: Number(query.pageSize) || undefined,
      sort: oneOf<Sort>(query.sort, SORTS, 'sort'),
      dir: query.dir === 'asc' ? 'asc' : 'desc',
      status,
      stage,
      kind: oneOf<TestKind>(query.kind, KINDS, 'kind'),
      needsMe: flag(query.needs),
      takeoff: flag(query.takeoff),
      q: query.q,
    });
    return c.json({ ...board, tests: board.rows, rows: undefined });
  });

  /** What deserves a person right now: takeoffs, decisions, stopped tests, actions with an unknown outcome. */
  api.get('/attention', async (c) => {
    const w = ws(c);
    // A test stopped by an unknown outcome is listed with that outcome, not twice.
    const pausedWhere = `FROM tests t WHERE t.workspace_id = ? AND t.status = 'paused' AND t.pause_reason IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.test_id = t.id AND e.status = 'uncertain')`;
    const deskDoneWhere = "FROM tests WHERE workspace_id = ? AND status = 'active' AND stage = 'desk_done'";
    const [takeoffs, approvals, paused, pausedCount, uncertain, deskDone, deskDoneCount, approvalCount, uncertainTotal] = await Promise.all([
      all<Test>("SELECT * FROM tests WHERE workspace_id = ? AND takeoff_at IS NOT NULL AND status <> 'concluded' ORDER BY takeoff_at DESC, id LIMIT 12", w),
      all<Approval & { test_slug: string | null; test_idea: string | null }>(
        `SELECT a.*, t.slug AS test_slug, t.idea AS test_idea FROM approvals a LEFT JOIN tests t ON t.id = a.test_id
          WHERE a.workspace_id = ? AND a.status = 'pending' ORDER BY a.created_at, a.id LIMIT 25`,
        w,
      ),
      all<Test>(`SELECT t.* ${pausedWhere} ORDER BY t.updated_at DESC, t.id LIMIT 25`, w),
      count(`SELECT COUNT(*)::int AS n ${pausedWhere}`, w),
      effectsOf(who(c), "e.status = 'uncertain' ORDER BY e.created_at DESC, e.id LIMIT 25"),
      // Finished desk checks: nothing was sent; a person promotes or concludes each.
      all<Test>(`SELECT * ${deskDoneWhere} ORDER BY desk_score DESC NULLS LAST, updated_at DESC, id LIMIT 25`, w),
      count(`SELECT COUNT(*)::int AS n ${deskDoneWhere}`, w),
      pendingCount(w),
      count("SELECT COUNT(*)::int AS n FROM effects e JOIN tests t ON t.id = e.test_id WHERE t.workspace_id = ? AND e.status = 'uncertain'", w),
    ]);
    const numbers = await allIn<{ test_id: string; sent: number; positive: number; signups: number; booked: number | null }>(
      `SELECT t.id AS test_id,
              (SELECT COUNT(*)::int FROM messages m WHERE m.test_id = t.id AND m.direction = 'out' AND m.status = 'sent') AS sent,
              (SELECT COUNT(*)::int FROM messages m WHERE m.test_id = t.id AND m.direction = 'in' AND m.classification = 'positive') AS positive,
              (SELECT COUNT(*)::int FROM events e WHERE e.test_id = t.id AND e.kind = 'signup') AS signups,
              CASE WHEN EXISTS (SELECT 1 FROM company_runs c WHERE c.test_id=t.id)
                THEN (SELECT COUNT(DISTINCT prospect_id)::int FROM company_calls b WHERE b.test_id=t.id AND b.state='booked') END AS booked
         FROM tests t WHERE t.id IN`,
      takeoffs.map((t) => t.id),
    );
    const byTest = new Map(numbers.map((r) => [r.test_id, r]));
    return c.json({
      takeoffs: takeoffs.map((t) => {
        const m = byTest.get(t.id);
        const [sent, positive, signups] = [Number(m?.sent ?? 0), Number(m?.positive ?? 0), Number(m?.signups ?? 0)];
        const { id, slug, idea, stage, status } = t;
        return { id, slug, idea, stage, status, takeoffAt: t.takeoff_at, signalScore: t.signal_score, positive, signups, signal: explainSignal({ sent, positive, signups, company: m?.booked == null ? undefined : {bookedProspects:m.booked} }) };
      }),
      approvals: {
        count: approvalCount,
        items: approvals.map((a) =>
          ({ id: a.id, kind: a.kind, summary: a.summary, createdAt: a.created_at, test: a.test_id ? { id: a.test_id, slug: a.test_slug, idea: a.test_idea } : null })),
      },
      paused: { count: pausedCount, items: paused.map((t) => ({ id: t.id, slug: t.slug, idea: t.idea, stage: t.stage, reason: t.pause_reason, since: t.updated_at })) },
      uncertain: { count: uncertainTotal, items: uncertain.map(effectView) },
      deskDone: {
        count: deskDoneCount,
        items: deskDone.map((t) => ({ id: t.id, slug: t.slug, idea: t.idea, kind: t.kind, deskScore: t.desk_score, panelScore: t.panel_score, since: t.updated_at })),
      },
    });
  });

  // Company plans are private and use the installation's calendar and Jean credentials.
  api.use('/companies/*', async(c,next)=>{
    if(who(c).readOnly) throw new ApiError(403,'Company plans are private.');
    await next();
  });
  opGet('/companies/review','Company review',c=>review(ws(c)));
  api.post('/companies/review/:id/draft',async c=>{
    needOperator(who(c),'Drafting a reply');
    const draft=await bookingDraft(ws(c),c.req.param('id'));
    if(!draft)throw new ApiError(409,'No draft available. Check the latest response, suppression, existing booking and published page.');
    return c.json(draft);
  });
  opGet('/companies/explorations', 'Explorations', async c=>({items:await explorationList(ws(c))}));
  api.post('/companies/explorations', async c=>{
    needOperator(who(c),'Researching a portfolio');
    const result=explorationSchema.safeParse(await readBody(c));
    if(!result.success)throw new ApiError(400,'Give 5–60,000 characters and a positive budget of at most $50.');
    if(!config.anthropicApiKey || (result.data.kind!=='note' && !config.exaApiKey))throw new ApiError(409,'Configure Anthropic for plans and Exa for population searches.');
    return c.json({id:await queueExploration(ws(c),result.data)},202);
  });
  api.post('/companies/explorations/:id/start', async c=>{
    needOperator(who(c),'Starting a portfolio');
    const {indices,budgetUsd,deskOnly}=await readBody(c);
    const offers=Array.isArray(indices) ? await loadProposals(ws(c),c.req.param('id'),indices):null;
    if(!offers) throw new ApiError(400,'Choose one or more proposals from this exploration.');
    const result=launchSchema.safeParse({plans:offers.map(o=>o.plan),budgetUsd,deskOnly});
    if(!result.success)throw new ApiError(400,'Check your selected proposals and budget.');
    return c.json({ids:await launchCompanies(ws(c),result.data,offers.map(o=>o.sources))},201);
  });
  opGet('/companies', 'Company plans', c => companies(ws(c)));
  api.post('/companies', async c => {
    needOperator(who(c), 'Starting companies');
    const result = launchSchema.safeParse(await readBody(c));
    if (!result.success) throw new ApiError(400, 'Check the plan format, name, idea, days, call goal and local budget.');
    const ids = await launchCompanies(ws(c), result.data);
    return c.json({ ids }, 201);
  });
  api.post('/companies/:id/publish', async c => {
    needOperator(who(c), 'Publishing a company');
    const test = await openTest(c);
    const result = publishSchema.safeParse(await readBody(c));
    if (!result.success) throw new ApiError(400, 'Use a Cal.com event link, numeric event type ID and optionally a Stripe Payment Link.');
    const changed = await mapErrors(() => publish(test, result.data), [[/company_runs_stripe_link_key/,409,()=> 'That Stripe link belongs to another company.'],[/company_runs_event_type_key/, 409, () => 'That calendar event belongs to another company.']]);
    if (!changed) throw new ApiError(409, 'Check the current page, deadline and original calendar event ID before publishing.');
    return c.json({ ok: true });
  });
  api.post('/companies/:id/unpublish', async c => {
    needOperator(who(c), 'Taking down a company page');
    const test = await theTest(c);
    await run('UPDATE company_runs SET published_page=NULL WHERE test_id=?', test.id);
    return c.json({ ok: true });
  });
  opGet('/companies/:id/study', 'Study evidence', async c => ({ evidence: await studyEvidence((await theTest(c)).id) }));
  api.post('/companies/:id/study', async c => {
    needOperator(who(c), 'Recruiting through Jean');
    const test = await openTest(c);
    if (jeanConfigProblem()) throw new ApiError(409, 'Set JEAN_API_KEY before drafting a study (get one at https://app.jeantechnologies.com).');
    const h = await one<{id:string}>(`SELECT h.id FROM company_runs c JOIN hypotheses h ON h.test_id=c.test_id
      WHERE c.test_id=? AND h.status='active'`, test.id);
    if (!h || test.status !== 'active' || test.spent_usd>=test.budget_usd || await expired(test.id)) {
      throw new ApiError(409, 'A study needs an active company, a hypothesis, remaining time and budget.');
    }
    await enqueue({ kind:'company.study', testId:test.id, payload:{ hypothesisId: h.id }, maxAttempts: 1 });
    return c.json({ queued:true }, 202);
  });

  // ----- creating tests

  api.post('/tests', async (c) => {
    const body = await readBody(c);
    const budgetUsd = positiveUsd(body.budgetUsd ?? body.budget, 'budgetUsd');
    // kind: idea (default), discovery (idea is who to ask) or repo (repo is owner/name). deskOnly stops after the desk check.
    const input = { idea: body.idea, kind: body.kind, deskOnly: body.deskOnly, repo: body.repo ?? body.repoId, budgetUsd, licenseReviewed: body.licenseReviewed };
    return c.json({ test: await testSummary(await startTest(ws(c), input)) }, 201);
  });

  /** Many ideas at once. Blank lines and repeats within the list are skipped. */
  api.post('/tests/bulk', async (c) => {
    const body = await readBody(c);
    const budgetUsd = positiveUsd(body.budgetUsd ?? body.budget, 'budgetUsd');
    const ideas = cleanIdeas(body.ideas);
    const given = Array.isArray(body.ideas) ? body.ideas.length : 0;
    const made = await createTests(ideas, { budgetUsd, workspaceId: ws(c), deskOnly: optionalBool(body.deskOnly, 'deskOnly') });
    return c.json({ created: made.length, skipped: given - made.length, tests: made.map((t) => ({ id: t.id, slug: t.slug, idea: t.idea })) }, 201);
  });

  // ----- one test

  api.get('/tests/:id', async (c) => {
    const detail = await testDetail(who(c), await theTest(c));
    return c.json(who(c).readOnly ? forViewer(detail) : detail);
  });

  /** The landing page's HTML, for the sandboxed preview. Fetched once per page, not on every poll. */
  api.get('/tests/:id/page', async (c) => {
    const test = await theTest(c);
    const page = await one<Page>("SELECT * FROM pages WHERE test_id = ? ORDER BY (status <> 'retired') DESC, created_at DESC LIMIT 1", test.id);
    if (!page) throw new ApiError(404, 'This test has no page yet.');
    const preview = await companyPage(page, true);
    return c.json({ id: page.id, slug: page.slug, title: page.title, status: page.status, url: pageUrl(page.slug), html: preview!.html });
  });

  api.post('/tests/:id/pause', async (c) => {
    const test = await openTest(c);
    await pauseTest(test.id, textOr((await readBody(c)).reason, 'Paused by you.', 500));
    return fresh(c, test.id);
  });

  api.post('/tests/:id/resume', async (c) => {
    const test = await openTest(c);
    const addBudgetUsd = positiveUsd((await readBody(c)).addBudgetUsd, 'addBudgetUsd');
    if ((await uncertainCount(test.id)) > 0) throw new ApiError(409, 'This test has an outside action whose outcome is unknown. Resolve it first, then resume.');
    await resumeTest(test.id, { addBudgetUsd });
    return fresh(c, test.id);
  });

  /** Raise the budget without touching the test's status or its wait. */
  api.post('/tests/:id/budget', async (c) => {
    const test = await openTest(c);
    const add = positiveUsd((await readBody(c)).addBudgetUsd, 'addBudgetUsd');
    if (add === undefined) throw new ApiError(400, 'addBudgetUsd is required.');
    await run('UPDATE tests SET budget_usd = budget_usd + ?, updated_at = ? WHERE id = ?', add, now(), test.id);
    return fresh(c, test.id);
  });

  api.post('/tests/:id/conclude', async (c) => {
    const test = await openTest(c, 'This test is already concluded.');
    const body = await readBody(c);
    const verdict = body.verdict as Verdict;
    if (!VERDICTS.includes(verdict)) throw new ApiError(400, `verdict must be one of: ${VERDICTS.join(', ')}.`);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) throw new ApiError(400, 'Say why, so the verdict has a reason next to it.');
    await concludeByPerson(test, verdict, reason.slice(0, MAX_NOTE_CHARS));
    return fresh(c, test.id);
  });

  /** Queue the next stage to run as soon as a worker is free, ignoring any wait. A worker does the work, not this process. */
  api.post('/tests/:id/run', async (c) => {
    const test = await theTest(c);
    if (test.status !== 'active') throw new ApiError(409, `This test is ${test.status}.`);
    if (!RUNNABLE.has(test.stage)) {
      throw new ApiError(
        409,
        test.stage === 'awaiting_approval' ? 'This test is waiting for your approval, so there is nothing to run.' : `Nothing to run: the test is ${test.stage.replace(/_/g, ' ')}.`,
      );
    }
    await runNow(test.id);
    const message = 'Queued. A worker picks it up within a second or two. If nothing happens, no worker is running: start one with `pivot worker` (or `pivot serve`).';
    return c.json({ queued: true, stage: test.stage, message }, 202);
  });

  /** Export the test as a company workspace: a folder on the machine running the API. */
  api.post('/tests/:id/graduate', async (c) => {
    const test = await theTest(c);
    const outDir = test.workspace_id === DEFAULT_WORKSPACE ? undefined : join(config.root, 'companies', test.workspace_id, test.slug);
    const out = await mapErrors(
      () => graduate(test.id, { outDir }),
      [[/already exists/, 409, (m) => `${m}. This test was graduated before; move or empty that folder to export it again.`]],
    );
    return c.json({ dir: out.dir, files: out.files });
  });

  // ----- desk checks and the synthetic panel

  /** Send a finished desk check on to the market: it joins the queue for a place. Nothing is sent without an approval later. */
  /** Write the decision memo for a test that was scored without one. Costs a model call, charged to the test. */
  api.post('/tests/:id/memo', async (c) => {
    const test = await theTest(c);
    const made = await memoNow(test.id, { generateJson });
    if (!made) throw new ApiError(409, 'There is nothing to write a memo from yet: the test needs a hypothesis and a desk score first.');
    return c.json({ memo: made.memo, written: made.written }, made.written ? 201 : 200);
  });

  /** Take the memo's advice to reshape: retire the hypothesis in force and write the one the memo describes. */
  api.post('/tests/:id/reshape', async (c) => {
    const test = await theTest(c);
    try {
      await reshapeTest(test.id);
    } catch (e) {
      throw new ApiError(409, `${(e as Error).message}.`);
    }
    return fresh(c, test.id);
  });

  api.post('/tests/:id/promote', async (c) => {
    const test = await theTest(c);
    await promoteByPerson(test);
    return fresh(c, test.id);
  });

  /** The desk report: verdict, reasons, competitors with sources, the buyer, the synthetic panel, and the criteria. */
  api.get('/tests/:id/desk', async (c) => {
    const test = await theTest(c);
    const { id, slug, idea, kind, stage, status } = test;
    return c.json({ test: { id, slug, idea, kind, stage, status, deskOnly: !!test.desk_only }, report: await deskReportFor(test) });
  });

  /** What the synthetic panel said. Synthetic: never market evidence. */
  api.get('/tests/:id/panel', async (c) => c.json({ panel: await panelOf(await theTest(c)) }));

  // ----- idea candidates: ideas that came from the market

  const ideaView = async (c: Ctx) => ({ idea: (await candidateViews([await needCandidate(ws(c), c.req.param('id'))]))[0] });

  api.get('/ideas', async (c) => {
    const q = c.req.query();
    return c.json(await ideaList(ws(c), { status: q.status ?? 'new', source: q.source || undefined, limit: Number(q.limit) || undefined, offset: Number(q.offset) || undefined }));
  });

  api.get('/ideas/:id', async (c) => c.json(await ideaView(c)));

  api.post('/ideas/:id/start', async (c) => {
    const opts = startOpts(await readBody(c));
    return started(c, await startIdea(ws(c), c.req.param('id'), opts));
  });

  api.post('/ideas/:id/dismiss', async (c) => {
    await dismissIdea(ws(c), c.req.param('id'));
    return c.json(await ideaView(c));
  });

  // ----- open-source projects. The index is shared by every workspace; a test started from it is not.

  api.get('/repos', async (c) => {
    const q = c.req.query();
    const opts = { sort: q.sort, licenseClass: q.licenseClass ?? q.license, minStars: q.minStars, limit: q.limit, offset: q.offset, dismissed: flag(q.dismissed) };
    return c.json(await repoList(ws(c), opts));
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
  const theRepo = (c: Ctx) => needRepo(c.req.param('name') ? `${c.req.param('owner')}/${c.req.param('name')}` : c.req.param('owner')!);
  const getRepoRoute = async (c: Ctx) => c.json({ repo: repoView(await theRepo(c)) });
  const startRepoRoute = async (c: Ctx) => {
    const body = await readBody(c);
    return started(c, await startRepoTest(ws(c), await theRepo(c), startOpts(body)));
  };
  const dismissRepoRoute = async (c: Ctx) => {
    needOperator(who(c), 'The index of open-source projects');
    const repo = await theRepo(c);
    await deps.dismissRepo(repo.id);
    return c.json({ dismissed: true, id: repo.id });
  };
  for (const base of ['/repos/:owner/:name', '/repos/:owner']) {
    api.post(`${base}/start`, startRepoRoute);
    api.post(`${base}/dismiss`, dismissRepoRoute);
  }
  api.get('/repos/:owner/:name', getRepoRoute);
  api.get('/repos/:owner', getRepoRoute);

  // ----- the sender profile: who outreach is written as. True facts, entered by the owner.

  api.get('/sender', async (c) => c.json({ profile: await readSenderProfile(ws(c)), limits: { maxFacts: MAX_FACTS, maxFactChars: MAX_FACT_CHARS } }));

  api.put('/sender', async (c) => c.json({ profile: await saveSenderProfile(ws(c), await readBody(c)) }));

  // ----- the effects ledger

  api.get('/tests/:id/effects', async (c) => {
    const test = await theTest(c);
    const rows = await all<EffectRow>('SELECT * FROM effects WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 500', test.id);
    return c.json({ effects: effectsOfTest(test, rows) });
  });

  api.get('/effects', async (c) => {
    const status = c.req.query('status') ?? 'uncertain';
    if (!['uncertain', 'pending', 'failed', 'done', 'all'].includes(status)) throw new ApiError(400, 'status must be uncertain, pending, failed, done or all.');
    const order = 'ORDER BY e.created_at DESC, e.id LIMIT 200';
    const rows = status === 'all' ? await effectsOf(who(c), `1 = 1 ${order}`) : await effectsOf(who(c), `e.status = ? ${order}`, status);
    return c.json({ effects: rows.map(effectView) });
  });

  /** A person settles an action whose outcome was unknown, after checking the provider. The test stays paused until they resume it. */
  api.post('/effects/resolve', async (c) => {
    const body = await readBody(c);
    const key = typeof body.key === 'string' ? body.key : '';
    if (!key) throw new ApiError(400, 'key is required: the key of the effect to resolve.');
    const outcome = body.outcome;
    if (outcome !== 'done' && outcome !== 'failed') throw new ApiError(400, 'outcome must be "done" (it happened) or "failed" (it did not).');
    const byKey = async () => (await effectsOf(who(c), 'e.idempotency_key = ? LIMIT 1', key))[0];
    const effect = await byKey();
    if (!effect) throw new ApiError(404, 'No such effect.');
    if (effect.status !== 'uncertain') throw new ApiError(409, `That effect is ${effect.status}, not uncertain. There is nothing to resolve.`);
    await resolveEffect(key, outcome, outcome === 'done' ? body.response : undefined);
    const after = await byKey();
    const test = effect.test_id ? await one<Test>('SELECT * FROM tests WHERE id = ?', effect.test_id) : undefined;
    return c.json({
      effect: effectView(after),
      test: test ? { id: test.id, slug: test.slug, status: test.status, pause_reason: test.pause_reason } : null,
      next: test && test.status === 'paused' ? 'Resolved. The test is still paused: resume it to continue.' : 'Resolved.',
    });
  });

  // ----- custom domains

  api.get('/tests/:id/domains', async (c) => c.json({ domains: await domainsOf((await theTest(c)).id) }));

  api.post('/tests/:id/domains', async (c) => {
    const test = await theTest(c);
    const domain = await attachDomain(test, (await readBody(c)).hostname);
    return c.json({ domain, domains: await domainsOf(test.id) }, 201);
  });

  api.post('/tests/:id/domains/:hostname/activate', async (c) => {
    const test = await theTest(c);
    const domain = await activateDomain(test, c.req.param('hostname'));
    return c.json({ domain, domains: await domainsOf(test.id) });
  });

  api.delete('/tests/:id/domains/:hostname', async (c) => {
    const test = await theTest(c);
    await detachDomain(test, c.req.param('hostname'));
    return c.json({ domains: await domainsOf(test.id) });
  });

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

  api.get('/tests/:id/sender', async (c) => c.json({ sendsFrom: await sendsFrom(await theTest(c)) }));

  api.post('/tests/:id/sender', async (c) => {
    const test = await theTest(c);
    const mailbox = await assignByPerson(test, (await readBody(c)).email);
    return c.json({ mailbox, sendsFrom: await sendsFrom(test) });
  });

  api.delete('/tests/:id/sender', async (c) => {
    const test = await theTest(c);
    const released = await releaseByPerson(test);
    return c.json({ ...released, sendsFrom: await sendsFrom(test) });
  });

  // ----- approvals

  api.get('/approvals', async (c) => {
    const all_ = c.req.query('status') === 'all';
    const rows = all_ ? await all<Approval>('SELECT * FROM approvals WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', ws(c)) : await pendingIn(ws(c), 50);
    const total = all_ ? rows.length : await pendingCount(ws(c));
    return c.json({ approvals: await Promise.all(rows.map(approvalDetail)), total, ...mode() });
  });

  api.get('/approvals/:id', async (c) => c.json({ approval: await approvalDetail(await needApproval(ws(c), c.req.param('id'))), ...mode() }));

  for (const [action, decision] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
    api.post(`/approvals/:id/${action}`, async (c) => {
      const a = await needApproval(ws(c), c.req.param('id')!);
      if (a.status !== 'pending') throw new ApiError(409, `This was already ${a.status}.`);
      if (a.kind === 'spend' && decision === 'approved') {
        needOperator(who(c), 'Spending Jean credit');
        if (!studyModeLive()) throw new ApiError(409, 'Set PIVOT_STUDY_MODE=live to recruit real people.');
      }
      // A playbook is the prompt every workspace's tests run on.
      if (a.kind === 'playbook_change' && decision === 'approved') needOperator(who(c), 'A playbook');
      const note = optionalNote(await readBody(c));
      const decided = await mapErrors(() => decide(a.id, decision, note), [[/^(Company run ended|This company run|Publish the reviewed)/, 409], [/already (approved|rejected)/, 409, () => 'This was already decided.']]);
      return c.json({ approval: await approvalDetail(decided), ...mode() });
    });
  }

  // ----- learnings

  api.get('/learnings', async (c) => {
    const rows = await all<Learning & { test_slug: string | null; test_idea: string | null }>(
      `SELECT l.*, t.slug AS test_slug, t.idea AS test_idea FROM learnings l LEFT JOIN tests t ON t.id = l.test_id
        WHERE l.workspace_id = ? ORDER BY l.created_at DESC, l.id DESC LIMIT 500`,
      ws(c),
    );
    return c.json({ learnings: rows });
  });

  // ----- the system

  api.get('/system', async (c) => c.json(await systemReport(who(c))));
  opGet('/system/queue', 'The job queue', async () => ({ queue: await queueStats() }));
  opGet('/system/jobs/dead', 'The job queue', async () => ({ jobs: await deadJobs(200) }));
  opGet('/system/breakers', 'Circuit breakers', async () => ({ breakers: await breakers() }));

  api.post('/system/breakers/:provider/reset', async (c) => {
    needOperator(who(c), 'A circuit breaker');
    const provider = c.req.param('provider');
    if (!(await resetBreaker(provider))) throw new ApiError(404, `No circuit breaker for "${provider}".`);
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
    return c.json(await stopEverything(textOr((await readBody(c)).reason, 'Stopped from the dashboard.', 500)));
  });

  api.post('/system/sending/allow', async (c) => {
    needOperator(who(c), 'The stop switch');
    await allowSending();
    log.warn('sending allowed again by a person');
    return c.json({ stopped: false, reason: null, next: 'Sending is allowed again. Tests that were paused by the stop stay paused: resume each one you want to continue.' });
  });

  // ----- playbooks: the prompts every workspace's tests run on

  opGet('/system/playbooks', 'The playbooks', async () => ({ playbooks: await playbookSummaries() }));
  opGet('/system/playbooks/:name', 'The playbooks', (c) => playbookDetail(c.req.param('name')!));

  /** Go back to the version before the one in force, or to a named one ("shipped" for the file). Recorded as a new version. */
  api.post('/system/playbooks/:name/rollback', async (c) => {
    needOperator(who(c), 'A playbook');
    const to = (await readBody(c)).to;
    if (to !== undefined && to !== null && typeof to !== 'string') throw new ApiError(400, 'to must be a version id.');
    const made = await rollBack(c.req.param('name'), to ?? undefined);
    return c.json({ version: { id: made.id, note: made.note, createdAt: made.created_at }, ...(await playbookDetail(c.req.param('name'))) });
  });

  // ----- data requests. Answers are counts only; the address is never echoed or logged.

  api.post('/people/suppress', async (c) => {
    const body = await readBody(c);
    return c.json(await suppressAddress(ws(c), body.email, body.reason ?? 'manual'));
  });

  api.post('/people/forget', async (c) => {
    const done = await forgetPerson(ws(c), (await readBody(c)).email);
    const { suppressed: _s, ...counts } = done;
    log.info('a person was forgotten on request', { workspace: ws(c), ...counts });
    return c.json(done);
  });

  // ----- Company in a Box: drag-and-drop Mini-Company Studio, Architect, Population Funnel, Swipe Deck & MCP
  api.route('/os', createCompanyOsApi());
  // ----- The House: Bitter-Lesson unified log, reader, traced tools & goal-driven residents
  api.route('/house', createHouseApi());

  // Unknown API paths end here rather than falling through to the public routes or the UI.
  api.all('*', (c) => c.json({ error: 'Not found' }, 404));
  return api;
}

/** The API app. mode "api" serves the dashboard and its API only; "serve" also mounts the public routes, for one process that does everything. */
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
  // No access check, no secrets, nothing about tests.
  app.get('/healthz', (c) => c.json({ ok: true, role: mode }));
  app.get('/readyz', readyz);

  // The same access rule as /api, and only for the operator: these numbers span every workspace.
  app.get('/metrics', async (c) => {
    const result = await authenticate(c);
    if ('refusal' in result) return c.json({ error: result.refusal.error }, result.refusal.status);
    if (!result.principal.operator) return c.json({ error: 'Metrics cover every workspace. Only the operator of this Company in a Box can read them.' }, 403);
    c.header('Cache-Control', 'no-store');
    return c.text(await metricsText(), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
  });

  // /api/auth (sign-up, sign-in, Google OAuth, session lookup) before the /api auth wall.
  app.route('/api/auth', createAuthRoutes());
  // /api first, so nothing mounted later can answer for it.
  app.route('/api', createApi());
  app.get('/review',c=>c.redirect('/#/review'));
  app.get('/house', async (c) => c.html(await renderHousePageHtml(c.req.query('company'))));
  app.get('/bootstrap', async (c) => c.html(await renderBootstrapPageHtml(c.req.query('company'))));
  if (mode === 'serve') app.route('/', publicApp);
  app.all('*', (c) => serveUi(c));
  return app;
}

/**
 * The public edge on its own (`pivot public`): the public app's own fetch for every request, plus a
 * health check for the load balancer when the request is not for a test's own domain. No /api, no
 * /metrics, no dashboard.
 */
export function createPublicEdgeApp(): Hono {
  const app = new Hono();
  const pass = (c: Context) => publicApp.fetch(c.req.raw, c.env as object);
  app.get('/healthz', async (c) => ((await isCustomDomainRequest(c)) ? pass(c) : c.json({ ok: true, role: 'public' })));
  app.get('/readyz', async (c) => ((await isCustomDomainRequest(c)) ? pass(c) : readyz(c)));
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
      const http = server as unknown as Server;
      const close = (graceMs = 10_000) =>
        new Promise<void>((done) => {
          const force = setTimeout(() => http.closeAllConnections?.(), graceMs);
          server.close(() => {
            clearTimeout(force);
            done();
          });
          http.closeIdleConnections?.();
        });
      ok({ url: `http://${host.includes(':') ? `[${host}]` : host}:${info.port}`, host, port: info.port, close });
    });
    server.once('error', (e: NodeJS.ErrnoException) =>
      no(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is already in use. Is another Company in a Box running? Set PORT (or PUBLIC_PORT) to use another.`) : e),
    );
  });
}
