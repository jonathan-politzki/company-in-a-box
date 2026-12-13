-- The House: Bitter-Lesson-pilled unified company core.
-- Four primitives in code; everything else is an instruction file a model reads and can rewrite:
--   1. house_events       (one append-only log, whole, with real identities)
--   2. house_notes        (cheap reader notes + resident outcome/insight notes)
--   3. house_instructions (versioned reader.md and resident goal files)
--   4. house_runs/traces  (full verbatim tool-call trace of every resident session)

CREATE TABLE IF NOT EXISTS house_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  actor_identity TEXT,
  subject TEXT,
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_house_events_dedup
  ON house_events(test_id, source, external_id);
CREATE INDEX IF NOT EXISTS idx_house_events_unread
  ON house_events(test_id, read_at, occurred_at);
CREATE INDEX IF NOT EXISTS idx_house_events_actor
  ON house_events(test_id, actor_identity, occurred_at);

CREATE TABLE IF NOT EXISTS house_notes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_key TEXT,
  event_id TEXT REFERENCES house_events(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_house_notes_test
  ON house_notes(test_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_house_notes_entity
  ON house_notes(test_id, entity_key, created_at DESC);

CREATE TABLE IF NOT EXISTS house_instructions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  kind TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_house_instructions_slug
  ON house_instructions(test_id, slug);

CREATE TABLE IF NOT EXISTS house_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  goal_slug TEXT NOT NULL,
  model TEXT NOT NULL,
  instruction_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  summary TEXT,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_house_runs_test
  ON house_runs(test_id, started_at DESC);

CREATE TABLE IF NOT EXISTS house_traces (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES house_runs(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_house_traces_run
  ON house_traces(run_id, seq);
