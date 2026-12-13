import { config } from '../../core/config';
import { all, one } from '../../core/db';
import { effect } from '../../core/effects';
import { request } from '../../core/http';
import { log } from '../../core/log';

const central = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
export function digestDate(at: number) {
  const p = Object.fromEntries(central.formatToParts(at).map((v) => [v.type, v.value]));
  return p.hour + p.minute >= '0845' ? [p.year, p.month, p.day].join('-') : null;
}
export const alertsEnabled = () => process.env.PIVOT_COMPANY_ALERTS === 'on' && !!config.slackWebhookUrl;

// A dedicated Slack channel can opt into counts only. Never export identifiers or customer text.
async function slack(text: string) {
  try {
    await request('slack', config.slackWebhookUrl, { method: 'POST', body: { text }, timeoutMs: 5000, retries: 0, label: 'portfolio notification' });
  } catch {
    throw new Error('Delivery of the portfolio notification was not confirmed.');
  }
}
export async function companyAlerts(at = Date.now(), send = slack) {
  const date = digestDate(at);
  const cutoff = new Date(at - 24 * 3600000).toISOString();
  const events = await all<{ kind: string; id: string; at: string }>(
    `WITH mine AS (
    SELECT c.test_id FROM company_runs c JOIN tests t ON t.id=c.test_id WHERE t.workspace_id='ws_default'
 ) SELECT 'call' AS kind,b.uid AS id,b.changed_at AS at FROM company_calls b JOIN mine USING(test_id) WHERE b.state='booked' AND b.changed_at>=?
 UNION ALL SELECT 'payment',ref,paid_at FROM payments_received JOIN mine USING(test_id) WHERE paid_at>=?
 UNION ALL SELECT 'reply',m.id,m.created_at FROM messages m JOIN mine USING(test_id)
 WHERE m.direction='in' AND m.classification IN ('positive','neutral','negative') AND m.created_at>=? ORDER BY at,id`,
    cutoff,
    cutoff,
    cutoff,
  );
  const counts = (rows: typeof events) =>
    ['call', 'reply', 'payment']
      .map((kind, i) => ['Bookings', 'Replies', 'Payments'][i] + ' ' + rows.filter((r) => r.kind === kind).length)
      .join(' · ');
  async function deliver(key: string, text: string) {
    if (await one('SELECT 1 FROM effects WHERE idempotency_key=?', key)) return;
    try {
      await effect({ key, provider: 'slack', kind: 'company.alert', repeatable: false }, async () => {
        await send(text + '\n' + config.dashboardUrl + '/#/review');
        return { delivered: true };
      });
    } catch {
      log.warn('Check the effects ledger for an unconfirmed portfolio notification.');
    }
  }
  if (date) {
    const key = 'company.digest:' + date;
    const needs = await one<{ pending: number; active: number }>(`SELECT COUNT(*) FILTER(WHERE t.status='active')::int AS active,
     (SELECT COUNT(*)::int FROM approvals a JOIN company_runs r ON r.test_id=a.test_id WHERE a.status='pending' AND a.workspace_id='ws_default') AS pending
      FROM company_runs c JOIN tests t ON t.id=c.test_id WHERE t.workspace_id='ws_default'`);
    if (needs && (needs.active || events.length || needs.pending))
      await deliver(key, `Daily portfolio · ${needs.active} active · ${needs.pending} decisions waiting\nLast 24 hours · ${counts(events)}`);
  }
  // Aggregate a closed minute at a time. A ten-minute lookback catches brief worker interruptions.
  const end = Math.floor(at / 60000) * 60000;
  for (let t = end - 600000; t < end; t += 60000) {
    const rows = events.filter((e) => Date.parse(e.at) >= t && Date.parse(e.at) < t + 60000);
    if (rows.length) await deliver('company.minute:' + t, 'New buyer activity · ' + counts(rows));
  }
}
