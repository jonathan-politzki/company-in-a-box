import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { isDefiniteFailure } from '../effects';
import { HttpError, deps as http, resetBreaker } from '../http';
import { InstantlyAuthError, fromHtml, makeInstantly, toInstantlyBody } from './instantly';
import { closeDb as closeDbAfterTests } from '../db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

interface Seen { method: string; path: string; query: URLSearchParams; body: any; auth: string; contentType: string | undefined }
/** Replaces the fetch of the shared HTTP client, so the real request path (timeouts, retries, breaker) is what runs. */
function fakeFetch(answer: (s: Seen, nth: number) => { status?: number; body: unknown } | Error) {
  const seen: Seen[] = [];
  http.fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = init.headers as Record<string, string>;
    const s: Seen = {
      method: init.method ?? 'GET',
      path: url.pathname.replace('/api/v2', ''),
      query: url.searchParams,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.authorization,
      contentType: headers['content-type'],
    };
    seen.push(s);
    const a = answer(s, seen.length);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  };
  return { seen };
}
beforeEach(async () => {
  http.sleep = async () => {};
  await resetBreaker('instantly');
});
const spec = { name: 'pivot idea A a_1', subject: 'support replies', body: 'Hi {{firstName}},\n\nA & B <ok>?\n\n{{pivot_link}}', sendingAccount: 'sam@send.pivot-test.dev', dailyLimit: 5 };

test('a campaign is created as a draft: plain text, stop on reply, no tracking, within the daily cap', async () => {
  const { seen } = fakeFetch(() => ({ body: { id: 'c1', name: spec.name, status: 0 } }));
  const instantly = makeInstantly({ apiKey: 'k', dailySendCap: 20 });
  const c = await instantly.createCampaign(spec);
  assert.deepEqual(c, { id: 'c1', name: spec.name, status: 0 });
  assert.equal(seen.length, 1, 'creating does not activate');
  const { method, path, body, auth } = seen[0];
  assert.deepEqual([method, path, auth], ['POST', '/campaigns', 'Bearer k']);
  assert.equal(body.status, undefined);
  assert.equal(body.daily_limit, 5);
  assert.equal(body.stop_on_reply, true);
  assert.equal(body.open_tracking, false);
  assert.equal(body.link_tracking, false);
  assert.equal(body.text_only, true);
  assert.equal(body.auto_variant_select, null);
  assert.deepEqual(body.email_list, ['sam@send.pivot-test.dev']);
  assert.equal(body.sequences.length, 1);
  assert.equal(body.sequences[0].steps.length, 1, 'one email, no follow-ups');
  assert.deepEqual(body.sequences[0].steps[0].variants, [{ subject: 'support replies', body: 'Hi {{firstName}},<br/><br/>A &amp; B &lt;ok&gt;?<br/><br/>{{pivot_link}}' }]);
  assert.equal(body.campaign_schedule.schedules[0].days['0'], false);
});

test('a daily limit above the cap is refused before anything is sent to Instantly', async () => {
  const { seen } = fakeFetch(() => ({ body: {} }));
  const instantly = makeInstantly({ apiKey: 'k', dailySendCap: 20 });
  await assert.rejects(instantly.createCampaign({ ...spec, dailyLimit: 21 }), (e: Error) => /above the daily cap of 20/.test(e.message) && isDefiniteFailure(e));
  await assert.rejects(instantly.createCampaign({ ...spec, dailyLimit: 0 }), /whole number/);
  assert.equal(seen.length, 0);
});

test('a campaign is never made to send from a protected domain, whatever the caller decided', async () => {
  const { seen } = fakeFetch(() => ({ body: { id: 'c1', name: 'x', status: 0 } }));
  const instantly = makeInstantly({ apiKey: 'k', dailySendCap: 20, protectedDomains: ['owner-company.test'] });
  for (const sendingAccount of ['me@owner-company.test', 'me@mail.owner-company.test', 'ME@Owner-Company.test']) {
    await assert.rejects(instantly.createCampaign({ ...spec, sendingAccount }), (e: Error) => /protected domain/.test(e.message) && isDefiniteFailure(e));
  }
  assert.equal(seen.length, 0, 'nothing was asked of Instantly');
  await instantly.createCampaign({ ...spec, sendingAccount: 'me@not-owner-company.test' });
  assert.equal(seen.length, 1, 'a look-alike domain is not protected');
});

test('a campaign that comes back already active is paused at once and refused', async () => {
  const { seen } = fakeFetch((s) => ({ body: s.path === '/campaigns' ? { id: 'c9', name: 'x', status: 1 } : {} }));
  const instantly = makeInstantly({ apiKey: 'k', dailySendCap: 20 });
  await assert.rejects(instantly.createCampaign(spec), /not a draft/);
  assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ['POST /campaigns', 'POST /campaigns/c9/pause']);
});

test('leads go in with their variables; activate and pause hit their own endpoints', async () => {
  const { seen } = fakeFetch((s) => ({
    body: s.path === '/leads/add' ? { leads_uploaded: 1, created_leads: [{ index: 0, id: 'L1', email: 'Dana@Acme.test' }] } : {},
  }));
  const instantly = makeInstantly({ apiKey: 'k' });
  const res = await instantly.addLeads('c1', [
    { email: 'dana@acme.test', firstName: 'Dana', company: 'Acme', customVariables: { pivot_link: 'https://p.test/r/m_1' } },
    { email: 'lee@dup.test' },
  ]);
  assert.deepEqual(res, { uploaded: 1, created: [{ email: 'dana@acme.test', id: 'L1' }] });
  assert.equal(seen[0].body.campaign_id, 'c1');
  assert.equal(seen[0].body.skip_if_in_workspace, true);
  assert.deepEqual(seen[0].body.leads[0], { email: 'dana@acme.test', first_name: 'Dana', company_name: 'Acme', custom_variables: { pivot_link: 'https://p.test/r/m_1' } });
  await assert.rejects(instantly.addLeads('c1', []), /1 to 1000/);
  await instantly.activateCampaign('c1');
  await instantly.pauseCampaign('c1');
  assert.deepEqual(seen.slice(1).map((s) => `${s.method} ${s.path}`), ['POST /campaigns/c1/activate', 'POST /campaigns/c1/pause']);
  assert.equal(seen[1].body, undefined);
  assert.equal(seen[1].contentType, undefined, 'no JSON content type on a call with no body');
});

test('accounts, replies and lead statuses are read page by page and mapped', async () => {
  const { seen } = fakeFetch((s) => {
    if (s.path === '/accounts') return { body: { items: [{ email: 'Sam@Send.test', status: 2, daily_limit: 20 }, { email: 'pat@warm.test', status: 1, daily_limit: 30, warmup_status: 1, stat_warmup_score: 97 }], next_starting_after: null } };
    if (s.path === '/emails') {
      return s.query.get('starting_after')
        ? { body: { items: [{ id: 'e2', lead: 'b@x.test', subject: 'Re: hi', body: { html: '<p>Not now</p>' }, is_auto_reply: 0 }] } }
        : { body: { items: [{ id: 'e1', lead: 'A@x.test', subject: 'Auto', body: { text: 'Out of office' }, is_auto_reply: 1, timestamp_email: '2026-12-01T10:00:00Z' }], next_starting_after: 'e1' } };
    }
    return { body: { items: [{ email: 'a@x.test', status: -1 }, { email: 'b@x.test', status: -2 }, { email: 'c@x.test', status: 3 }] } };
  });
  const instantly = makeInstantly({ apiKey: 'k' });
  assert.deepEqual(await instantly.listAccounts(), [
    { email: 'sam@send.test', status: 2, statusText: 'paused', dailyLimit: 20, warmupScore: null, warmupStatus: null },
    // The shape the live API answers with (confirmed read-only, 2026-11-29): warm-up score and state beside status.
    { email: 'pat@warm.test', status: 1, statusText: 'active', dailyLimit: 30, warmupScore: 97, warmupStatus: 1 },
  ]);
  assert.deepEqual(await instantly.listReplies('c1'), [
    { id: 'e1', lead: 'a@x.test', subject: 'Auto', text: 'Out of office', isAutoReply: true, at: '2026-12-01T10:00:00Z' },
    { id: 'e2', lead: 'b@x.test', subject: 'Re: hi', text: 'Not now', isAutoReply: false, at: null },
  ]);
  const emails = seen.filter((s) => s.path === '/emails');
  assert.equal(emails.length, 2);
  assert.deepEqual([emails[0].query.get('campaign_id'), emails[0].query.get('email_type')], ['c1', 'received']);
  assert.deepEqual(await instantly.listLeadStatuses('c1'), [
    { email: 'a@x.test', state: 'bounced', id: null },
    { email: 'b@x.test', state: 'unsubscribed', id: null },
    { email: 'c@x.test', state: 'completed', id: null },
  ]);
  assert.deepEqual(seen.at(-1)!.body, { campaign: 'c1', limit: 100 });
});

test('a campaign is found again only by its exact name', async () => {
  const { seen } = fakeFetch(() => ({ body: { items: [{ id: 'c1', name: 'pivot idea A v_1 copy', status: 0 }, { id: 'c2', name: 'pivot idea A v_1', status: 2 }] } }));
  const instantly = makeInstantly({ apiKey: 'k' });
  assert.deepEqual(await instantly.findCampaignByName('pivot idea A v_1'), { id: 'c2', name: 'pivot idea A v_1', status: 2 });
  assert.equal(seen[0].query.get('search'), 'pivot idea A v_1');
  assert.equal(await instantly.findCampaignByName('pivot idea A'), null, 'a name that only starts the same is not it');
});

test('reads are retried through an outage; a call that changes Instantly is made once', async () => {
  const reads = fakeFetch((_s, nth) => (nth === 1 ? { status: 502, body: {} } : { body: { items: [] } }));
  await makeInstantly({ apiKey: 'k' }).listLeadStatuses('c1');
  assert.equal(reads.seen.length, 2, 'the lead list is a POST that changes nothing, so it is retried');

  for (const act of [(i: ReturnType<typeof makeInstantly>) => i.createCampaign(spec), (i: ReturnType<typeof makeInstantly>) => i.addLeads('c1', [{ email: 'a@x.test' }]), (i: ReturnType<typeof makeInstantly>) => i.activateCampaign('c1')]) {
    await resetBreaker('instantly');
    const writes = fakeFetch(() => new Error('socket hang up'));
    await assert.rejects(act(makeInstantly({ apiKey: 'k' })), (e: Error) => e instanceof HttpError && e.definite === false);
    assert.equal(writes.seen.length, 1);
  }
});

test('with no key every call refuses; a refused key is a setting to fix; errors never carry the key; text survives the round trip', async () => {
  const quiet = fakeFetch(() => ({ body: {} }));
  const none = makeInstantly({ apiKey: '' });
  assert.equal(none.configured, false);
  await assert.rejects(none.listAccounts(), /INSTANTLY_API_KEY is not set/);
  assert.equal(quiet.seen.length, 0);
  const { seen } = fakeFetch(() => ({ status: 401, body: { statusCode: 401, error: 'Unauthorized', message: 'Invalid API key' } }));
  const bad = makeInstantly({ apiKey: 'secret-key-value' });
  await assert.rejects(bad.listCampaigns(), (e: Error) => e instanceof InstantlyAuthError && e.status === 401 && /INSTANTLY_API_KEY/.test(e.message) && !e.message.includes('secret-key-value') && isDefiniteFailure(e));
  assert.equal(seen.length, 1, 'not retried');
  const text = 'Hi {{firstName}},\n\nA & B <ok>?';
  assert.equal(fromHtml(toInstantlyBody(text)), text);
});
