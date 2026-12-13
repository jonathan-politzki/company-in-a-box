// Self-serve /pay/:token invoices, Stripe Checkout sessions (via effect()), and constant-time HMAC-SHA256 webhooks.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config';
import { all, getTest, insert, newId, now, one, run, tx, update } from '../db';
import { effect } from '../effects';
import { request } from '../http';
import { log } from '../log';
import { escapeHtml } from '../page-template';
import { ensureMiniCompany } from './catalog';

export type InvoiceKind = 'pilot' | 'deposit' | 'subscription' | 'consultation';

export async function createCompanyInvoice(
  testId: string,
  input: {
    title: string;
    description: string;
    amountCents: number;
    currency?: string;
    kind?: InvoiceKind;
    createStripeSession?: boolean;
  },
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const amountCents = Math.round(Number(input.amountCents));
  if (!Number.isFinite(amountCents) || amountCents < 100 || amountCents > 100_000_000) {
    throw new Error('Invoice amount must be between $1.00 and $1,000,000.00.');
  }
  const title = String(input.title ?? '').trim().slice(0, 140);
  if (!title) throw new Error('Invoice title is required.');
  const description = String(input.description ?? '').trim().slice(0, 1000) || bp.tagline;
  const currency = (input.currency?.trim().toLowerCase() || 'usd').slice(0, 8);
  const kind: InvoiceKind = input.kind ?? 'pilot';

  const id = newId('inv');
  const token = randomBytes(20).toString('base64url');
  const payUrl = `${config.publicBaseUrl}/pay/${encodeURIComponent(token)}`;

  await insert('billing_invoices', {
    id,
    workspace_id: bp.workspace_id,
    test_id: testId,
    token,
    title,
    description,
    amount_cents: amountCents,
    currency,
    kind,
    stripe_session_id: null,
    stripe_payment_url: null,
    status: 'pending',
    paid_at: null,
    created_at: now(),
  });

  if (input.createStripeSession && process.env.STRIPE_SECRET_KEY?.trim() && !config.isTest) {
    await attachStripeCheckoutSession(id);
  }

  return { ...(await one<any>('SELECT * FROM billing_invoices WHERE id = ?', id))!, payUrl };
}

/** Create a hosted Stripe Checkout Session for an invoice, wrapped in `effect()` so retries never duplicate sessions. */
export async function attachStripeCheckoutSession(invoiceId: string) {
  const inv = await one<any>('SELECT * FROM billing_invoices WHERE id = ?', invoiceId);
  if (!inv) throw new Error(`No invoice ${invoiceId}`);
  if (inv.stripe_payment_url) return { sessionId: inv.stripe_session_id, url: inv.stripe_payment_url };

  const stripeKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!stripeKey) throw new Error('STRIPE_SECRET_KEY is not configured.');
  const payUrl = `${config.publicBaseUrl}/pay/${encodeURIComponent(inv.token)}`;

  const form = new URLSearchParams({
    mode: inv.kind === 'subscription' ? 'subscription' : 'payment',
    success_url: `${payUrl}?paid=1`,
    cancel_url: payUrl,
    'metadata[pivot_invoice_id]': inv.id,
    'metadata[pivot_test_id]': inv.test_id,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': inv.currency,
    'line_items[0][price_data][unit_amount]': String(inv.amount_cents),
    'line_items[0][price_data][product_data][name]': inv.title,
    'line_items[0][price_data][product_data][description]': inv.description.slice(0, 400),
  });
  if (inv.kind === 'subscription') {
    form.set('line_items[0][price_data][recurring][interval]', 'month');
  }

  const key = `stripe.checkout.create:${inv.id}`;
  const created = await effect(
    { key, kind: 'stripe.checkout.create', provider: 'stripe', testId: inv.test_id, request: { invoiceId: inv.id, amountCents: inv.amount_cents }, repeatable: false },
    () =>
      request<any>('stripe', 'https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stripeKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': key,
        },
        body: form.toString(),
        timeoutMs: 20_000,
        label: 'stripe checkout.sessions.create',
      }),
  );

  await update('billing_invoices', inv.id, {
    stripe_session_id: String(created?.id ?? ''),
    stripe_payment_url: String(created?.url ?? ''),
    status: 'invoiced',
  });
  return { sessionId: String(created?.id ?? ''), url: String(created?.url ?? '') };
}

/** Verify Stripe's `Stripe-Signature: t=...,v1=...` header in constant time with 5-minute replay tolerance. */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  secret = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? '',
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !signatureHeader) return false;
  const parts = signatureHeader.split(',').map((p) => p.trim());
  const tPart = parts.find((p) => p.startsWith('t='))?.slice(2);
  const v1Parts = parts.filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  const ts = Number(tPart);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300 || v1Parts.length === 0) return false;

  const expected = createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  const expBuf = Buffer.from(expected, 'hex');
  return v1Parts.some((sig) => {
    if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
    const buf = Buffer.from(sig, 'hex');
    return buf.length === expBuf.length && timingSafeEqual(buf, expBuf);
  });
}

/**
 * Handle a verified Stripe Checkout webhook event idempotently. An invoice is settled only by money that
 * arrived: the session must say `payment_status: "paid"` and carry the invoice's own amount and currency.
 * A checkout can complete unpaid (a bank debit still clearing); Stripe then sends
 * `checkout.session.async_payment_succeeded` when the money lands, and that event settles it.
 */
export async function ingestStripeWebhookEvent(payload: unknown): Promise<{ settled: boolean; invoiceId: string | null }> {
  if (!payload || typeof payload !== 'object') return { settled: false, invoiceId: null };
  const ev = payload as Record<string, any>;
  if (ev.type !== 'checkout.session.completed' && ev.type !== 'checkout.session.async_payment_succeeded') return { settled: false, invoiceId: null };
  const obj = ev.data?.object ?? {};
  const invoiceId = typeof obj.metadata?.pivot_invoice_id === 'string' ? obj.metadata.pivot_invoice_id : null;
  const sessionId = typeof obj.id === 'string' ? obj.id : null;

  const inv = invoiceId
    ? await one<any>('SELECT * FROM billing_invoices WHERE id = ?', invoiceId)
    : sessionId
      ? await one<any>('SELECT * FROM billing_invoices WHERE stripe_session_id = ?', sessionId)
      : undefined;
  if (!inv) return { settled: false, invoiceId: null };
  if (inv.status === 'paid') return { settled: false, invoiceId: inv.id };

  if (obj.payment_status !== 'paid') return { settled: false, invoiceId: inv.id };
  const refuse = (why: string) => {
    log.warn('billing.settle_refused', { invoiceId: inv.id, why });
    return { settled: false, invoiceId: inv.id as string };
  };
  // The session Pivot created for this invoice, when it created one, is the only session that can settle it.
  if (inv.stripe_session_id && sessionId !== inv.stripe_session_id) return refuse('the event is for a different checkout session than the one created for this invoice');
  if (Number(obj.amount_total) !== Number(inv.amount_cents)) return refuse('the amount paid is not the invoice amount');
  if (String(obj.currency ?? '').toLowerCase() !== String(inv.currency).toLowerCase()) return refuse('the currency paid is not the invoice currency');

  const bp = await one<{ display_name: string }>('SELECT display_name FROM company_blueprints WHERE test_id = ?', inv.test_id);
  const customerEmail = typeof obj.customer_details?.email === 'string' ? obj.customer_details.email.trim().toLowerCase() : null;
  const dollars = `$${(Number(inv.amount_cents) / 100).toFixed(2)}`;

  await tx(async () => {
    const changed = await run("UPDATE billing_invoices SET status = 'paid', paid_at = ? WHERE id = ? AND status <> 'paid'", now(), inv.id);
    if (!changed) return;

    if (customerEmail) {
      await run(
        "UPDATE company_crm_contacts SET warmth = 'customer', deal_value_cents = deal_value_cents + ?, last_touch_at = ?, updated_at = ? WHERE test_id = ? AND dedupe_key = ?",
        inv.amount_cents,
        now(),
        now(),
        inv.test_id,
        customerEmail,
      );
    }

    await insert('above_line_alerts', {
      id: newId('alt'),
      workspace_id: inv.workspace_id,
      test_id: inv.test_id,
      kind: 'payment_paid',
      headline: `REVENUE COLLECTED · ${bp?.display_name || inv.test_id}: ${dollars} (${inv.title})`,
      detail: `Invoice ${inv.id} settled via Stripe Checkout.`,
      delivered_channels_json: JSON.stringify(['dashboard']),
      created_at: now(),
    });
  });

  return { settled: true, invoiceId: inv.id };
}

export async function listCompanyInvoices(testId: string) {
  const rows = await all<any>('SELECT * FROM billing_invoices WHERE test_id = ? ORDER BY created_at DESC', testId);
  const paidCents = rows.filter((r) => r.status === 'paid').reduce((sum, r) => sum + Number(r.amount_cents), 0);
  return {
    paidCents,
    pendingCents: rows.filter((r) => r.status === 'pending' || r.status === 'invoiced').reduce((sum, r) => sum + Number(r.amount_cents), 0),
    invoices: rows.map((r) => ({ ...r, payUrl: `${config.publicBaseUrl}/pay/${encodeURIComponent(r.token)}` })),
  };
}

export async function renderPublicInvoicePage(token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const inv = await one<any>('SELECT * FROM billing_invoices WHERE token = ?', token);
  if (!inv || inv.status === 'void') return null;
  const bp = await one<{ display_name: string }>('SELECT display_name FROM company_blueprints WHERE test_id = ?', inv.test_id);
  const amount = `$${(Number(inv.amount_cents) / 100).toFixed(2)} ${String(inv.currency).toUpperCase()}`;
  const paid = inv.status === 'paid';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(inv.title)} — ${escapeHtml(bp?.display_name || 'Checkout')}</title>
<style>
  *{box-sizing:border-box}body{margin:0;font-family:ui-sans-serif,system-ui,sans-serif;background:#f7f6f2;color:#111318;padding:48px 20px}
  .card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e2e0d8;border-radius:16px;padding:32px}
  .tag{display:inline-block;padding:4px 10px;border-radius:99px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;background:${paid ? '#ecfdf3;color:#067647' : '#f0f4ff;color:#155eef'}}
  h1{margin:14px 0 6px;font-size:24px}.amt{font-size:32px;font-weight:800;margin:16px 0}.desc{color:#525866;line-height:1.55}
  .btn{display:block;width:100%;text-align:center;margin-top:22px;padding:13px 18px;border-radius:9px;background:#111318;color:#fff;text-decoration:none;font-weight:600}
</style>
</head>
<body>
  <main class="card">
    <span class="tag">${paid ? 'Paid · Thank You' : escapeHtml(inv.kind)}</span>
    <h1>${escapeHtml(inv.title)}</h1>
    <div class="amt">${escapeHtml(amount)}</div>
    <p class="desc">${escapeHtml(inv.description)}</p>
    ${
      paid
        ? '<p class="desc">Payment confirmed. Your onboarding & next steps are underway.</p>'
        : inv.stripe_payment_url
          ? `<a class="btn" href="${escapeHtml(inv.stripe_payment_url)}" rel="noopener noreferrer">Continue to Stripe Checkout →</a>`
          : '<p class="desc">Connect STRIPE_SECRET_KEY in CompanyOS to activate 1-click card checkout for this invoice.</p>'
    }
  </main>
</body>
</html>`;
}
