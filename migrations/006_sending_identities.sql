-- Sending identities: every test sends from its own mailbox, on a domain no
-- other active test uses, so the bounces and complaints one idea earns cannot
-- hurt another idea or the owner's own email. See src/sending/senders.ts.

-- A mailbox Pivot may send from. Pulled from the sending provider by
-- `pivot senders sync`; Pivot never creates one.
CREATE TABLE sending_identities (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id),
  provider TEXT NOT NULL DEFAULT 'instantly',
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email) AND email LIKE '%_@_%'),
  domain TEXT NOT NULL CHECK (domain = lower(domain) AND domain <> ''),
  -- warming: not yet warm enough to send cold email
  -- ready:   the provider says it is active and its warm-up score is high enough
  -- paused:  the provider has it paused or in error, it is on a protected domain, or Pivot paused it (pause_reason)
  -- retired: a person took it out of use for good
  status TEXT NOT NULL DEFAULT 'warming' CHECK (status IN ('warming', 'ready', 'paused', 'retired')),
  daily_limit INTEGER CHECK (daily_limit IS NULL OR daily_limit >= 0),
  warmup_score DOUBLE PRECISION,
  provider_status TEXT,                       -- what the provider said, in words, at the last sync
  -- Set when Pivot itself paused the mailbox (the governor, or a person). A sync never clears it.
  pause_reason TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  notes TEXT
);
CREATE INDEX idx_identities_domain ON sending_identities(domain);
CREATE INDEX idx_identities_ws_status ON sending_identities(workspace_id, status);

-- Which identity a test sends from, while it holds it. A row exists only while
-- the test holds the mailbox; releasing it deletes the row and writes
-- sender_releases. So the unique index on domain is the database's own
-- guarantee that no domain is held by two tests at once.
CREATE TABLE test_senders (
  test_id TEXT PRIMARY KEY REFERENCES tests(id),
  identity_id TEXT NOT NULL REFERENCES sending_identities(id),
  domain TEXT NOT NULL,                       -- the identity's domain, copied so the database can hold it to one test
  assigned_by TEXT NOT NULL DEFAULT 'pivot',  -- pivot | person
  assigned_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_test_senders_one_test_per_domain ON test_senders(domain);
CREATE INDEX idx_test_senders_identity ON test_senders(identity_id);

-- Every hold that ended, and why. A domain a test sent from is not handed to
-- another test until cooldown_until, so a domain one idea burned does not
-- carry the damage straight into the next.
CREATE TABLE sender_releases (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  identity_id TEXT NOT NULL REFERENCES sending_identities(id),
  domain TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  released_at TEXT NOT NULL,
  cooldown_until TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,            -- emails that test sent from it
  reason TEXT NOT NULL
);
CREATE INDEX idx_sender_releases_domain ON sender_releases(domain, cooldown_until);
CREATE INDEX idx_sender_releases_test ON sender_releases(test_id, released_at);
