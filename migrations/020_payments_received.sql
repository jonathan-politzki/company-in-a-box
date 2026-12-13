-- One place to read money that arrived. A payment is recorded in one of two tables, by how it was charged:
-- run_payments (a Stripe Payment Link a person published on a company's page) and billing_invoices (an invoice
-- paid through a Checkout Session). Every reader (metrics, the portfolio, the digest, alerts, an export) reads
-- this view, so no number of "revenue" can leave one of them out. Sums are per currency; a Payment Link is USD.
CREATE VIEW payments_received AS
  SELECT session_id AS ref, test_id, amount_cents::bigint AS amount_cents, 'usd' AS currency, paid_at, 'payment_link' AS source
    FROM run_payments
  UNION ALL
  SELECT id AS ref, test_id, amount_cents::bigint AS amount_cents, lower(currency) AS currency, paid_at, 'invoice' AS source
    FROM billing_invoices WHERE status = 'paid' AND paid_at IS NOT NULL;
