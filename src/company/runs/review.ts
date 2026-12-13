import { all, isSuppressed, now, one } from '../../core/db';
import { config } from '../../core/config';
import { suggestTimes } from '../native-calendar';

interface Identity {
  test_id: string;
  name: string;
  organization: string | null;
  role: string | null;
  contact: string | null;
}
interface Call extends Identity {
  starts_at: string;
  source: string | null;
  quote: string | null;
  action: string | null;
  angle: string | null;
  reply: string | null;
}
interface Reply extends Identity {
  id: string;
  body: string;
  created_at: string;
  classification: string;
}
interface Payment {
  test_id: string;
  name: string;
  paid_at: string;
  cents: number;
}
const identity = `c.test_id,c.plan_json::jsonb->>'name' AS name,p.company AS organization,p.title AS role,p.name AS contact`;

export async function review(workspace: string, at = Date.now()) {
  const since = new Date(at - 7 * 86400000).toISOString();
  const [calls, replies, payments] = await Promise.all([
    all<Call>(
      `SELECT ${identity},b.starts_at,s.url AS source,s.quote,s.action,v.angle,
    (SELECT left(m.body,800) FROM messages m WHERE m.test_id=t.id AND m.prospect_id=p.id AND m.direction='in'
      AND m.classification IN ('positive','neutral','negative') ORDER BY m.created_at DESC LIMIT 1) AS reply
    FROM company_calls b JOIN company_runs c ON c.test_id=b.test_id JOIN tests t ON t.id=c.test_id
    LEFT JOIN prospects p ON p.test_id=t.id AND p.id=b.prospect_id
    LEFT JOIN variants v ON v.test_id=t.id AND v.id=b.variant_id
    LEFT JOIN run_sources s ON s.test_id=t.id AND s.domain=regexp_replace(lower(p.domain),'^www[.]','')
    WHERE t.workspace_id=? AND b.state='booked' AND b.starts_at>=? ORDER BY b.starts_at LIMIT 40`,
      workspace,
      new Date(at).toISOString(),
    ),
    all<Reply>(
      `SELECT ${identity},m.id,left(m.body,1800) AS body,m.created_at,m.classification
    FROM messages m JOIN company_runs c ON c.test_id=m.test_id JOIN tests t ON t.id=c.test_id
    LEFT JOIN prospects p ON p.id=m.prospect_id AND p.test_id=t.id
    WHERE t.workspace_id=? AND m.direction='in' AND m.classification IN ('positive','neutral','negative') AND m.created_at>=?
    ORDER BY m.created_at DESC LIMIT 40`,
      workspace,
      since,
    ),
    all<Payment>(
      `SELECT c.test_id,c.plan_json::jsonb->>'name' AS name,b.paid_at,b.amount_cents::float8 AS cents
    FROM payments_received b JOIN company_runs c ON c.test_id=b.test_id JOIN tests t ON t.id=c.test_id
    WHERE t.workspace_id=? AND b.paid_at>=? AND b.currency='usd' ORDER BY b.paid_at DESC LIMIT 40`,
      workspace,
      since,
    ),
  ]);
  return { calls, replies, payments };
}

// Draft on demand. The request never sends, reserves a time or treats a question as consent.
export async function bookingDraft(workspace: string, id: string, times = suggestTimes) {
  const row = await one<{ booking_url: string; email: string }>(
    `SELECT c.booking_url,p.email FROM messages m JOIN tests t ON t.id=m.test_id
 JOIN company_runs c ON c.test_id=t.id JOIN pages pg ON pg.id=c.published_page
 JOIN prospects p ON p.test_id=t.id AND p.id=m.prospect_id
 WHERE m.id=? AND t.workspace_id=? AND m.direction='in' AND m.classification='positive'
   AND c.ends_at>? AND t.status='active' AND c.booking_url IS NOT NULL AND pg.status<>'retired'
   AND p.status NOT IN ('unsubscribed','bounced','suppressed','dropped')
   AND NOT EXISTS (SELECT 1 FROM company_calls b WHERE b.test_id=t.id AND b.prospect_id=p.id AND b.state='booked')
   AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.test_id=t.id AND r.prospect_id=p.id AND r.direction='in'
     AND r.id<>m.id AND r.created_at>=m.created_at AND r.classification IS DISTINCT FROM 'auto_reply')`,
    id,
    workspace,
    now(),
  );
  if (!row?.email || (await isSuppressed(row.email, workspace))) return null;
  const google = row.booking_url.startsWith('/book/');
  const url = google ? config.publicBaseUrl + row.booking_url : row.booking_url;
  const slots = google ? await times().catch(() => []) : [];
  const intro = 'Thanks for getting back to me. Could we walk through one recent example together?';
  const options = slots.length ? ' I currently have ' + slots.join(' or ') + ' (Chicago time) open.' : '';
  return { text: intro + options + '\n\nPick a time that works here: ' + url };
}
