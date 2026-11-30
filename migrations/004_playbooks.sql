-- Approved changes to playbooks. The files in playbooks/ are the starting
-- text; the newest row here, if any, replaces it. Every process reads the
-- same database, so an approved change reaches every worker, and every
-- earlier version is kept for rollback.
CREATE TABLE playbook_versions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  approval_id TEXT REFERENCES approvals(id),
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_playbook_versions_name ON playbook_versions(name, created_at DESC, id DESC);
