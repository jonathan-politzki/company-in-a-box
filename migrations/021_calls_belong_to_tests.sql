-- A booked call belongs to a test, whether or not the test is a timed company run. The old reference to
-- company_runs made the booking page invent a 14-day run just to record a call, and a run blocks live sends until
-- its page is published and ends on a deadline: booking a call could stop a company from sending.
ALTER TABLE company_calls DROP CONSTRAINT company_calls_test_id_fkey;
ALTER TABLE company_calls ADD CONSTRAINT company_calls_test_id_fkey FOREIGN KEY (test_id) REFERENCES tests(id) ON DELETE CASCADE;
