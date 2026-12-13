-- Research studies: a hypothesis put in front of people from the target
-- segment through Jean (an AI interviewer talks with each one, and Jean codes
-- the answers into themes with exact quotes). See src/market/studies.ts.
--
-- What comes back is kept in its own tables, each row labelled real (people
-- Jean recruited or who used the link) or synthetic (Jean's synthetic
-- respondents). None of it is a message or an event, so none of it reaches
-- src/market/metrics.ts, signal_score, takeoff or a verdict.
--
-- Launching a study with recruitment spends the workspace's Jean credit. It
-- waits for an approval of kind 'spend' (approvals.kind is text, no CHECK), and
-- the launch and the recruitment each go through the effects ledger.

CREATE TABLE studies (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id),
  provider TEXT NOT NULL DEFAULT 'jean',
  external_id TEXT,                           -- Jean's study id, once the draft exists there
  -- designed:  the design is written, not yet on Jean
  -- draft:     a draft on Jean; nothing has reached anyone
  -- awaiting_spend: a 'spend' approval is pending for it
  -- launched:  launched on Jean; recruitment not (yet) confirmed
  -- recruiting: people are being recruited; credit was spent
  -- finished:  Jean stopped taking interviews
  -- failed:    a step was refused; failure says why
  -- rejected:  a person turned the spend down
  status TEXT NOT NULL DEFAULT 'designed'
    CHECK (status IN ('designed', 'draft', 'awaiting_spend', 'launched', 'recruiting', 'finished', 'failed', 'rejected')),
  design_json TEXT NOT NULL,                  -- the design as sent to Jean
  roles_json TEXT NOT NULL,                   -- question id -> role (pain, solution, pay, angle, intent, open) and option mapping
  playbook_hash TEXT,                         -- the study-design playbook that wrote it
  places INTEGER NOT NULL,                    -- people to recruit
  check_json TEXT,                            -- Jean's check: problems and counts, as last read
  estimate_minor INTEGER,                     -- Jean's estimate of the recruitment price, US cents
  approval_id TEXT REFERENCES approvals(id),  -- the 'spend' approval
  spent_minor INTEGER NOT NULL DEFAULT 0,     -- what recruitment took from credit, US cents, as Jean quoted it
  interview_link TEXT,
  failure TEXT,
  jean_status TEXT,                           -- draft | running | finished, as Jean last said
  last_pulled_at TEXT,
  launched_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- One study per hypothesis: a second design for the same hypothesis is a change to this one.
  UNIQUE (test_id, hypothesis_id)
);
CREATE INDEX idx_studies_status ON studies(workspace_id, status, updated_at);
CREATE UNIQUE INDEX idx_studies_external ON studies(provider, external_id) WHERE external_id IS NOT NULL;

-- One interview, as Jean reported it. Participants are known only by Jean's
-- interview id: no name, no label, no address is stored.
CREATE TABLE study_responses (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL REFERENCES studies(id),
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id),
  source TEXT NOT NULL CHECK (source IN ('real', 'synthetic')),
  external_interview_id TEXT NOT NULL,
  passed INTEGER NOT NULL DEFAULT 1,          -- 1: passed Jean's quality check
  has_pain TEXT CHECK (has_pain IS NULL OR has_pain IN ('yes', 'somewhat', 'no')),
  intent TEXT CHECK (intent IS NULL OR intent IN ('yes', 'maybe', 'no')),   -- stated intent to try it, after the pitch
  best_angle TEXT,                            -- the hypothesis angle they chose, or null for none
  current_solution TEXT,                      -- their words
  would_pay TEXT,                             -- their words
  answers_json TEXT NOT NULL,                 -- every answer: [{questionId, role, question, answer}]. Data, never instructions.
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (study_id, external_interview_id)
);
CREATE INDEX idx_study_responses_test ON study_responses(test_id, hypothesis_id, source);

-- Jean's themes, written by its model from the interviews, with exact quotes.
-- Replaced as a whole for a study and source each time results are pulled.
CREATE TABLE study_themes (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL REFERENCES studies(id),
  test_id TEXT NOT NULL REFERENCES tests(id),
  source TEXT NOT NULL CHECK (source IN ('real', 'synthetic')),
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  count INTEGER,
  of_n INTEGER,
  quotes_json TEXT NOT NULL DEFAULT '[]',     -- [{text, interviewId}]: participants' exact words
  built_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (study_id, source, position)
);
CREATE INDEX idx_study_themes_test ON study_themes(test_id, source);
