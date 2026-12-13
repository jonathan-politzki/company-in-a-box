-- Does this person fit the customer profile? A people search matches titles and tags; it does not
-- know the hypothesis. After a search, each person is judged against the profile on the facts the
-- provider returned (src/market/fit.ts), so that a test measures the idea and not the list.

-- yes | no | unknown. NULL: not judged yet. A 'no' is also set to status 'dropped'.
ALTER TABLE prospects ADD COLUMN fit TEXT;
-- One sentence naming the fact the judgement rests on.
ALTER TABLE prospects ADD COLUMN fit_reason TEXT;
