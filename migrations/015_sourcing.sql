-- An exploration runs before a founder chooses which companies to start.
CREATE TABLE explorations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL CHECK(kind IN ('note','population','intent')),
  prompt TEXT NOT NULL,
  budget_usd DOUBLE PRECISION NOT NULL,
  spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  job_id TEXT UNIQUE REFERENCES jobs(id),
  result_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX exploration_owner ON explorations(workspace_id,created_at DESC);

-- Only server-verified evidence travels from an exploration to a company.
CREATE TABLE run_sources (
  test_id TEXT NOT NULL REFERENCES company_runs(test_id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  url TEXT NOT NULL,
  quote TEXT NOT NULL,
  score INTEGER NOT NULL,
  action TEXT NOT NULL,
  published TEXT NOT NULL,
  PRIMARY KEY (test_id, domain)
);
