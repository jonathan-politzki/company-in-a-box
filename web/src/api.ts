// The dashboard's view of the API. Row types come from the server's own types.
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  Approval,
  Hypothesis,
  Learning,
  Message,
  Prospect,
  ResearchNote,
  Run,
  Test,
  Variant,
} from '../../src/types';

export type { Approval, Hypothesis, Learning, Message, Prospect, ResearchNote, Run, Test, Variant };

export interface Counts {
  sent: number;
  dryRun: number;
  replies: number;
  positive: number;
  neutral: number;
  negative: number;
  unsubscribes: number;
  bounces: number;
  autoReplies: number;
  linkClicks: number;
  pageViews: number;
  signups: number;
}
export interface VariantMetrics extends Counts {
  variantId: string;
  label: string;
  angle: string;
  subject: string;
}
/** desk_done: a desk check finished; it waits for a person to read it and promote or conclude it. */
export type NeedsReason = 'approval' | 'uncertain_effect' | 'paused' | 'desk_done';
export interface TestFlags {
  pendingApprovals: number;
  uncertainEffects: number;
  needsMe: boolean;
  needsReason: NeedsReason | null;
  waitingOnYou: boolean;
  running: boolean;
  /** When the test's queued job is due; null when nothing is queued. */
  nextRunAt: string | null;
  jobAttempts: number | null;
}
export type TestSummary = Test & TestFlags & { metrics: Counts & { prospects: number }; icpSummary: string | null };

export interface Totals {
  ideas: number;
  byStatus: { active: number; paused: number; concluded: number };
  byStage: Record<string, number>;
  byKind: { idea: number; discovery: number; repo: number };
  atDesk: number;
  /** Finished desk checks waiting to be read. */
  deskDone: number;
  awaitingCapacity: number;
  inMarket: number;
  maxInMarket: number;
  takenOff: number;
  takenOffOpen: number;
  concluded: number;
  byVerdict: { pull: number; no_pull: number; inconclusive: number };
  needsMe: number;
}

export interface Board {
  tests: TestSummary[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  sort: string;
  dir: 'asc' | 'desc';
  totals: Totals;
}

export interface SignalExplained {
  sent: number;
  responses: number;
  rate: number | null;
  lower: number | null;
  text: string;
}

/** One row of the ledger of what Pivot did outside. */
export interface Effect {
  id: string;
  key: string;
  kind: string;
  provider: string;
  status: 'pending' | 'done' | 'failed' | 'uncertain';
  uncertain: boolean;
  error: string | null;
  costUsd: number;
  request: string | null;
  hasResult: boolean;
  createdAt: string;
  finishedAt: string | null;
  /** What to look at before resolving. Only for an uncertain effect. */
  check: string | null;
  test: { id: string; slug: string | null; idea: string | null } | null;
}

export interface Domain {
  hostname: string;
  test_id: string;
  status: 'pending' | 'active';
  created_at: string;
}

export interface Attention {
  takeoffs: { id: string; slug: string; idea: string; stage: string; status: string; takeoffAt: string; signalScore: number | null; positive: number; signups: number; signal: SignalExplained }[];
  approvals: { count: number; items: { id: string; kind: string; summary: string; createdAt: string; test: { id: string; slug: string | null; idea: string | null } | null }[] };
  paused: { count: number; items: { id: string; slug: string; idea: string; stage: string; reason: string | null; since: string }[] };
  uncertain: { count: number; items: Effect[] };
  deskDone: { count: number; items: { id: string; slug: string; idea: string; kind: string; deskScore: number | null; panelScore: number | null; since: string }[] };
}

// ---------- the paths: desk checks, the synthetic panel, ideas from the market, open-source projects ----------

export type LicenseClass = 'permissive' | 'restricted' | 'none';

export interface RepoView {
  id: string;
  full_name: string;
  url: string;
  description: string | null;
  homepage: string | null;
  language: string | null;
  topics: string[];
  stars: number;
  forks: number;
  open_issues: number;
  stars_per_day: number | null;
  license_spdx: string | null;
  license_class: LicenseClass;
  /** What the licence class lets Pivot do, in a sentence. */
  licenseMeaning: string;
  canStart: boolean;
  owner_type: string | null;
  has_commercial_offering: number | null;
  gtm_gap_score: number | null;
  gtm_gap_reason: string | null;
  repo_created_at: string | null;
  pushed_at: string | null;
  status: string;
  fetched_at: string;
}

export interface RepoList {
  repos: (RepoView & { candidate: { id: string; status: string; testId: string | null; testSlug: string | null } | null })[];
  sort: 'growth' | 'gap' | 'stars';
  totals: { indexed: number; byLicense: Record<LicenseClass, number> };
  index: { running: boolean; queued: boolean; nextRunAt: string | null; lastFetchedAt: string | null };
  licenseMeaning: Record<LicenseClass, string>;
}

/** An idea that came from the market: a problem people named in a discovery test, or a project worth selling. */
export interface IdeaView {
  id: string;
  source: 'discovery' | 'repo';
  title: string;
  idea: string;
  /** reply: what a real person wrote. repo: a fact about the project. */
  evidence: { kind: 'reply' | 'repo'; text: string; url: string | null }[];
  score: number | null;
  status: 'new' | 'started' | 'dismissed';
  created_at: string;
  updated_at: string;
  repo: RepoView | null;
  sourceTest: { id: string; slug: string; idea: string; stage: string; status: string } | null;
  test: { id: string; slug: string; idea: string; stage: string; status: string } | null;
}

export interface IdeaList {
  ideas: IdeaView[];
  totals: { new: number; started: number; dismissed: number; bySource: { discovery: number; repo: number } };
}

type Tally3<A extends string> = Record<A, number>;

/** The synthetic panel: made-up members of the customer profile, played by a model. Never market evidence. */
export interface PanelView {
  synthetic: true;
  note: string;
  score: number | null;
  summary: string | null;
  hypothesisVersion: number | null;
  size: number;
  hasPain: Tally3<'yes' | 'somewhat' | 'no'>;
  wouldReply: Tally3<'yes' | 'maybe' | 'no'>;
  angles: { name: string; count: number }[];
  objections: string[];
  responses: {
    id: string;
    seat: number;
    persona: { name: string; title: string | null; company: string | null; context: string | null };
    hasPain: 'yes' | 'somewhat' | 'no';
    currentSolution: string | null;
    wouldReply: 'yes' | 'maybe' | 'no';
    bestAngle: string | null;
    objection: string | null;
    quote: string;
  }[];
}

export interface SourcedClaim {
  claim: string;
  url: string | null;
  sourceTitle: string | null;
  guess: boolean;
}

export type DeskVerdict = 'promising' | 'unclear' | 'shoot_down';

export interface DeskReport {
  available: boolean;
  unavailableReason: string | null;
  finished: boolean;
  verdict: DeskVerdict | null;
  verdictName: string | null;
  reasons: string[];
  desk: { score: number | null; summary: string | null; factors: { factor: string; rating: number; max: number; reason: string }[]; forActiveHypothesis: boolean };
  buyer: { summary: string | null; titles: string[]; industries: string[]; companySizes: string[]; pain: string | null; offer: string | null; notes: SourcedClaim[] } | null;
  competitors: (SourcedClaim & { charges: string | null })[];
  panel: {
    synthetic: true;
    label: string;
    size: number;
    score: number | null;
    summary: string | null;
    hasPain: Tally3<'yes' | 'somewhat' | 'no'>;
    wouldReply: Tally3<'yes' | 'maybe' | 'no'>;
    angles: { angle: string; count: number }[];
    objections: { label: string | null; count: number; example: string | null }[];
    quotes: { text: string; name: string | null; title: string | null; company: string | null; hasPain: string | null; wouldReply: string | null }[];
  } | null;
  marketTest: { successCriteria: string | null; killCriteria: string | null; note: string } | null;
}

export interface SenderProfile {
  name: string;
  role: string;
  company: string;
  /** The owner's own true statements about themselves. Outreach may repeat them as written and add nothing. */
  facts: string[];
}
export interface SenderAnswer {
  profile: SenderProfile | null;
  limits?: { maxFacts: number; maxFactChars: number };
}

export interface Origin {
  kind: 'idea' | 'discovery' | 'repo';
  deskOnly: boolean;
  parent: { id: string; slug: string; idea: string; kind: string } | null;
  candidate: { id: string; title: string; source: 'discovery' | 'repo'; score: number | null } | null;
  repo: RepoView | null;
}

/** Where a batch goes from. shared: the one INSTANTLY_SENDING_ACCOUNT names, allowed by PIVOT_SHARED_SENDER=allow. */
export interface BatchSender {
  email: string;
  domain: string;
  identityId: string | null;
  shared: boolean;
}

/** A test's sending mailbox, or why it has none. */
export interface SendsFrom {
  sender: BatchSender | null;
  status: 'warming' | 'ready' | 'paused' | 'retired' | null;
  warmupScore: number | null;
  dailyLimit: number | null;
  sentToday: number;
  assignedAt: string | null;
  problem: string | null;
  lastRelease: { email: string; domain: string; releasedAt: string; cooldownUntil: string; reason: string } | null;
}

export interface Mailbox {
  id: string;
  email: string;
  domain: string;
  status: 'warming' | 'ready' | 'paused' | 'retired';
  protected: boolean;
  warmupScore: number | null;
  dailyLimit: number;
  providerStatus: string | null;
  pauseReason: string | null;
  lastSyncedAt: string | null;
  notes: string | null;
  sentToday: number;
  heldBy: { testId: string; slug: string; idea: string; status: string; assignedAt: string; assignedBy: string } | null;
  cooldownUntil: string | null;
  unavailable: string | null;
}

export interface MailboxesAnswer {
  mailboxes: Mailbox[];
  rules: { readyWarmupScore: number; cooldownDays: number; sharedSender: 'allow' | 'refuse'; sharedSet: boolean; protectedDomains: string[] };
}

export interface TestDetail {
  test: Test & TestFlags;
  portfolio: {
    deskScore: number | null;
    deskScoreReason: string | null;
    signalScore: number | null;
    signal: SignalExplained;
    takeoffAt: string | null;
    promotedAt: string | null;
    takeoffRule: { minSent: number; bar: number };
    inMarket: boolean;
  };
  job: { status: 'queued' | 'running'; runAt: string; attempts: number; maxAttempts: number; lastError: string | null } | null;
  /** Why the test is not moving right now, in a sentence. Null when concluded. */
  waiting: string | null;
  hypotheses: Hypothesis[];
  notes: ResearchNote[];
  page: { id: string; slug: string; title: string; status: string; url: string; created_at: string } | null;
  prospects: Omit<Prospect, 'raw_json'>[];
  variants: (Variant & { metrics: VariantMetrics | null })[];
  metrics: Counts & { prospects: number; byVariant: VariantMetrics[] };
  messages: (Message & {
    prospect: { id: string; name: string | null; title: string | null; company: string | null; email: string | null } | null;
    variantLabel: string | null;
  })[];
  events: {
    pageViews: number;
    linkClicks: number;
    signups: number;
    recent: { id: string; kind: string; variant_id: string | null; prospect_id: string | null; data: Record<string, unknown> | null; created_at: string }[];
  };
  runs: Run[];
  approvals: (Omit<Approval, 'payload_json'> & { messageCount: number | null; sender: BatchSender | null })[];
  learnings: Learning[];
  effects: Effect[];
  domains: Domain[];
  /** The mailbox this test's email goes from (its own; one test per domain), or why it has none. */
  sendsFrom: SendsFrom;
  /** How the test started and what it came from. */
  origin: Origin;
  /** Projects attached to it: the one being sold (subject) and ones it could build on (foundation). */
  repos: { relation: 'subject' | 'foundation'; reason: string | null; repo: RepoView }[];
  /** The synthetic panel. Null before it ran. */
  panel: PanelView | null;
  /** For a discovery test: the problems people named, filed as ideas. */
  candidates: IdeaView[];
  /** Tests started from this one's ideas. */
  children: { id: string; slug: string; idea: string; stage: string; status: string; desk_score: number | null; signal_score: number | null }[];
  operator: boolean;
}

export interface SystemReport {
  operator: boolean;
  stop: { stopped: boolean; reason: string | null };
  sends: { today: number; cap: number; mode: string; live: boolean };
  spend: { todayUsd: number; totalUsd: number; budgetUsd: number };
  llm: { calls: number; failed: number; costUsd: number; callsToday: number; costTodayUsd: number };
  effects: Record<string, number>;
  uncertain: Effect[];
  queue: { queued: number; due: number; running: number; dead: number; oldestDueSeconds: number } | null;
  deadJobs: { id: string; kind: string; attempts: number; maxAttempts: number; lastError: string | null; finishedAt: string | null; test: { id: string; slug: string | null; idea: string | null } | null }[] | null;
  breakers: { provider: string; open: boolean; openUntil: string | null; recentFailures: number; updatedAt: string }[] | null;
  time: string;
}

export interface BatchMessage {
  id: string;
  subject: string | null;
  body: string;
  status: string;
  channel: string;
  trackedUrl: string;
  recipient: { name: string | null; title: string | null; company: string | null; email: string | null; country: string | null; linkedin_url: string | null } | null;
  variant: { id: string; label: string; angle: string } | null;
}
export type ApprovalDetail = Omit<Approval, 'payload_json'> & {
  test: { id: string; slug: string; idea: string; status: string } | null;
  batch: {
    messages: BatchMessage[];
    variants: { id: string; label: string; angle: string; subject: string; body: string }[];
    page: { id: string; title: string; slug: string; url: string } | null;
    heldCount: number;
    /** The mailbox it was drafted to go from; null when the test had none. */
    sender: BatchSender | null;
    /** What the test holds now. */
    senderNow: string | null;
  } | null;
  playbookChange: { playbook: string; reason: string; before: string; after: string } | null;
};

export interface Status {
  sendMode: 'dry_run' | 'instantly';
  live: boolean;
  /** The reason all sending is stopped, or null when it is not. */
  sendingStopped: string | null;
  limits: { dailySendCap: number; batchSize: number; testBudgetUsd: number; maxCycles: number; signalWindowHours: number; maxInMarket: number; takeoffMinSent: number; takeoffBar: number; maxBulkIdeas: number };
  sentToday: number;
  keys: { anthropic: boolean; exa: boolean; apollo: boolean; instantly: boolean };
  sending: { sendingAccount: boolean; sharedSender: 'allow' | 'refuse'; protectedDomains: number; readyMailboxes: number; postalAddress: boolean; senderName: boolean; missing: string[] };
  auth: 'token' | 'loopback';
  workspace: string;
  /** True when this session may change what every workspace shares: the queue, circuit breakers, the stop switch. */
  operator: boolean;
  pendingApprovals: number;
  /** Ideas from the market that nobody has started or dismissed. */
  newIdeas?: number;
  time: string;
}

export type LearningRow = Learning & { test_slug: string | null; test_idea: string | null };

// ---------- requests ----------

const TOKEN_KEY = 'pivot.dashboardToken';

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}
export function setToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage is unavailable; the token lasts for this page only */
  }
  memoryToken = token;
  listeners.forEach((fn) => fn());
}
let memoryToken = getToken();
const listeners = new Set<() => void>();

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (memoryToken) headers.Authorization = `Bearer ${memoryToken}`;
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch {
    // Only a local dashboard can be fixed by starting the server. Anywhere else the usual cause is a login wall in front of the API.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
    throw new ApiError(
      0,
      local
        ? 'The Pivot server is not answering. Start it with: npm run serve'
        : 'This page loaded but could not reach its own API. If this address sits behind a login (a Vercel preview or team address does), open the public address of the deployment instead.',
    );
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const message = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : `Request failed (${res.status})`;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

export const post = <T,>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body });
export const del = <T,>(path: string) => api<T>(path, { method: 'DELETE' });
export const put = <T,>(path: string, body: unknown) => api<T>(path, { method: 'PUT', body });

/** Fetch a path now and again every few seconds while the tab is visible. Keeps the last good data on error. */
export function usePoll<T>(path: string | null, everyMs = 4000, keep = false): { data: T | null; error: ApiError | null; reload: () => void; loading: boolean } {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [nonce, setNonce] = useState(0);
  const current = useRef(path);

  useEffect(() => {
    current.current = path;
    // With keep, the last page stays on screen until the next one arrives (no flash on every filter change).
    if (!keep) setData(null);
    setLoading(true);
    setError(null);
  }, [path]);

  useEffect(() => {
    if (!path) return;
    let stopped = false;
    let timer: number | undefined;
    const load = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const next = await api<T>(path);
        if (stopped || current.current !== path) return;
        setData(next);
        setLoading(false);
        setError(null);
      } catch (e) {
        if (stopped) return;
        setLoading(false);
        setError(e instanceof ApiError ? e : new ApiError(0, String(e)));
      }
    };
    void load();
    timer = window.setInterval(load, everyMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    const onToken = () => void load();
    document.addEventListener('visibilitychange', onVisible);
    listeners.add(onToken);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      listeners.delete(onToken);
    };
  }, [path, everyMs, nonce, keep]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data, error, reload, loading };
}
