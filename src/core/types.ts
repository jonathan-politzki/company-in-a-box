// Shared types. Row types mirror the schema in migrations/ column for column.

export type RunnableStage =
  | 'research' // read the space; write research_notes
  | 'hypothesize' // write the active hypothesis (first one, or after a pivot)
  | 'panel' // ask a synthetic panel of the ICP; a fast first read, never market evidence
  | 'screen' // score the idea from the desk, before it may use scarce resources
  | 'page' // build the landing page for the active hypothesis
  | 'prospects' // find people who match the ICP
  | 'outreach' // draft variants and held messages; ask for approval
  | 'send' // send the approved batch (or record a dry run)
  | 'signal' // collect replies and page events until the window closes
  | 'learn'; // read the evidence; keep, sharpen, pivot or kill

/**
 * desk_done: a desk-only check finished; a person promotes it to the market or leaves it.
 * awaiting_capacity: scored, waiting for the allocator to admit it. awaiting_approval: a batch is held for a person.
 */
export type Stage = RunnableStage | 'desk_done' | 'awaiting_capacity' | 'awaiting_approval' | 'concluded';

/**
 * How a test started. idea: a person's idea. discovery: `idea` holds who to ask (a segment); the test asks
 * them what their problems are. repo: an open-source project (tests.repo_id) taken to market as its own company.
 */
export type TestKind = 'population' | 'idea' | 'discovery' | 'repo';

export type TestStatus = 'active' | 'paused' | 'concluded';
export type Verdict = 'pull' | 'no_pull' | 'inconclusive';

export interface Test {
  id: string;
  workspace_id: string;
  kind: TestKind;
  /** 1: stop at desk_done after the desk check. */
  desk_only: number;
  parent_test_id: string | null;
  candidate_id: string | null;
  repo_id: string | null;
  /** The synthetic panel's read, 0-100. Synthetic: never market evidence. */
  panel_score: number | null;
  panel_summary: string | null;
  slug: string;
  /** The idea in a few sentences. When `intake_json` is set, Company in a Box restated it from `dropped`. */
  idea: string;
  /** What the person dropped in, exactly as given, when it was more than a short idea (a long note, links). */
  dropped: string | null;
  /** JSON of Intake: what Company in a Box understood from `dropped`. Null until it has been read. */
  intake_json: string | null;
  status: TestStatus;
  stage: Stage;
  cycle: number;
  verdict: Verdict | null;
  verdict_reason: string | null;
  budget_usd: number;
  spent_usd: number;
  pause_reason: string | null;
  /** 0-100, from desk research, before any outreach. */
  desk_score: number | null;
  desk_score_reason: string | null;
  /** 0-1: the cautious (95% lower bound) rate of positive responses. Null until emails were sent. */
  signal_score: number | null;
  /** When real signal first crossed the takeoff bar. */
  takeoff_at: string | null;
  /** When the allocator admitted it to the market. */
  promoted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** A link the person dropped in with their idea. */
export interface IntakeLink {
  url: string;
  title: string | null;
  /** Whether its text was fetched. When false, nothing below is known about it. */
  read: boolean;
  /** What the page is, from its own text. Null when it was not read. */
  what_it_is: string | null;
  /** Why the person seems to have pointed at it. Company in a Box's reading, not theirs. */
  why_it_matters: string | null;
}

/** What Company in a Box understood from what a person dropped in (tests.intake_json). */
export interface Intake {
  /** Things the person asserted that nothing has checked yet. Research treats them as claims to test. */
  assumptions: string[];
  links: IntakeLink[];
  at: string;
}

/** Who we think the customer is. Specific enough to search for. */
export interface Icp {
  /** Set only at search time from verified first-party sources. */
  domains?: string[];
  /** One sentence a person would say, e.g. "Heads of support at 50-500 person B2B SaaS companies". */
  summary: string;
  titles: string[];
  seniorities: string[]; // e.g. "director", "vp", "c_suite", "founder", "manager"
  industries: string[];
  /** Employee ranges as "min,max", e.g. "51,200". */
  companySizes: string[];
  /** Country names. Default to ["United States"]: outreach to other countries is held. */
  locations: string[];
  keywords: string[];
}

export interface PitchAngle {
  name: string;
  /** The claim this angle makes to the prospect, in one or two sentences. */
  pitch: string;
}

export type HypothesisStatus = 'active' | 'kept' | 'pivoted' | 'killed';

export interface HypothesisRow {
  id: string;
  test_id: string;
  parent_id: string | null;
  version: number;
  status: HypothesisStatus;
  icp_json: string;
  pain: string;
  offer: string;
  angles_json: string;
  success_criteria: string;
  kill_criteria: string;
  rationale: string;
  created_at: string;
}

/** A hypothesis with its JSON columns parsed. */
export interface Hypothesis extends Omit<HypothesisRow, 'icp_json' | 'angles_json'> {
  icp: Icp;
  angles: PitchAngle[];
}

export type NoteKind = 'competitor' | 'trend' | 'pain' | 'technology' | 'buyer' | 'other';

export interface ResearchNote {
  id: string;
  test_id: string;
  hypothesis_id: string | null;
  kind: NoteKind;
  claim: string;
  source_url: string | null;
  source_title: string | null;
  /** Which research line wrote it (market_map, buyers, changes, building_blocks); null for a single-pass note. */
  line?: string | null;
  /** "sourced" only when source_url is a page that was actually read. */
  confidence: 'sourced' | 'guess';
  created_at: string;
}

/** dropped: refused by a guard (not a business address, wrong country, ...). suppressed: asked not to be contacted. */
export type ProspectStatus = 'found' | 'queued' | 'contacted' | 'replied' | 'bounced' | 'unsubscribed' | 'suppressed' | 'dropped';

export interface Prospect {
  id: string;
  test_id: string;
  hypothesis_id: string | null;
  name: string | null;
  first_name: string | null;
  title: string | null;
  company: string | null;
  domain: string | null;
  email: string | null;
  linkedin_url: string | null;
  country: string | null;
  source: string;
  source_id: string | null;
  status: ProspectStatus;
  /** Whether the person fits the customer profile, judged on the provider's facts (src/market/fit.ts). Null: not judged yet. */
  fit?: 'yes' | 'no' | 'unknown' | null;
  fit_reason?: string | null;
  raw_json: string | null;
  created_at: string;
}

export interface Page {
  id: string;
  test_id: string;
  hypothesis_id: string | null;
  slug: string;
  title: string;
  html: string;
  status: 'draft' | 'live' | 'retired';
  created_at: string;
}

export interface Variant {
  id: string;
  test_id: string;
  hypothesis_id: string | null;
  label: string;
  angle: string;
  subject: string;
  body: string;
  status: 'draft' | 'live' | 'retired';
  created_at: string;
}

export type OutStatus = 'held' | 'sent' | 'dry_run' | 'failed' | 'cancelled';
export type ReplyClass = 'positive' | 'neutral' | 'negative' | 'unsubscribe' | 'auto_reply' | 'bounce';

export interface Message {
  id: string;
  test_id: string;
  variant_id: string | null;
  prospect_id: string | null;
  direction: 'out' | 'in';
  channel: string;
  subject: string | null;
  body: string;
  status: OutStatus | 'received';
  classification: ReplyClass | null;
  external_id: string | null;
  error: string | null;
  sent_at: string | null;
  created_at: string;
}

export type EventKind = 'page_view' | 'link_click' | 'signup';

export interface EventRow {
  id: string;
  test_id: string;
  kind: EventKind;
  page_id: string | null;
  variant_id: string | null;
  prospect_id: string | null;
  message_id: string | null;
  data_json: string | null;
  created_at: string;
}

/** spend: money leaves the workspace (e.g. recruiting real people for a study). */
export type ApprovalKind = 'send_batch' | 'playbook_change' | 'spend';

export interface Approval {
  id: string;
  workspace_id: string;
  test_id: string | null;
  kind: ApprovalKind;
  summary: string;
  payload_json: string;
  status: 'pending' | 'approved' | 'rejected';
  note: string | null;
  /** 'person', or the id of the policy that decided. */
  decided_by: string | null;
  created_at: string;
  decided_at: string | null;
}

/** payload_json of a send_batch approval. */
export interface SendBatchPayload {
  messageIds: string[];
  variantIds: string[];
  pageId: string | null;
  /** The mailbox the batch was drafted to go from, as the person saw it when approving. Null: the test had none. */
  sender?: BatchSender | null;
}

/** The mailbox a batch goes from. `shared`: the one INSTANTLY_SENDING_ACCOUNT names, allowed by PIVOT_SHARED_SENDER=allow. */
export interface BatchSender {
  email: string;
  domain: string;
  identityId: string | null;
  shared: boolean;
}

/** payload_json of a playbook_change approval. */
export interface PlaybookChangePayload {
  playbook: string; // file name without .md
  reason: string;
  newContent: string;
  /** The text this change replaced. Set when the change is approved. */
  previousContent?: string;
}

export type LearningTopic = 'icp' | 'sourcing' | 'messaging' | 'page' | 'process' | 'market';

export interface Learning {
  id: string;
  workspace_id: string;
  scope: 'test' | 'global';
  test_id: string | null;
  topic: LearningTopic;
  text: string;
  evidence: string | null;
  created_at: string;
}

export interface Run {
  id: string;
  test_id: string;
  job_id: string | null;
  stage: RunnableStage;
  /** Which attempt of the job this was. */
  attempt: number;
  /** abandoned: the worker lost its lease; another worker ran the stage. */
  status: 'running' | 'ok' | 'failed' | 'abandoned';
  summary: string | null;
  error: string | null;
  log: string;
  cost_usd: number;
  started_at: string;
  ended_at: string | null;
}

/**
 * What a stage is given. A stage may run more than once for the same step (a retry, a crash), so it must
 * be safe to repeat: look for rows it already wrote, and make every outside call through effect() with a key.
 */
export interface StageContext {
  test: Test;
  /** The active hypothesis, or null before the first one is written. */
  hypothesis: Hypothesis | null;
  runId: string;
  /** Append a line to this run's log (shown in the dashboard). */
  log(line: string): void;
  /** Record money spent (LLM tokens, paid API calls). Counts against the test's budget. Await it. */
  addCost(usd: number, label: string): Promise<void>;
  remainingBudgetUsd(): Promise<number>;
}

/** What a stage returns. */
export interface StageResult {
  /** The stage to run next. Return the same stage, with waitUntil, to wait and run again. */
  next: Stage;
  /** One or two plain sentences on what happened, shown in the dashboard. */
  summary: string;
  /** Do not run this test again before this ISO time. */
  waitUntil?: string;
  /** Pause the test and show this reason; a person resumes it. */
  pause?: string;
}

export type StageFn = (ctx: StageContext) => Promise<StageResult>;

/** A made-up member of the ICP, played by a model. */
export interface PanelPersona {
  name: string; // a first name only; never a real person
  title: string;
  company: string; // a kind of company ("a 120-person freight broker"), never a real one
  /** What their week looks like and what they care about, grounded in the research notes. */
  context: string;
}

export interface PanelResponse {
  id: string;
  test_id: string;
  hypothesis_id: string;
  seat: number;
  persona_json: string;
  has_pain: 'yes' | 'somewhat' | 'no';
  current_solution: string | null;
  would_reply: 'yes' | 'maybe' | 'no';
  best_angle: string | null;
  objection: string | null;
  quote: string;
  created_at: string;
}

export type LicenseClass = 'permissive' | 'restricted' | 'none';

export interface Repo {
  id: string;
  full_name: string;
  url: string;
  description: string | null;
  homepage: string | null;
  language: string | null;
  topics_json: string;
  stars: number;
  forks: number;
  open_issues: number;
  stars_per_day: number | null;
  license_spdx: string | null;
  license_class: LicenseClass;
  owner_type: string | null;
  has_commercial_offering: number | null;
  gtm_gap_score: number | null;
  gtm_gap_reason: string | null;
  readme_excerpt: string | null;
  repo_created_at: string | null;
  pushed_at: string | null;
  status: 'indexed' | 'scored' | 'candidate' | 'dismissed';
  first_seen_at: string;
  fetched_at: string;
}

export type IdentityStatus = 'warming' | 'ready' | 'paused' | 'retired';

/** A mailbox Company in a Box may send from (migrations/006). Pulled from the provider; Company in a Box never creates one. */
export interface SendingIdentity {
  id: string;
  workspace_id: string;
  provider: 'instantly';
  email: string;
  domain: string;
  status: IdentityStatus;
  daily_limit: number | null;
  warmup_score: number | null;
  provider_status: string | null;
  /** Set when Company in a Box paused it (the governor, or a person). A sync never clears it. */
  pause_reason: string | null;
  last_synced_at: string | null;
  created_at: string;
  notes: string | null;
}

/** The identity a test holds. One row per test while it holds one; one test per domain. */
export interface TestSender {
  test_id: string;
  identity_id: string;
  domain: string;
  assigned_by: 'pivot' | 'person';
  assigned_at: string;
}

/** A hold that ended. The domain is not handed out again before cooldown_until. */
export interface SenderRelease {
  id: string;
  test_id: string;
  identity_id: string;
  domain: string;
  assigned_at: string;
  released_at: string;
  cooldown_until: string;
  sent: number;
  reason: string;
}

export interface CandidateEvidence {
  /** reply: what a real person wrote to a discovery email. repo: a fact about the project. */
  kind: 'reply' | 'repo';
  /** A short quote or fact. Replies are quoted without the person's name or address. */
  text: string;
  messageId?: string;
  url?: string;
}

export interface IdeaCandidate {
  id: string;
  workspace_id: string;
  source: 'discovery' | 'repo';
  source_test_id: string | null;
  repo_id: string | null;
  dedupe_key: string;
  title: string;
  idea: string;
  evidence_json: string;
  score: number | null;
  status: 'new' | 'started' | 'dismissed';
  test_id: string | null;
  created_at: string;
  updated_at: string;
}
