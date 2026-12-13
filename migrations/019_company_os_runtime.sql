-- Company in a Box Runtime Primitives:
-- 1. Apprentice onboarding & graduated check-in cadence (daily -> weekly -> monthly + auto-demotion)
-- 2. Peer-to-peer @agent mailbox so specialist channel seats never collide
-- 3. Runtime Tool Forge metadata (isolated zero-secret child-process tools)

ALTER TABLE company_agents ADD COLUMN cadence TEXT NOT NULL DEFAULT 'daily' CHECK (cadence IN ('daily', 'weekly', 'monthly'));
ALTER TABLE company_agents ADD COLUMN owned_channel TEXT;
ALTER TABLE company_agents ADD COLUMN daily_action_cap INTEGER NOT NULL DEFAULT 10;
ALTER TABLE company_agents ADD COLUMN consecutive_errors INTEGER NOT NULL DEFAULT 0;
ALTER TABLE company_agents ADD COLUMN training_playbook_json TEXT NOT NULL DEFAULT '{}';

CREATE TABLE company_agent_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  from_agent_slug TEXT NOT NULL,
  to_agent_slug TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_body TEXT,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'replied')),
  created_at TEXT NOT NULL,
  replied_at TEXT
);
CREATE INDEX idx_agent_msg_inbox ON company_agent_messages(test_id, to_agent_slug, status, created_at DESC);

CREATE TABLE company_forged_tools (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  code_mjs TEXT NOT NULL,
  input_schema_json TEXT NOT NULL DEFAULT '{}',
  last_test_ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (test_id, name)
);
