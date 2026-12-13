import { randomBytes } from 'node:crypto';
import { nativeReady } from '../native-calendar';
import { stripeSecret } from '../payments';
import { z } from 'zod';
import type { Source } from './explorations';
import { all, insert, now, newId, run, tx } from '../../core/db';
import { launchSchema, type CompanyPlan } from './company-plan';
export { launchSchema };
import { enqueue } from '../../core/jobs';
import { createTest } from '../../core/engine';
import { config } from '../../core/config';
import { pageUrl } from '../../market/links';
import { calendarReady } from '../calendar';
import { jeanConfigProblem } from '../../tools/jean';
import { studyModeLive } from '../../market/studies';
import type { Test } from '../../core/types';

export function launchCompanies(workspaceId: string, input: z.infer<typeof launchSchema>, verified: Source[][] = []) {
  return tx(async () => {
    const ids: string[] = [];
    for (const [index, plan] of input.plans.entries()) {
      const sources = verified[index] ?? [];
      const test = await createTest(plan.idea, {
        kind: sources.length ? 'population' : 'idea',
        workspaceId,
        budgetUsd: input.budgetUsd,
        deskOnly: input.deskOnly,
      });
      const ends_at = new Date(Date.parse(test.created_at) + plan.days * 86400000).toISOString();
      await insert('company_runs', { test_id: test.id, plan_json: JSON.stringify(plan), ends_at });
      await enqueue({ kind: 'company.close', testId: test.id, runAt: ends_at, priority: 1000 });
      for (const s of sources) {
        await insert('run_sources', { test_id: test.id, ...s });
        await insert('research_notes', {
          id: newId('n'),
          test_id: test.id,
          kind: 'pain',
          claim: s.quote,
          source_url: s.url,
          source_title: s.domain,
          confidence: 'sourced',
          created_at: now(),
        });
      }
      ids.push(test.id);
    }
    return ids;
  });
}

export const publishSchema = z
  .object({
    pageId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    stripeLink: z
      .string()
      .regex(/^plink_[A-Za-z0-9]{1,100}$/)
      .optional(),
    booking: z.literal('google').or(
      z
        .string()
        .max(256)
        .regex(/^https:\/\/cal\.com\/(?:[a-zA-Z0-9_-]+\/){1,3}[a-zA-Z0-9_-]+\/?$/),
    ),
    eventType: z
      .string()
      .regex(/^[1-9]\d{0,14}$/)
      .nullable(),
    checkout: z
      .string()
      .max(256)
      .regex(/^https:\/\/buy\.stripe\.com\/[a-zA-Z0-9_-]+$/)
      .nullable(),
  })
  .strict();

export async function publish(test: Test, p: z.infer<typeof publishSchema>) {
  // Keep a dedicated event type for the lifetime of the company, including
  // after unpublishing. A delayed cancellation must still reach its owner.
  const google = p.booking === 'google';
  if (google !== !p.eventType || (google && !nativeReady()) || (p.stripeLink && !p.checkout)) return 0;
  const binding = p.stripeLink ?? null;
  return run(
    `UPDATE company_runs SET published_page=?, published_at=?,
      booking_url=CASE WHEN ?=1 THEN '/book/'||(SELECT slug FROM pages WHERE id=?) ELSE ? END,
      event_type=?, checkout_url=?, stripe_link=COALESCE(stripe_link,?),pay_token=COALESCE(pay_token,?)
    WHERE test_id=? AND ends_at > ? AND (event_type IS NULL OR event_type=?)
    AND (stripe_link IS NULL OR stripe_link=? OR ?::text IS NULL AND ?::text IS NULL)
    AND EXISTS (SELECT 1 FROM pages WHERE id=? AND test_id=? AND status <> 'retired')`,
    p.pageId,
    now(),
    google,
    p.pageId,
    p.booking,
    p.eventType,
    p.checkout,
    binding,
    randomBytes(20).toString('hex'),
    test.id,
    now(),
    p.eventType,
    binding,
    binding,
    p.checkout,
    p.pageId,
    test.id,
  );
}

interface Row extends Pick<Test, 'id' | 'status' | 'stage' | 'slug' | 'spent_usd' | 'budget_usd' | 'pause_reason' | 'verdict'> {
  stripe_link: string | null;
  viewed: number;
  paid: number;
  gross: number;
  plan_json: string;
  ends_at: string;
  published_page: string | null;
  booking_url: string | null;
  event_type: string | null;
  checkout_url: string | null;
  page_id: string | null;
  page_slug: string | null;
  sent: number;
  positive: number;
  calls: number;
  next_call: string | null;
  study_status: string | null;
  study_job: string | null;
  real: number;
  synthetic: number;
  hypothesis: string | null;
}

export async function companies(workspaceId: string) {
  const rows = await all<Row>(
    `SELECT t.id,t.slug,t.status,t.stage,t.spent_usd,t.budget_usd,t.pause_reason,t.verdict,
    c.stripe_link,
    (SELECT COUNT(*)::int FROM messages WHERE test_id=t.id AND brief_viewed_at IS NOT NULL) AS viewed,
    (SELECT COUNT(*)::int FROM payments_received WHERE test_id=t.id) AS paid,
    (SELECT COALESCE(SUM(amount_cents),0)::float8 FROM payments_received WHERE test_id=t.id AND currency='usd') AS gross,
    c.plan_json,c.ends_at,c.published_page,c.booking_url,c.event_type,c.checkout_url,p.id AS page_id,p.slug AS page_slug,
    (SELECT COUNT(*)::int FROM messages WHERE test_id=t.id AND direction='out' AND status='sent') AS sent,
    (SELECT COUNT(*)::int FROM messages WHERE test_id=t.id AND direction='in' AND classification='positive') AS positive,
    (SELECT COUNT(*)::int FROM company_calls WHERE test_id=t.id AND state='booked') AS calls,
    (SELECT MIN(starts_at) FROM company_calls WHERE test_id=t.id AND state='booked' AND starts_at>=?) AS next_call,
    (SELECT status FROM jobs WHERE test_id=t.id AND kind='company.study' ORDER BY created_at DESC LIMIT 1) AS study_job,
    h.id AS hypothesis, s.status AS study_status,
    (SELECT COUNT(*)::int FROM study_responses WHERE study_id=s.id AND source='real') AS real,
    (SELECT COUNT(*)::int FROM study_responses WHERE study_id=s.id AND source='synthetic') AS synthetic
    FROM company_runs c JOIN tests t ON t.id=c.test_id
    LEFT JOIN LATERAL (SELECT id,slug FROM pages WHERE test_id=t.id AND status<>'retired' ORDER BY created_at DESC LIMIT 1) p ON true
    LEFT JOIN hypotheses h ON h.test_id=t.id AND h.status='active'
    LEFT JOIN studies s ON s.hypothesis_id=h.id
    WHERE t.workspace_id=? ORDER BY calls DESC,gross DESC,t.created_at DESC,t.id LIMIT 200`,
    now(),
    workspaceId,
  );
  return {
    webhook: config.publicBaseUrl + '/webhooks/cal',
    nativeReady: nativeReady(),
    stripeReady: !!stripeSecret(),
    calendarReady: calendarReady(),
    jeanReady: !jeanConfigProblem(),
    recruitmentLive: studyModeLive(),
    runs: rows.map(({ plan_json, published_page, page_slug, ...r }) => ({
      ...r,
      plan: JSON.parse(plan_json) as CompanyPlan,
      expired: r.ends_at <= now(),
      live: !!published_page && published_page === r.page_id && r.ends_at > now() && r.status !== 'concluded',
      page: page_slug ? pageUrl(page_slug) : null,
    })),
  };
}
