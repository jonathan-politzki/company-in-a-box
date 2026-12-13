-- Keep the local lead ID to count unique converters without storing calendar addresses.
ALTER TABLE company_calls ADD COLUMN prospect_id TEXT REFERENCES prospects(id) ON DELETE SET NULL;
CREATE INDEX company_calls_lead ON company_calls(test_id,prospect_id) WHERE state='booked';
