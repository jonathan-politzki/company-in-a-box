-- State the public edge shares between its processes. Nothing here holds a raw
-- network address or an email address: keys are salted hashes.

-- Fixed-window counters (src/core/ratelimit.ts). One row per bucket, key and window.
CREATE TABLE rate_limits (
  bucket TEXT NOT NULL,                       -- what is limited, e.g. signup, webhook
  key TEXT NOT NULL,                          -- sha256 of who is limited
  window_start TEXT NOT NULL,                 -- ISO time the window began
  hits INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,                   -- ISO time the window ends; rows are deleted after it
  PRIMARY KEY (bucket, key, window_start)
);
CREATE INDEX idx_rate_limits_expiry ON rate_limits(expires_at);

-- One random salt per UTC day, shared by every public process, so the same
-- visitor hashes to the same key whichever process serves them. Old days are
-- deleted, after which their visitor keys can no longer be tied to an address.
CREATE TABLE edge_salts (
  day TEXT PRIMARY KEY,                       -- YYYY-MM-DD (UTC)
  salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- "Count this once": a page view per visitor per page per day, a link click
-- per message per day, a sign-up per email per page. The event row and its
-- key are written in one transaction; a second attempt finds the key.
CREATE TABLE event_once (
  key TEXT PRIMARY KEY,                       -- sha256 of what is counted once
  expires_at TEXT                             -- ISO time after which the row may go; null = kept for good
);
CREATE INDEX idx_event_once_expiry ON event_once(expires_at) WHERE expires_at IS NOT NULL;
