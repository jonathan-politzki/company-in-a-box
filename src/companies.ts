import { z } from 'zod';
import { all, insert, now, one, run, tx } from './db';
import { launchSchema, type CompanyPlan } from './company-plan';
export { launchSchema };
import { enqueue } from './jobs';
import { createTest } from './engine';
import { config } from './config';
import { pageUrl } from './links';
import { calendarReady } from './calendar';
import { jeanConfigProblem } from './tools/jean';
import { studyModeLive } from './studies';
import type { Test } from './types';

export function launchCompanies(workspaceId: string, input: z.infer<typeof launchSchema>) {
  return tx(async () => {
    const ids: string[] = [];
    for (const plan of input.plans) {
      const test = await createTest(plan.idea, { workspaceId, budgetUsd: input.budgetUsd, deskOnly: input.deskOnly });
      const ends_at = new Date(Date.parse(test.created_at) + plan.days * 86400000).toISOString();
      await insert('company_runs', { test_id: test.id, plan_json: JSON.stringify(plan), ends_at });
      await enqueue({ kind: 'company.close', testId: test.id, runAt: ends_at, priority: 1000 });
      ids.push(test.id);
    }
    return ids;
  });
}

export const publishSchema = z.object({
  pageId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  booking: z.string().max(256).regex(/^https:\/\/cal\.com\/(?:[a-zA-Z0-9_-]+\/){1,3}[a-zA-Z0-9_-]+\/?$/),
  eventType: z.string().regex(/^[1-9]\d{0,14}$/),
  checkout: z.string().max(256).regex(/^https:\/\/buy\.stripe\.com\/[a-zA-Z0-9_-]+$/).nullable(),
}).strict();

export async function publish(test: Test, p: z.infer<typeof publishSchema>) {
  // Keep a dedicated event type for the lifetime of the company, including
  // after unpublishing. A delayed cancellation must still reach its owner.
  return run(`UPDATE company_runs SET published_page=?, published_at=?, booking_url=?, event_type=?, checkout_url=?
    WHERE test_id=? AND ends_at > ? AND (event_type IS NULL OR event_type=?)
    AND EXISTS (SELECT 1 FROM pages WHERE id=? AND test_id=? AND status <> 'retired')`,
    p.pageId, now(), p.booking, p.eventType, p.checkout, test.id, now(), p.eventType, p.pageId, test.id);
}

interface Row extends Pick<Test, 'id'|'status'|'stage'|'slug'|'spent_usd'|'budget_usd'|'pause_reason'|'verdict'> {
  plan_json: string; ends_at: string; published_page: string | null; booking_url: string | null;
  event_type: string | null; checkout_url: string | null; page_id: string | null; page_slug: string | null;
  sent: number; positive: number; calls: number; next_call: string | null; study_status: string | null;
  study_job: string | null; real: number; synthetic: number; hypothesis: string | null;
}

export async function companies(workspaceId: string) {
  const rows = await all<Row>(`SELECT t.id,t.slug,t.status,t.stage,t.spent_usd,t.budget_usd,t.pause_reason,t.verdict,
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
    WHERE t.workspace_id=? ORDER BY calls DESC,t.created_at DESC,t.id LIMIT 200`, now(), workspaceId);
  return {
    webhook: config.publicBaseUrl + '/webhooks/cal',
    calendarReady: calendarReady(),
    jeanReady: !jeanConfigProblem(),
    recruitmentLive: studyModeLive(),
    runs: rows.map(({plan_json, published_page, page_slug, ...r}) => ({
      ...r, plan: JSON.parse(plan_json) as CompanyPlan, expired: r.ends_at <= now(),
      live: !!published_page && published_page === r.page_id && r.ends_at > now() && r.status !== 'concluded',
      page: page_slug ? pageUrl(page_slug) : null,
    })),
  };
}
