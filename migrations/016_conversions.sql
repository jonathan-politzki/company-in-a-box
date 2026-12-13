ALTER TABLE company_runs ADD COLUMN stripe_link TEXT UNIQUE;
ALTER TABLE company_runs ADD COLUMN pay_token TEXT UNIQUE;
CREATE TABLE run_payments (
  session_id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES company_runs(test_id) ON DELETE CASCADE,
  amount_cents BIGINT NOT NULL CHECK(amount_cents > 0),
  paid_at TEXT NOT NULL
);
CREATE INDEX run_payments_test ON run_payments(test_id);
CREATE TABLE calendar_holds (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES company_runs(test_id) ON DELETE CASCADE,
  starts_at TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
