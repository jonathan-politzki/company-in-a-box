import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { PER_MINUTE, TAKEOFFS_PER_MINUTE, announceTakeoff, dashboardLink, deps, flushDropped, installNotifications, notify, notifyStats, resetNotify, safeText } from './notify';
import { deps as http, resetBreaker } from './http';
import { closeDb, getTest, insert, newId, now } from './db';
import { hooks } from './engine';

const HOOK = 'https://hooks.slack.test/services/T000/B000/SECRETPATH';
let posted: { url: string; text: string }[] = [];
let clock = 1_000_000_000_000;
let respond: () => Response | Promise<Response> = () => new Response('ok', { status: 200 });

beforeEach(async () => {
  posted = [];
  clock += 10 * 60_000;
  respond = () => new Response('ok', { status: 200 });
  resetNotify();
  await resetBreaker('slack');
  deps.now = () => clock;
  deps.webhookUrl = () => HOOK;
  http.sleep = async () => {};
  http.fetch = async (url, init) => {
    posted.push({ url, text: JSON.parse(String(init.body)).text });
    return respond();
  };
});
after(closeDb);

let seq = 0;
async function makeTest(patch: Record<string, unknown> = {}) {
  const id = `t_notify${++seq}`;
  await insert('tests', { id, slug: `idea-${seq}`, idea: 'Scheduling for mobile dog groomers', budget_usd: 5, created_at: now(), updated_at: now(), ...patch });
  return (await getTest(id))!;
}

test('without a webhook nothing is posted', async () => {
  deps.webhookUrl = () => '';
  await notify({ kind: 'paused', title: 'x' });
  assert.equal(posted.length, 0);
});

test('a notification is posted to the webhook with a link to the test in the dashboard', async () => {
  const t = await makeTest();
  await notify({ kind: 'paused', testId: t.id, title: t.idea, detail: 'The send stage failed 3 times.' });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, HOOK);
  assert.match(posted[0].text, /^\*Test paused\*: Scheduling for mobile dog groomers\nThe send stage failed 3 times\.\n</);
  assert.ok(posted[0].text.includes(`${dashboardLink(t.slug)}|Open in the dashboard>`));
  assert.ok(dashboardLink(t.slug).endsWith(`/#/tests/${t.slug}`));
});

test('contact details of prospects never leave: addresses are removed from every part', async () => {
  await notify({ kind: 'uncertain_effect', title: 'Add jane.doe+x@acme-corp.co.uk to campaign', detail: 'Lead bob@example.com may have been added. <b>&' });
  assert.equal(posted.length, 1);
  assert.ok(!/@/.test(posted[0].text.replace(/<http[^>]*>/g, '')), posted[0].text);
  assert.ok(!posted[0].text.includes('jane.doe') && !posted[0].text.includes('bob@'));
  assert.ok(posted[0].text.includes('[address removed]'));
  assert.ok(posted[0].text.includes('&lt;b&gt;&amp;'), 'text is escaped for Slack');
  assert.equal(safeText('mail a@b.io now'), 'mail [address removed] now');
});

test('a thousand pausing tests send a handful of messages, then one that says how many were held back', async () => {
  for (let i = 0; i < 1000; i++) await notify({ kind: 'paused', title: `test ${i}` });
  await notify({ kind: 'approval', title: 'a batch' });
  assert.equal(posted.length, PER_MINUTE);
  assert.equal(notifyStats().waitingToReport, 1001 - PER_MINUTE);
  assert.equal(await flushDropped(), 1001 - PER_MINUTE);
  assert.equal(posted.length, PER_MINUTE + 1);
  assert.match(posted.at(-1)!.text, new RegExp(`${1001 - PER_MINUTE} more notifications were not sent one by one`));
  assert.match(posted.at(-1)!.text, new RegExp(`${1000 - PER_MINUTE} × test paused, 1 × waiting for your approval`));
  assert.equal(await flushDropped(), 0, 'reported once');
  assert.equal(posted.length, PER_MINUTE + 1);
  // The next minute starts fresh.
  clock += 61_000;
  await notify({ kind: 'paused', title: 'later' });
  assert.equal(posted.length, PER_MINUTE + 2);
});

test('takeoffs get through while pauses are being held back', async () => {
  for (let i = 0; i < 50; i++) await notify({ kind: 'paused', title: `test ${i}` });
  await notify({ kind: 'takeoff', title: 'the one' });
  assert.equal(posted.length, PER_MINUTE + 1);
  assert.match(posted.at(-1)!.text, /^\*Takeoff\*: the one/);
  for (let i = 0; i < TAKEOFFS_PER_MINUTE + 5; i++) await notify({ kind: 'takeoff', title: `t${i}` });
  assert.equal(posted.length, PER_MINUTE + TAKEOFFS_PER_MINUTE, 'even takeoffs are capped');
  await flushDropped();
});

test('a failing webhook never throws into the caller and never logs its secret path', async () => {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (s: any) => (lines.push(String(s)), true);
  (process.stderr as any).write = (s: any) => (lines.push(String(s)), true);
  try {
    respond = () => new Response('no_service', { status: 404 });
    await notify({ kind: 'paused', title: 'refused' });
    respond = () => new Response('boom', { status: 500 });
    await notify({ kind: 'paused', title: 'server error' });
    respond = () => {
      throw new Error('socket hang up');
    };
    for (let i = 0; i < 4; i++) await notify({ kind: 'paused', title: 'network' });
    // By now the breaker for "slack" is open: calls are refused without reaching Slack.
    const before = posted.length;
    await notify({ kind: 'paused', title: 'while open' });
    assert.equal(posted.length, before, 'the breaker stopped the call');
    http.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    await assert.doesNotReject(notify({ kind: 'takeoff', title: 'x' }));
    await assert.doesNotReject(notify(undefined as any));
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  assert.ok(!lines.join('').includes('SECRETPATH'));
});

test('installNotifications announces a takeoff with the idea, the numbers and the link, and no contact details', async () => {
  const t = await makeTest({ signal_score: 0.0712, spent_usd: 1.2, takeoff_at: now() });
  const p = newId('p');
  await insert('prospects', { id: p, test_id: t.id, name: 'Pat Prospect', email: 'pat@prospect.example', company: 'Prospect Co', source: 'apollo', source_id: 'x1', created_at: now() });
  for (let i = 0; i < 24; i++) {
    await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: i === 0 ? p : null, direction: 'out', channel: 'email', body: 'hi', status: 'sent', sent_at: now(), created_at: now() });
  }
  for (let i = 0; i < 3; i++) {
    await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: p, direction: 'in', channel: 'email', body: 'Yes please, call me at pat@prospect.example', status: 'received', classification: 'positive', external_id: `r${i}`, created_at: now() });
  }
  await insert('events', { id: newId('ev'), test_id: t.id, kind: 'signup', data_json: JSON.stringify({ email: 'pat@prospect.example' }), created_at: now() });

  const original = hooks.onTakeoff;
  installNotifications();
  assert.equal(hooks.onTakeoff, announceTakeoff);
  await hooks.onTakeoff(t);
  hooks.onTakeoff = original;

  assert.equal(posted.length, 1);
  const text = posted[0].text;
  assert.match(text, /^\*Takeoff\*: Scheduling for mobile dog groomers\n/);
  assert.match(text, /24 sent, 3 positive replies, 1 sign-up, 0 clicks\./);
  assert.match(text, /Signal score 7\.1%/);
  assert.match(text, /Spent \$1\.20 of \$5\.00/);
  assert.ok(text.includes(`/#/tests/${t.slug}|Open in the dashboard>`));
  assert.ok(!text.includes('pat@') && !text.includes('Pat Prospect') && !text.includes('Prospect Co'));
});
