import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { insertIfAbsent, one, now } from '../core/db';
import { settleInvoice } from './billing';

/** The signing secret of the one Stripe webhook (/webhooks/stripe). PIVOT_STRIPE_WEBHOOK_SECRET is its older name, still read. */
export const stripeSecret = () => process.env.STRIPE_WEBHOOK_SECRET?.trim() || process.env.PIVOT_STRIPE_WEBHOOK_SECRET?.trim() || '';
export function signedByStripe(raw: string, header: string, at = Date.now()) {
  const parts = header.split(',');
  const t = parts.find((p) => p.startsWith('t='))?.slice(2);
  if (!t || !/^\d{10}$/.test(t) || Math.abs(at - Number(t) * 1000) > 300000 || !stripeSecret()) return false;
  const mac = createHmac('sha256', stripeSecret())
    .update(t + '.' + raw)
    .digest();
  return parts.some((v) => /^v1=[0-9a-f]{64}$/i.test(v) && timingSafeEqual(mac, Buffer.from(v.slice(3), 'hex')));
}
const paid = z.object({
  type: z.enum(['checkout.session.completed', 'checkout.session.async_payment_succeeded']),
  livemode: z.literal(true),
  created: z.number().int().positive().max(9999999999),
  data: z.object({
    object: z.object({
      id: z.string().regex(/^cs_live_[a-zA-Z0-9]+$/),
      payment_link: z.string().regex(/^plink_[a-zA-Z0-9]+$/),
      payment_status: z.literal('paid'),
      currency: z.literal('usd'),
      amount_total: z.number().int().positive().safe(),
    }),
  }),
});
export async function recordPayment(input: unknown) {
  const event = paid.safeParse(input);
  if (!event.success) return false;
  const session = event.data.data.object;
  const at = new Date(event.data.created * 1000).toISOString();
  const run = await one<{ test_id: string }>(
    'SELECT test_id FROM company_runs c JOIN tests t ON t.id=c.test_id WHERE stripe_link=? AND t.created_at<=? AND ends_at>?',
    session.payment_link,
    at,
    at,
  );
  if (!run) return false;
  return insertIfAbsent('run_payments', { test_id: run.test_id, session_id: session.id, amount_cents: session.amount_total, paid_at: at });
}
/**
 * Everything a verified Stripe event can mean here, in one place: a payment through a published Payment Link
 * (run_payments) or a paid invoice (billing_invoices). An event is one or the other, never both: a Payment Link
 * session carries `payment_link`, an invoice session carries the invoice id Company in a Box put in its metadata.
 */
export async function ingestStripeEvent(input: unknown): Promise<void> {
  if (await recordPayment(input)) return;
  await settleInvoice(input);
}
export async function paymentUrl(token: string) {
  if (!/^[a-f0-9]{40}$/.test(token)) return null;
  const row = await one<{ checkout_url: string | null }>(
    `SELECT checkout_url FROM company_runs c JOIN tests t ON t.id=c.test_id
 JOIN pages p ON p.id=c.published_page WHERE c.pay_token=? AND c.ends_at>? AND t.status<>'concluded' AND p.status<>'retired'`,
    token,
    now(),
  );
  return row?.checkout_url ?? null;
}
