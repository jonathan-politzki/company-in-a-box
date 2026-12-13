-- Drop anything in: a test can start from more than a sentence. A person may drop a
-- long, unordered note, links to things they saw, or both. Before research, Pivot reads
-- the links and restates the idea in a few sentences (src/market/intake.ts).

-- What the person dropped, exactly as given. NULL when it was already a short idea with no links.
ALTER TABLE tests ADD COLUMN dropped TEXT;
-- What Pivot understood from it (Intake in types.ts). NULL until it has been read.
-- Once set, tests.idea holds the restated idea and `dropped` keeps the original.
ALTER TABLE tests ADD COLUMN intake_json TEXT;
