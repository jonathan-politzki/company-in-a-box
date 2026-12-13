import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { call, post, tokenFor } from '../../server/testkit';
import { closeDb, now, insert, run, suppress } from '../../core/db';
import { launchCompanies } from './companies';
import { bookingDraft } from './review';
import { companyAlerts, digestDate } from './company-alerts';
after(closeDb);

test('review only drafts for a current positive reply, withholds when booked or suppressed and never sends', async () => {
  const plan = JSON.parse(readFileSync('examples/chicago.json', 'utf8'));
  const [test_id] = await launchCompanies('ws_default', { plans: [plan], budgetUsd: 2, deskOnly: false });
  const base = { test_id, created_at: now() };
  const email = 'test@example.org';
  await insert('pages', { ...base, id: 'pg_review', title: 'Test', slug: 'review', html: '<p>hello</p>' });
  await run("UPDATE company_runs SET published_page='pg_review',booking_url='/book/review' WHERE test_id=?", test_id);
  await insert('prospects', { ...base, id: 'p_review', email, name: 'Test Person', status: 'replied', source: 'test' });
  await insert('messages', {
    ...base,
    id: 'm_review',
    prospect_id: 'p_review',
    body: 'Yes, let us talk.',
    status: 'received',
    direction: 'in',
    classification: 'positive',
  });
  const draft = await bookingDraft('ws_default', 'm_review', async () => ['Tue 9 AM', 'Wed 2 PM']);
  assert.match(draft!.text, /Tue 9 AM or Wed 2 PM/);
  assert.match(draft!.text, /\/book\/review/);
  const path = '/api/companies/review';
  assert.equal((await call(path, { headers: await tokenFor('ws_other') })).status, 403);
  await insert('company_calls', {
    test_id,
    uid: 'cal_review',
    prospect_id: 'p_review',
    state: 'booked',
    starts_at: new Date(Date.now() + 3600000).toISOString(),
    changed_at: now(),
  });
  const page = await call(path);
  assert.equal(page.status, 200, page.text);
  assert.equal(page.json.calls[0].reply, 'Yes, let us talk.');
  assert.equal(page.json.replies.length, 1);
  assert.ok(!page.text.includes(email));
  assert.equal((await post(path + '/m_review/draft')).status, 409);
  await run("UPDATE company_calls SET state='cancelled' WHERE uid='cal_review'");
  await suppress(email, 'manual');
  assert.equal(await bookingDraft('ws_default', 'm_review'), null);
  const messages: string[] = [];
  const send = async (t: string) => {
    messages.push(t);
  };
  const time = Date.now() + 120000;
  await companyAlerts(time, send);
  await companyAlerts(time, send);
  assert.equal(messages.filter((m) => m.includes('New buyer activity')).length, 1);
  assert.ok(messages.every((m) => !m.includes(email) && !m.includes('Test Person') && !m.includes('let us talk')));
});
test('08:45 digest follows Chicago daylight saving time', () => {
  assert.equal(digestDate(Date.parse('2026-12-12T14:44:00Z')), null);
  assert.equal(digestDate(Date.parse('2026-12-12T14:45:00Z')), '2026-12-12');
  assert.equal(digestDate(Date.parse('2026-06-12T13:45:00Z')), '2026-06-12');
});
