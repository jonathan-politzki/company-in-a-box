-- A portable plan is separate from the local permissions and execution history.
CREATE TABLE company_runs (
  test_id TEXT PRIMARY KEY REFERENCES tests(id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  published_page TEXT REFERENCES pages(id) ON DELETE SET NULL,
  published_at TEXT,
  booking_url TEXT,
  event_type TEXT UNIQUE,
  checkout_url TEXT
);
CREATE INDEX company_deadline ON company_runs(ends_at);

-- A signed calendar event can arrive several times or out of sequence.
-- Keep tombstones, but never keep the payload, attendee email or meeting link.
CREATE TABLE company_calls (
  uid TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES company_runs(test_id) ON DELETE CASCADE,
  variant_id TEXT REFERENCES variants(id) ON DELETE SET NULL,
  starts_at TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('booked','cancelled','moved'))
);
CREATE INDEX company_calls_test ON company_calls(test_id, state, starts_at);

CREATE UNIQUE INDEX company_study_job ON jobs(test_id)
  WHERE kind='company.study' AND status IN ('queued','running');
