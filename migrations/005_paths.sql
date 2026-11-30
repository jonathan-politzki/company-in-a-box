-- Three more ways a test can start, and a faster first answer.
--   kind 'idea'      : a person's idea (the original path)
--   kind 'discovery' : no idea yet; ask a segment of people what their problems are
--   kind 'repo'      : an open-source project, taken to market as its own company

ALTER TABLE tests ADD COLUMN kind TEXT NOT NULL DEFAULT 'idea';
-- 1: stop after the desk check (research, hypothesis, synthetic panel, score). A person promotes it to the market.
ALTER TABLE tests ADD COLUMN desk_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tests ADD COLUMN parent_test_id TEXT REFERENCES tests(id);   -- the discovery test this idea came out of
ALTER TABLE tests ADD COLUMN candidate_id TEXT;                          -- the idea candidate it was started from
ALTER TABLE tests ADD COLUMN repo_id TEXT;                               -- kind 'repo': the project being sold
-- The synthetic panel's read, 0-100. Synthetic: never market evidence, never part of signal_score.
ALTER TABLE tests ADD COLUMN panel_score DOUBLE PRECISION;
ALTER TABLE tests ADD COLUMN panel_summary TEXT;
CREATE INDEX idx_tests_kind ON tests(workspace_id, kind);
CREATE INDEX idx_tests_parent ON tests(parent_test_id);

-- One made-up member of the ICP and what they said about the hypothesis.
-- Played by a model. Kept apart from everything real people said.
CREATE TABLE panel_responses (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id),
  seat INTEGER NOT NULL,                      -- 0..n-1; one row per seat per hypothesis
  persona_json TEXT NOT NULL,                 -- PanelPersona in types.ts
  has_pain TEXT NOT NULL,                     -- yes | somewhat | no
  current_solution TEXT,                      -- what they use today, in their words
  would_reply TEXT NOT NULL,                  -- yes | maybe | no : to a cold email with this pitch
  best_angle TEXT,                            -- the pitch angle that landed best, if any
  objection TEXT,                             -- their main objection
  quote TEXT NOT NULL,                        -- a sentence in their voice
  created_at TEXT NOT NULL,
  UNIQUE (test_id, hypothesis_id, seat)
);

-- Open-source projects Pivot knows about.
CREATE TABLE repos (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL UNIQUE,             -- owner/name, lower case
  url TEXT NOT NULL,
  description TEXT,
  homepage TEXT,
  language TEXT,
  topics_json TEXT NOT NULL DEFAULT '[]',
  stars INTEGER NOT NULL DEFAULT 0,
  forks INTEGER NOT NULL DEFAULT 0,
  open_issues INTEGER NOT NULL DEFAULT 0,
  stars_per_day DOUBLE PRECISION,             -- recent growth, from snapshots when there are two, else from age
  license_spdx TEXT,                          -- as GitHub reports it; null when none
  -- permissive: may be sold as a product or service (MIT, Apache-2.0, BSD, ISC ...)
  -- restricted: copyleft or source-available; needs a person's judgement (GPL, AGPL, BUSL, SSPL ...)
  -- none: no licence, so no right to use it at all
  license_class TEXT NOT NULL DEFAULT 'none',
  owner_type TEXT,                            -- User | Organization
  has_commercial_offering INTEGER,            -- 1 when the project already sells something (pricing page, cloud, company)
  gtm_gap_score DOUBLE PRECISION,             -- 0-100: strong product pull, weak go-to-market
  gtm_gap_reason TEXT,
  readme_excerpt TEXT,
  repo_created_at TEXT,
  pushed_at TEXT,
  status TEXT NOT NULL DEFAULT 'indexed',     -- indexed | scored | candidate | dismissed
  first_seen_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX idx_repos_gap ON repos(gtm_gap_score DESC NULLS LAST);
CREATE INDEX idx_repos_growth ON repos(stars_per_day DESC NULLS LAST);

CREATE TABLE repo_snapshots (
  repo_id TEXT NOT NULL REFERENCES repos(id),
  day TEXT NOT NULL,                          -- YYYY-MM-DD
  stars INTEGER NOT NULL,
  forks INTEGER NOT NULL,
  PRIMARY KEY (repo_id, day)
);

-- A project attached to a test: the thing being sold (subject), or something
-- an idea could be built on by forking (foundation).
CREATE TABLE test_repos (
  test_id TEXT NOT NULL REFERENCES tests(id),
  repo_id TEXT NOT NULL REFERENCES repos(id),
  relation TEXT NOT NULL,                     -- subject | foundation
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (test_id, repo_id, relation)
);

-- Ideas that came from the market instead of from a person: problems people
-- described in a discovery test, or a project worth taking to market.
-- A person (or, later, a policy) starts a test from one.
CREATE TABLE idea_candidates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  source TEXT NOT NULL,                       -- discovery | repo
  source_test_id TEXT REFERENCES tests(id),   -- the discovery test
  repo_id TEXT REFERENCES repos(id),
  dedupe_key TEXT NOT NULL,                   -- one candidate per problem per discovery test, or per repo
  title TEXT NOT NULL,
  idea TEXT NOT NULL,                         -- the idea as it would be dropped into Pivot
  evidence_json TEXT NOT NULL DEFAULT '[]',   -- CandidateEvidence[]: what it rests on
  score DOUBLE PRECISION,                     -- 0-100, how strong the evidence is
  status TEXT NOT NULL DEFAULT 'new',         -- new | started | dismissed
  test_id TEXT REFERENCES tests(id),          -- the test started from it
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, source, dedupe_key)
);
CREATE INDEX idx_candidates_status ON idea_candidates(workspace_id, status, score DESC NULLS LAST);
