import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { call, post, tokenFor } from '../../server/testkit';
import { closeDb, getTest, insert, now, one, run } from '../../core/db';
import { renderPage } from '../../market/page-template';
import { testMetrics } from '../../market/metrics';
import { companySendBlock } from './company-runtime';
import { closeCompany } from '../../core/engine';
import { claim } from '../../core/jobs';
import { decide, requestApproval } from '../../core/gate';
import { config } from '../../core/config';

after(closeDb);
const plan = JSON.parse(readFileSync('examples/chicago.json', 'utf8'));
const launch = (p = plan) => post('/api/companies', { plans: [p], budgetUsd: 5, deskOnly: true });
const body = { pageId: 'pg_c', booking: 'https://cal.com/team/chicago/discovery', eventType: '151', checkout: 'https://buy.stripe.com/test_123' };
const page = (test_id: string, id: string, slug: string) =>
  insert('pages', {
    id,
    test_id,
    slug,
    title: 'Chicago',
    created_at: now(),
    html: renderPage(
      {
        productName: 'Desk',
        headline: 'Chicago',
        subheadline: 'Get a call',
        benefits: [],
        howItWorks: [],
        faq: [],
        formQuestion: '',
        ctaLabel: 'Request access',
      },
      { testSlug: 'desk', pageSlug: slug },
    ),
  });

test('a fork cannot import permissions, budget or a live campaign', async () => {
  for (const patch of [{ approval: true }, { version: 2 }, { budgetUsd: 100 }, { targetCalls: 0 }, { days: 31 }, { prototype: '<script>' }]) {
    assert.equal((await launch({ ...plan, ...patch })).status, 400);
  }
  const input = { plans: Array(10).fill(plan), deskOnly: true, budgetUsd: 1 };
  assert.equal((await post('/api/companies', { ...input, plans: [...input.plans, plan] })).status, 400);
  const res = await post('/api/companies', input);
  assert.equal(res.status, 201, res.text);
  assert.equal(new Set(res.json.ids).size, 10);
  assert.equal((await getTest(res.json.ids[0]))?.desk_only, 1);
  assert.equal((await call('/api/companies', { headers: await tokenFor('ws_other') })).status, 403);
});

test('review exact page, protect forms and custom hosts, verify and attribute calendar changes', async () => {
  const res = await launch({ ...plan, idea: 'A note\nwith two lines' });
  const [id] = res.json.ids;
  const url = '/api/companies/' + id;
  assert.equal((await getTest(id))?.dropped, 'A note\nwith two lines');
  await page(id, 'pg_c', 'chicago');
  await insert('domains', { hostname: 'desk.example', test_id: id, status: 'active', created_at: now() });
  const own = () => call('/', { headers: { host: 'desk.example' } });
  assert.equal((await own()).status, 404);
  assert.equal((await call('/p/chicago')).status, 404);
  assert.equal((await post('/p/chicago/signup', { email: 'a@example.com' })).status, 404);
  assert.ok(await companySendBlock(id, body.pageId));
  assert.match((await call('/api/tests/' + id + '/page')).json.html, /Book a discovery call/);
  for (const patch of [
    { booking: 'javascript:alert(1)' },
    { booking: 'https://cal.com.bad.example/foo/bar' },
    { checkout: 'https://other.example/x' },
  ]) {
    assert.equal((await post(url + '/publish', { ...body, ...patch })).status, 400);
  }
  assert.equal((await post(url + '/publish', { ...body, pageId: 'wrong' })).status, 409);
  const published = await post(url + '/publish', body);
  assert.equal(published.status, 200, published.text);
  assert.equal(await companySendBlock(id, body.pageId), null);
  const live = await own();
  assert.match(live.text, /Book a discovery call/);
  assert.ok(live.text.includes(body.booking) && live.text.includes('/pay/') && !live.text.includes(body.checkout));
  assert.match(live.text, /id="estimate"/);
  const second = (await launch()).json.ids[0];
  await page(second, 'pg_other', 'other');
  assert.equal((await post('/api/companies/' + second + '/publish', { ...body, pageId: 'pg_other' })).status, 409);
  const base = { test_id: id, created_at: now() };
  await insert('variants', { ...base, id: 'var', label: 'A', angle: 'time', body: 'text', subject: 'hello' });
  await insert('prospects', { ...base, id: 'person', source: 'example', email: 'a@example.com' });
  await insert('messages', {
    ...base,
    id: 'mail',
    variant_id: 'var',
    prospect_id: 'person',
    direction: 'out',
    body: 'hi',
    status: 'sent',
    sent_at: now(),
  });
  const secret = 'x'.repeat(32);
  process.env.PIVOT_CAL_WEBHOOK_SECRET = secret;
  const at = Date.now();
  const deliver = (triggerEvent: string, uid: string, offset: number, extra = {}, key = secret) => {
    const payload = {
      triggerEvent,
      createdAt: new Date(at + offset).toISOString(),
      payload: { eventTypeId: 151, uid, startTime: new Date(at + 60000).toISOString(), attendees: [{ email: 'A@example.com' }], ...extra },
    };
    return post('/webhooks/cal', payload, { 'x-cal-signature-256': createHmac('sha256', key).update(JSON.stringify(payload)).digest('hex') });
  };
  assert.equal((await deliver('BOOKING_CREATED', 'a', 1, {}, 'wrong')).status, 401);
  await deliver('BOOKING_REQUESTED', 'r', 1);
  await deliver('BOOKING_CREATED', 'q', 1, { eventTypeId: 999 });
  assert.equal((await testMetrics(id)).calls, 0);
  for (let i = 0; i < 2; i++) assert.equal((await deliver('BOOKING_CREATED', 'a', 1)).status, 200);
  assert.equal((await testMetrics(id)).byVariant[0].calls, 1);
  await deliver('BOOKING_CREATED', 'organic', 1, { attendees: [] });
  await deliver('BOOKING_CREATED', 'repeat', 1);
  assert.equal((await testMetrics(id)).calls, 3);
  assert.equal((await testMetrics(id)).company?.bookedProspects, 1);
  await deliver('BOOKING_CANCELLED', 'organic', 2);
  await deliver('BOOKING_CANCELLED', 'repeat', 2);
  await deliver('BOOKING_RESCHEDULED', 'b', 2, { rescheduleUid: 'a', attendees: [] });
  await deliver('BOOKING_CREATED', 'a', 1);
  const board = await call('/api/companies');
  assert.equal(board.status, 200, board.text);
  assert.equal(board.json.runs[0].calls, 1);
  assert.equal(board.json.runs[0].id, id);
  assert.ok(!board.text.includes('a@example.com'));
  assert.deepEqual(board.json.runs[0].plan, { ...plan, idea: 'A note\nwith two lines' });
  assert.equal((await testMetrics(id)).byVariant[0].calls, 1);
  assert.equal((await testMetrics(id)).company?.bookedProspects, 1);
  assert.equal((await post(url + '/unpublish')).status, 200);
  assert.equal((await own()).status, 404);
  await deliver('BOOKING_CANCELLED', 'b', 3, { eventTypeId: undefined });
  await deliver('BOOKING_CREATED', 'b', 1);
  assert.equal((await testMetrics(id)).calls, 0);
  assert.equal((await testMetrics(id)).company?.bookedProspects, 0);
  delete process.env.PIVOT_CAL_WEBHOOK_SECRET;
});

test('the deadline rejects stale approvals and releases queued work even when the company is waiting', async () => {
  const [id] = (await launch()).json.ids;
  const approval = await requestApproval({
    testId: id,
    kind: 'send_batch',
    summary: 'test',
    payload: { messageIds: [], pageId: null, variantIds: [] },
  });
  await run("UPDATE tests SET stage='awaiting_approval' WHERE id=?", id);
  await run('UPDATE company_runs SET ends_at=? WHERE test_id=?', now(), id);
  await run("UPDATE jobs SET run_at=? WHERE test_id=? AND kind='company.close'", now(), id);
  await assert.rejects(decide(approval.id, 'approved'), /ended/);
  const job = await claim('closer', config.jobLeaseMs);
  assert.equal(job?.test_id, id);
  await closeCompany(job!, 'closer');
  assert.equal((await getTest(id))?.status, 'concluded');
  assert.equal(await one("SELECT 1 FROM jobs WHERE test_id=? AND status='queued'", id), undefined);
  assert.equal(await one("SELECT 1 FROM approvals WHERE test_id=? AND status='pending'", id), undefined);
});
