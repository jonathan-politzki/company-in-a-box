-- The index of useful software, described by what each project can do.
--
--   repos (new columns) : the quality gate's decision, the cheap facts it rests
--                         on, and the maintainers' public profile (the partner route)
--   capability_cards    : one card per admitted project, written by a model from
--                         the README and metadata, with a full-text index
--   capability_embeddings : the card's text as a vector, for search by meaning
--
-- Vectors use pgvector where the server has it (Neon, the embedded database,
-- the pgvector/pgvector images). A plain Postgres without it stores the same
-- numbers as real[] and searches them without an index; src/capabilities/
-- search.ts reads which one this database has.

-- The gate: admitted | refused; NULL while not yet gated (or waiting for its README).
ALTER TABLE repos ADD COLUMN gate_status TEXT;
-- GateDecision in src/capabilities/gate.ts: every check, passed or not, with the reason.
ALTER TABLE repos ADD COLUMN gate_json TEXT;
ALTER TABLE repos ADD COLUMN gated_at TEXT;
-- Contributors GitHub listed, up to a small number: 1 is a single maintainer. NULL when not read.
ALTER TABLE repos ADD COLUMN contributors INTEGER;
-- Where stars_per_day came from: snapshots | stargazers | age.
ALTER TABLE repos ADD COLUMN growth_source TEXT;
-- The search that first found the project (or 'added' by a person).
ALTER TABLE repos ADD COLUMN discovered_via TEXT;
ALTER TABLE repos ADD COLUMN owner_login TEXT;
-- GithubOwner in src/tools/github.ts: the maintainers' public profile, read from GitHub. NULL when not read.
ALTER TABLE repos ADD COLUMN owner_json TEXT;
-- The card the gap score rests on (sha256 of its JSON): a project scored before it had a card, or on an older card, is scored again.
ALTER TABLE repos ADD COLUMN gap_card_hash TEXT;
ALTER TABLE repos ADD COLUMN gap_scored_at TEXT;
CREATE INDEX idx_repos_gate ON repos(gate_status, stars DESC);
CREATE INDEX idx_repos_owner ON repos(owner_login);

CREATE TABLE capability_cards (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id),
  card_json TEXT NOT NULL,                    -- CapabilityCard in src/capabilities/card.ts
  summary TEXT NOT NULL,                      -- what it does, one sentence
  -- The text that is embedded and searched: the card, the description and topics.
  search_text TEXT NOT NULL,
  search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', search_text)) STORED,
  deploy_kinds TEXT NOT NULL DEFAULT ',',     -- ",self_host,cli," so a kind is matched with LIKE '%,kind,%'
  maturity TEXT NOT NULL,                     -- experimental | early | established | mature
  readme_hash TEXT,                           -- sha256 of the README the card was written from
  playbook_hash TEXT,                         -- the capability-card playbook as sent
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_capability_cards_tsv ON capability_cards USING gin(search_tsv);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
    EXECUTE 'CREATE TABLE capability_embeddings (
      repo_id TEXT PRIMARY KEY REFERENCES repos(id),
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      embedding vector(1536) NOT NULL,
      created_at TEXT NOT NULL
    )';
    EXECUTE 'CREATE INDEX idx_capability_embeddings_hnsw ON capability_embeddings USING hnsw (embedding vector_cosine_ops)';
  ELSE
    EXECUTE 'CREATE TABLE capability_embeddings (
      repo_id TEXT PRIMARY KEY REFERENCES repos(id),
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      embedding real[] NOT NULL,
      created_at TEXT NOT NULL
    )';
  END IF;
END $$;
