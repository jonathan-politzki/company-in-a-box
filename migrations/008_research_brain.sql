-- Research as a team, and a view across tests.
--
-- Research for a test runs as several focused lines (who sells what, who has
-- the pain, what changed, what to build on), each its own agent with its own
-- share of the budget. A synthesis step then writes one research brief per
-- pass: the facts, the gaps, the contradictions between lines and two or three
-- candidate customer segments with the evidence for each. The hypothesis
-- chooses its customer from that brief.
--
-- The portfolio brain reads every test and writes a memo plus structured
-- insights. Real market evidence, desk research and synthetic panel results
-- are kept apart in everything it writes (portfolio_insights.basis).

-- Which research line wrote a note. NULL: a single-pass note (a repo study, or research before 008).
ALTER TABLE research_notes ADD COLUMN line TEXT;
CREATE INDEX idx_notes_test_line ON research_notes(test_id, line);

-- One row per line per research pass, written in the transaction that writes
-- the line's notes. A pass is a hypothesis id, or 'first' before the first
-- hypothesis. A rerun skips every line that has a row here.
CREATE TABLE research_lines (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  pass_key TEXT NOT NULL,                     -- hypothesis id, or 'first'
  line TEXT NOT NULL,                         -- market_map | buyers | changes | building_blocks | general
  status TEXT NOT NULL,                       -- done | skipped (no budget share left)
  summary TEXT,
  notes_written INTEGER NOT NULL DEFAULT 0,
  sourced INTEGER NOT NULL DEFAULT 0,
  pages_read INTEGER NOT NULL DEFAULT 0,
  budget_usd DOUBLE PRECISION NOT NULL DEFAULT 0,   -- the share this line was given
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,     -- what it spent
  stopped_reason TEXT,                        -- why tool use ended early, when it did
  created_at TEXT NOT NULL,
  UNIQUE (test_id, pass_key, line)
);

-- The synthesis of one pass. Every fact and segment cites notes by id
-- (research_notes.id) inside brief_json; ResearchBrief in src/research/brief.ts.
CREATE TABLE research_briefs (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT REFERENCES hypotheses(id),
  pass_key TEXT NOT NULL,
  brief_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, pass_key)
);

-- One memo per run of the portfolio brain that found something changed.
-- fingerprint: sha256 of what the brain read, so an unchanged portfolio is not read twice.
CREATE TABLE portfolio_memos (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  fingerprint TEXT NOT NULL,
  memo TEXT NOT NULL,                         -- plain text, real / desk / synthetic in separate sections
  tests_read INTEGER NOT NULL DEFAULT 0,
  tests_with_real_evidence INTEGER NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, fingerprint)
);
CREATE INDEX idx_memos_ws ON portfolio_memos(workspace_id, created_at DESC);

-- What the brain found across tests. basis says what kind of evidence it rests on:
--   real      what real people did (emails sent, replies, sign-ups); numbers written by code
--   desk      research notes, briefs, hypotheses and desk scores; no market evidence
--   synthetic the synthetic panel; never market evidence
CREATE TABLE portfolio_insights (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  memo_id TEXT NOT NULL REFERENCES portfolio_memos(id),
  kind TEXT NOT NULL,                         -- segment | competitor | angle | duplicate | next_test
  basis TEXT NOT NULL CHECK (basis IN ('real', 'desk', 'synthetic')),
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  numbers TEXT,                               -- basis real: the counted numbers of each test it cites, written by code
  candidate_id TEXT REFERENCES idea_candidates(id),   -- kind next_test: the idea candidate filed for it, if any
  created_at TEXT NOT NULL
);
CREATE INDEX idx_insights_memo ON portfolio_insights(memo_id);

-- Which tests an insight came from.
CREATE TABLE portfolio_insight_tests (
  insight_id TEXT NOT NULL REFERENCES portfolio_insights(id),
  test_id TEXT NOT NULL REFERENCES tests(id),
  PRIMARY KEY (insight_id, test_id)
);
CREATE INDEX idx_insight_tests_test ON portfolio_insight_tests(test_id);
