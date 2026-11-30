-- Pivot schema, Postgres. Ids are short text ids. Times are ISO 8601 UTC text
-- (sortable, identical in every driver). Columns ending in _json hold JSON text.
-- Tenancy: a workspace owns tests; every other row belongs to a test, or
-- carries workspace_id itself.

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO workspaces (id, name, created_at) VALUES ('ws_default', 'Default', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  token_hash TEXT NOT NULL UNIQUE,            -- sha256 of the token; the token itself is never stored
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE tests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  slug TEXT NOT NULL,
  idea TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',      -- active | paused | concluded
  stage TEXT NOT NULL DEFAULT 'research',     -- see Stage in types.ts
  cycle INTEGER NOT NULL DEFAULT 0,
  verdict TEXT,                               -- pull | no_pull | inconclusive
  verdict_reason TEXT,
  budget_usd DOUBLE PRECISION NOT NULL,
  spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  pause_reason TEXT,
  -- Portfolio: which tests deserve scarce resources (send slots, money, your attention).
  desk_score DOUBLE PRECISION,                -- 0-100, from desk research, before any outreach
  desk_score_reason TEXT,
  signal_score DOUBLE PRECISION,              -- 0-1, from real responses; null until emails were sent
  takeoff_at TEXT,                            -- when real signal first crossed the takeoff bar
  promoted_at TEXT,                           -- when the allocator let it into the market
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, slug)
);
CREATE INDEX idx_tests_ws_status ON tests(workspace_id, status, stage);
CREATE INDEX idx_tests_capacity ON tests(stage, status, desk_score DESC) WHERE stage = 'awaiting_capacity';

CREATE TABLE hypotheses (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  parent_id TEXT REFERENCES hypotheses(id),
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',      -- active | kept | pivoted | killed
  icp_json TEXT NOT NULL,
  pain TEXT NOT NULL,
  offer TEXT NOT NULL,
  angles_json TEXT NOT NULL,
  success_criteria TEXT NOT NULL,
  kill_criteria TEXT NOT NULL,
  rationale TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, version)
);
-- At most one active hypothesis per test, enforced by the database.
CREATE UNIQUE INDEX idx_hyp_one_active ON hypotheses(test_id) WHERE status = 'active';

CREATE TABLE research_notes (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT REFERENCES hypotheses(id),
  kind TEXT NOT NULL,
  claim TEXT NOT NULL,
  source_url TEXT,
  source_title TEXT,
  confidence TEXT NOT NULL,                   -- sourced | guess
  created_at TEXT NOT NULL
);
CREATE INDEX idx_notes_test ON research_notes(test_id);

CREATE TABLE prospects (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT REFERENCES hypotheses(id),
  name TEXT,
  first_name TEXT,
  title TEXT,
  company TEXT,
  domain TEXT,
  email TEXT,
  linkedin_url TEXT,
  country TEXT,
  source TEXT NOT NULL,
  source_id TEXT,
  status TEXT NOT NULL DEFAULT 'found',
  raw_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, source, source_id)
);
CREATE INDEX idx_prospects_test ON prospects(test_id, status);
CREATE INDEX idx_prospects_email ON prospects(lower(email));

CREATE TABLE pages (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT REFERENCES hypotheses(id),
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',       -- draft | live | retired
  created_at TEXT NOT NULL
);
CREATE INDEX idx_pages_test ON pages(test_id);

-- A hostname attached to a test. Graduation gives a test its own domain.
CREATE TABLE domains (
  hostname TEXT PRIMARY KEY,                  -- lower case, no port
  test_id TEXT NOT NULL REFERENCES tests(id),
  status TEXT NOT NULL DEFAULT 'pending',     -- pending | active
  created_at TEXT NOT NULL
);

CREATE TABLE variants (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT REFERENCES hypotheses(id),
  label TEXT NOT NULL,
  angle TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',       -- draft | live | retired
  created_at TEXT NOT NULL
);
CREATE INDEX idx_variants_test ON variants(test_id);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  variant_id TEXT REFERENCES variants(id),
  prospect_id TEXT REFERENCES prospects(id),
  direction TEXT NOT NULL,                    -- out | in
  channel TEXT NOT NULL DEFAULT 'email',
  subject TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL,                       -- out: held | sent | dry_run | failed | cancelled ; in: received
  classification TEXT,
  external_id TEXT,
  error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_messages_test ON messages(test_id, direction, status);
CREATE INDEX idx_messages_sent_at ON messages(sent_at) WHERE direction = 'out' AND status = 'sent';
-- A reply is stored once, however many times it is fetched or delivered by webhook.
CREATE UNIQUE INDEX idx_messages_reply_once ON messages(test_id, external_id) WHERE direction = 'in' AND external_id IS NOT NULL;
-- A prospect gets at most one outbound message that is waiting or sent, per test.
CREATE UNIQUE INDEX idx_messages_one_live_out ON messages(test_id, prospect_id) WHERE direction = 'out' AND status IN ('held', 'sent');

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  kind TEXT NOT NULL,                         -- page_view | link_click | signup
  page_id TEXT REFERENCES pages(id),
  variant_id TEXT REFERENCES variants(id),
  prospect_id TEXT REFERENCES prospects(id),
  message_id TEXT REFERENCES messages(id),
  data_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_events_test ON events(test_id, kind);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  test_id TEXT REFERENCES tests(id),
  kind TEXT NOT NULL,                         -- send_batch | playbook_change
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending | approved | rejected
  note TEXT,
  decided_by TEXT,                            -- 'person' or the id of the policy that decided
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX idx_approvals_pending ON approvals(workspace_id, status, created_at);
CREATE INDEX idx_approvals_test ON approvals(test_id, kind, created_at);

CREATE TABLE learnings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  scope TEXT NOT NULL,                        -- test | global
  test_id TEXT REFERENCES tests(id),
  topic TEXT NOT NULL,
  text TEXT NOT NULL,
  evidence TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_learnings_scope ON learnings(workspace_id, scope, topic, created_at);

-- Addresses that must never be contacted again from this workspace.
CREATE TABLE suppression (
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  email TEXT NOT NULL,                        -- lower case
  reason TEXT NOT NULL,                       -- unsubscribe | bounce | replied | manual
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, email)
);

-- ---------------------------------------------------------------------------
-- Execution

-- The durable queue. A worker claims a job by taking a lease; if the worker
-- dies, the lease runs out and another worker takes the job.
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                         -- stage | system.<name>
  test_id TEXT REFERENCES tests(id),
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',      -- queued | running | done | dead | cancelled
  priority DOUBLE PRECISION NOT NULL DEFAULT 0,
  run_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  locked_by TEXT,
  locked_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_jobs_claim ON jobs(status, run_at, priority DESC);
-- A test has at most one stage job waiting or running: stages of one test never overlap.
CREATE UNIQUE INDEX idx_jobs_one_open_per_test ON jobs(test_id) WHERE kind = 'stage' AND status IN ('queued', 'running');
-- A system job of a given kind is queued at most once.
CREATE UNIQUE INDEX idx_jobs_one_open_system ON jobs(kind) WHERE test_id IS NULL AND status IN ('queued', 'running');

-- One row per attempt at a stage: what ran, what it said, what it cost.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  job_id TEXT REFERENCES jobs(id),
  stage TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,                       -- running | ok | failed | abandoned
  summary TEXT,
  error TEXT,
  log TEXT NOT NULL DEFAULT '',
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX idx_runs_test ON runs(test_id, started_at);

-- The ledger of everything Pivot does to the outside world. A row is written
-- before the call with a key that names the action; a retry with the same key
-- returns the recorded result instead of acting twice.
CREATE TABLE effects (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,                         -- e.g. apollo.reveal, instantly.campaign.create
  provider TEXT NOT NULL,
  test_id TEXT REFERENCES tests(id),
  run_id TEXT REFERENCES runs(id),
  status TEXT NOT NULL,                       -- pending | done | failed | uncertain
  request_json TEXT,
  response_json TEXT,
  error TEXT,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_effects_test ON effects(test_id, created_at);
CREATE INDEX idx_effects_status ON effects(status) WHERE status IN ('pending', 'uncertain');

-- Every model call, with the version of the playbook that drove it, so a
-- change to a playbook can be judged by what happened afterwards.
CREATE TABLE llm_calls (
  id TEXT PRIMARY KEY,
  test_id TEXT REFERENCES tests(id),
  run_id TEXT REFERENCES runs(id),
  playbook TEXT NOT NULL,
  playbook_hash TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_llm_calls_test ON llm_calls(test_id, created_at);
CREATE INDEX idx_llm_calls_playbook ON llm_calls(playbook, playbook_hash);

-- Circuit breakers and rate limits per provider, shared by every worker.
CREATE TABLE provider_state (
  provider TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at TEXT,
  open_until TEXT,                            -- while set and in the future, calls are refused
  updated_at TEXT NOT NULL
);
