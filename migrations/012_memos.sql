-- The decision memo: what a person reads instead of a score. For one hypothesis, the questions
-- anyone must answer before putting time into an idea (is the problem real, who has it, what
-- exists, can it be built, how would it win, do the numbers work, how big can it get), each with
-- the answer, the notes it rests on and what is still open, then a recommendation (src/market/memo.ts).

CREATE TABLE memos (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id),
  hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id),
  kind TEXT NOT NULL,                         -- 'desk': written from research, before anyone was contacted
  memo_json TEXT NOT NULL,                    -- Memo in src/market/memo.ts
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, hypothesis_id, kind)
);
