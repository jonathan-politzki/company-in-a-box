// The numbers a test is judged on. One place, so the learn stage, the portfolio and the dashboard agree.

import { all, count, one } from '../core/db';
import type { Variant } from '../core/types';

export interface Counts {
  /** Emails actually sent. Dry runs are not counted here. */
  sent: number;
  dryRun: number;
  /** Replies from people. Bounces, unsubscribes and auto-replies are counted apart. */
  replies: number;
  positive: number;
  neutral: number;
  negative: number;
  unsubscribes: number;
  bounces: number;
  autoReplies: number;
  linkClicks: number;
  pageViews: number;
  signups: number;
  calls: number;
}

export interface VariantMetrics extends Counts {
  variantId: string;
  label: string;
  angle: string;
  subject: string;
}

export interface TestMetrics extends Counts {
  company?: { targetCalls: number; bookedProspects: number; paidSessions: number };
  /** Verified paid payments from payments_received (Stripe Payment Links + settled invoices), regardless of company_runs. */
  paidSessions?: number;
  /** Total verified revenue in cents from payments_received. */
  revenueCents?: number;
  prospects: number;
  byVariant: VariantMetrics[];
}

export const zeroCounts = (): Counts => ({ sent: 0, dryRun: 0, replies: 0, positive: 0, neutral: 0, negative: 0, unsubscribes: 0, bounces: 0, autoReplies: 0, linkClicks: 0, pageViews: 0, signups: 0, calls: 0 });

/** Which count a grouped row adds to: outgoing message status, reply classification, event kind. */
export const COUNT_FIELDS: Record<'out' | 'in' | 'ev', Record<string, keyof Counts>> = {
  out: { sent: 'sent', dry_run: 'dryRun' },
  in: { positive: 'positive', neutral: 'neutral', negative: 'negative', unsubscribe: 'unsubscribes', bounce: 'bounces', auto_reply: 'autoReplies' },
  ev: { link_click: 'linkClicks', page_view: 'pageViews', signup: 'signups' },
};

/** Replies from people: positive, neutral and negative. */
export const countReplies = (c: Counts) => void (c.replies = c.positive + c.neutral + c.negative);

type Row = { key: string | null; variant_id: string | null; n: number };

/** Grouped queries per test, whatever the number of variants. */
export async function testMetrics(testId: string): Promise<TestMetrics> {
  const [variants, out, replies, events, prospects, calls, payments, company] = await Promise.all([
    all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY created_at, label', testId),
    all<Row>("SELECT status AS key, variant_id, COUNT(*)::int AS n FROM messages WHERE test_id = ? AND direction = 'out' GROUP BY status, variant_id", testId),
    // A reply belongs to the variant its sender was sent.
    all<Row>(
      `SELECT r.classification AS key, o.variant_id, COUNT(*)::int AS n
       FROM messages r
       LEFT JOIN LATERAL (
         SELECT variant_id FROM messages o
         WHERE o.test_id = r.test_id AND o.prospect_id = r.prospect_id AND o.direction = 'out' AND o.status = 'sent'
         ORDER BY o.sent_at DESC LIMIT 1
       ) o ON true
       WHERE r.test_id = ? AND r.direction = 'in'
       GROUP BY r.classification, o.variant_id`,
      testId,
    ),
    all<Row>('SELECT kind AS key, variant_id, COUNT(*)::int AS n FROM events WHERE test_id = ? GROUP BY kind, variant_id', testId),
    count('SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ?', testId),
    all<Row>("SELECT 'booked' AS key,variant_id,COUNT(*)::int AS n FROM company_calls WHERE test_id=? AND state='booked' GROUP BY variant_id", testId),
    one<{ paidSessions: number; revenueCents: number }>(
      `SELECT COUNT(*)::int AS "paidSessions", COALESCE(SUM(amount_cents), 0)::int AS "revenueCents"
       FROM payments_received WHERE test_id = ?`,
      testId,
    ),
    one<NonNullable<TestMetrics['company']>>(`SELECT (plan_json::jsonb->>'targetCalls')::int AS "targetCalls",
        (SELECT COUNT(DISTINCT prospect_id)::int FROM company_calls WHERE test_id=? AND state='booked') AS "bookedProspects",
        (SELECT COUNT(*)::int FROM payments_received WHERE test_id=?) AS "paidSessions"
      FROM company_runs WHERE test_id=?`, testId,testId,testId),
  ]);

  const total = zeroCounts();
  const per = new Map<string, Counts>(variants.map((v) => [v.id, zeroCounts()]));
  const add = (rows: Row[], map: Record<string, keyof Counts>) => {
    for (const r of rows) {
      const field = r.key ? map[r.key] : undefined;
      if (!field) continue;
      total[field] += Number(r.n);
      const v = r.variant_id ? per.get(r.variant_id) : undefined;
      if (v) v[field] += Number(r.n);
    }
  };
  add(out, COUNT_FIELDS.out);
  add(replies, COUNT_FIELDS.in);
  add(events, COUNT_FIELDS.ev);
  add(calls, { booked: 'calls' });
  [total, ...per.values()].forEach(countReplies);

  const paidSessions = Number(payments?.paidSessions ?? 0);
  const revenueCents = Number(payments?.revenueCents ?? 0);

  return {
    ...total,
    paidSessions,
    revenueCents,
    ...(company ? {company} : {}),
    prospects,
    byVariant: variants.map((v) => ({ variantId: v.id, label: v.label, angle: v.angle, subject: v.subject, ...per.get(v.id)! })),
  };
}

/** Emails actually sent today (UTC) across all tests. Used for the daily cap. */
export const sentToday = (): Promise<number> =>
  count("SELECT COUNT(*)::int AS n FROM messages WHERE direction = 'out' AND status = 'sent' AND sent_at >= ?", new Date().toISOString().slice(0, 10));
