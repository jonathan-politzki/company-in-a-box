import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { count, insert, newId, now, run, suppress } from './db';
import {
  MAX_WORDS,
  OPT_OUT,
  capProblems,
  governorTrips,
  messageProblems,
  prospectProblems,
  releaseSendSlot,
  reserveSendSlots,
  sendProblems,
  sendSlotsUsedToday,
  sendingReady,
  senderAddressProblem,
  protectedDomainOf,
  type OutboundSettings,
} from './guards';
import { closeDb as closeDbAfterTests } from './db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

const ADDRESS = '548 Market St PMB 12345, San Francisco, CA 94104';
const S: OutboundSettings = {
  sendMode: 'instantly',
  instantlySendingAccount: 'sam@send.pivot-test.dev',
  sharedSender: 'allow',
  protectedDomains: [],
  postalAddress: ADDRESS,
  senderName: 'Sam Founder',
  senderCompany: '',
  publicBaseUrl: 'https://pivot.example-tests.dev',
  dailySendCap: 20,
  batchSize: 10,
  signalWindowHours: 72,
};

const body = (middle = 'I am a founder exploring an idea. How do you handle repeated answers today?') =>
  `Hi Dana,\n\n${middle}\n\nSam Founder\n\n${OPT_OUT}\n${ADDRESS}`;
const msg = (b = body(), subject = 'support replies') => ({ subject, body: b });
const has = (problems: string[], re: RegExp) => assert.ok(problems.some((p) => re.test(p)), `expected ${re} in ${JSON.stringify(problems)}`);

test('a clean message has no problems', () => {
  assert.deepEqual(messageProblems(msg(), S), []);
  assert.deepEqual(messageProblems(msg(body(`A page: ${S.publicBaseUrl}/r/m_abc123`)), S), []);
});

test('the opt-out line must be present', () => {
  has(messageProblems(msg(body().replace(OPT_OUT, 'Cheers')), S), /opt-out line is missing/);
});

test('the real postal address must be present', () => {
  has(messageProblems(msg(body().replace(ADDRESS, '')), S), /postal address is not in the body/);
  has(messageProblems(msg(), { ...S, postalAddress: '' }), /no postal address/);
  has(messageProblems(msg(body().replace(ADDRESS, '123 Main Street, Anytown')), { ...S, postalAddress: '123 Main Street, Anytown' }), /placeholder/);
  // Only the outreach stage may draft without one, and such a draft still cannot be sent.
  assert.deepEqual(messageProblems(msg(body().replace(ADDRESS, '(not set)')), { ...S, postalAddress: '' }, { draft: true }), []);
});

test('plain text only: HTML is refused', () => {
  has(messageProblems(msg(body('Hello <b>there</b>, how are you?')), S), /HTML/);
  has(messageProblems(msg(body('Line one<br/>line two')), S), /HTML/);
  has(messageProblems(msg(body('Fish &amp; chips?')), S), /HTML/);
});

test('unfilled merge tags are refused', () => {
  has(messageProblems(msg(body('Hi {{first_name}}, a question?')), S), /merge tag/);
  has(messageProblems(msg(body('Hi [First Name], a question?')), S), /merge tag/);
  has(messageProblems(msg(body('See LINK for more?')), S), /merge tag/);
  has(messageProblems(msg(body(), 'for {{company}}'), S), /merge tag/);
});

test('at most about 120 words, not counting the footer', () => {
  const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');
  assert.deepEqual(messageProblems(msg(body(words(MAX_WORDS - 10))), S), []);
  has(messageProblems(msg(body(words(MAX_WORDS + 5))), S), /over the limit of 120/);
});

test('the only link allowed is a Pivot link', () => {
  has(messageProblems(msg(body('See https://evil.example.com/x for more?')), S), /not a Pivot link/);
  has(messageProblems(msg(body('See www.other-site.org for more?')), S), /not a Pivot link/);
  has(messageProblems(msg(body('See acme.io/pricing for more?')), S), /not a Pivot link/);
  // A host that only starts with ours is not ours.
  has(messageProblems(msg(body(`See ${S.publicBaseUrl}.evil.com/r/x ok?`)), S), /not a Pivot link/);
  has(messageProblems(msg(body(), 'see bit.ly/abc'), S), /not a Pivot link/);
  assert.deepEqual(messageProblems(msg(body(`Here: ${S.publicBaseUrl}/r/m_1.`)), S), []);
});

test('a live send refuses a link that only opens on this machine', () => {
  const local = { ...S, publicBaseUrl: 'http://localhost:4747' };
  const m = msg(body('Here: http://localhost:4747/r/m_1'));
  assert.deepEqual(messageProblems(m, local), []);
  has(messageProblems(m, local, { live: true }), /only opens on this machine/);
});

const us = (email: string | null) => ({ email, country: 'United States' });

test('a work address in the United States may be written to', async () => {
  assert.deepEqual(await prospectProblems(us('dana@clean-co.test')), []);
  assert.deepEqual(await prospectProblems({ email: 'dana@clean-co2.test', country: 'USA' }), []);
});

test('a suppressed address is refused, in the workspace that suppressed it', async () => {
  await insert('workspaces', { id: 'ws_other', name: 'Other', created_at: now() });
  await suppress('Gone@Left-Co.test', 'unsubscribe');
  has(await prospectProblems(us('gone@left-co.test')), /suppression list/);
  has(await prospectProblems(us('gone@left-co.test'), { workspaceId: 'ws_default' }), /suppression list/);
  assert.deepEqual(await prospectProblems(us('gone@left-co.test'), { workspaceId: 'ws_other' }), [], 'another workspace keeps its own list');
});

test('free mail is refused', async () => {
  for (const e of ['a@gmail.com', 'b@yahoo.co.uk', 'c@outlook.com', 'd@hotmail.fr', 'e@icloud.com', 'f@proton.me']) {
    has(await prospectProblems(us(e)), /free or personal mailbox/);
  }
});

test('a missing or malformed address is refused', async () => {
  has(await prospectProblems(us(null)), /no email address/);
  has(await prospectProblems(us('not-an-address')), /not an email address/);
});

test('only the United States for now: other and unknown countries are refused', async () => {
  has(await prospectProblems({ email: 'a@berlin-co.test', country: 'Germany' }), /in Germany/);
  has(await prospectProblems({ email: 'a@nowhere-co.test', country: null }), /country unknown/);
  has(await prospectProblems({ email: 'a@nowhere-co.test', country: '  ' }), /country unknown/);
});

/** A message to this address in a test of its own. Returns the message id. */
async function messageTo(email: string, daysAgo: number, status = 'sent'): Promise<string> {
  const t = now();
  const testId = newId('t');
  await insert('tests', { id: testId, slug: testId, idea: 'x', budget_usd: 5, created_at: t, updated_at: t });
  const pid = newId('p');
  await insert('prospects', { id: pid, test_id: testId, email, source: 'apollo', source_id: pid, status: 'contacted', created_at: t });
  const at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const id = newId('m');
  await insert('messages', { id, test_id: testId, prospect_id: pid, direction: 'out', body: 'hi', status, sent_at: status === 'sent' ? at : null, created_at: at });
  return id;
}

test('nobody is written to twice within 90 days, across tests', async () => {
  await messageTo('recent@twice-co.test', 10);
  await messageTo('old@twice-co.test', 100);
  await messageTo('drafted@twice-co.test', 1, 'dry_run');
  has(await prospectProblems(us('Recent@Twice-Co.test')), /last 90 days/);
  assert.deepEqual(await prospectProblems(us('old@twice-co.test')), []);
  assert.deepEqual(await prospectProblems(us('drafted@twice-co.test')), []);
  // The clock is injectable: 95 days from now the recent one is free again.
  assert.deepEqual(await prospectProblems(us('recent@twice-co.test'), { now: new Date(Date.now() + 85 * 86_400_000) }), []);
});

test('the daily cap as a check', async () => {
  assert.deepEqual(await capProblems(0, S, () => 19), []);
  has(await capProblems(0, S, () => 20), /daily cap of 20/);
  has(await capProblems(1, S, () => 19), /daily cap of 20/);
  has(await capProblems(0, { ...S, dailySendCap: 0 }, () => 0), /daily cap of 0/);
  // By default it counts what the database says: an email sent today with no slot still counts.
  const already = await sendSlotsUsedToday();
  await messageTo('today@cap-co.test', 0);
  assert.equal(await sendSlotsUsedToday(), already + 1);
  has(await capProblems(0, { ...S, dailySendCap: already + 1 }), /daily cap/);
  assert.deepEqual(await capProblems(0, { ...S, dailySendCap: already + 2 }), []);
});

test('sendProblems runs every guard together', async () => {
  const problems = await sendProblems(msg(body('<i>hi</i> see https://x.example.org')), { email: 'a@gmail.com', country: 'France' }, S, { usedTodayFn: () => 20 });
  for (const re of [/HTML/, /not a Pivot link/, /free or personal/, /in France/, /daily cap/]) has(problems, re);
  assert.deepEqual(await sendProblems(msg(), us('fine@all-good.test'), S, { usedTodayFn: () => 0 }), []);
});

test('sendingReady lists every reason live sending cannot happen', () => {
  assert.deepEqual(sendingReady(S), []);
  has(sendingReady({ ...S, sendMode: 'dry_run' }), /PIVOT_SEND_MODE/);
  has(sendingReady({ ...S, instantlySendingAccount: '' }), /INSTANTLY_SENDING_ACCOUNT/);
  has(sendingReady({ ...S, postalAddress: '' }), /OUTBOUND_POSTAL_ADDRESS/);
  has(sendingReady({ ...S, postalAddress: 'TBD' }), /OUTBOUND_POSTAL_ADDRESS/);
  has(sendingReady({ ...S, senderName: ' ' }), /SENDER_NAME/);
  // The shared mailbox matters only when it is allowed; each test otherwise sends from its own.
  assert.deepEqual(sendingReady({ ...S, sharedSender: 'refuse', instantlySendingAccount: '' }), []);
  has(sendingReady({ ...S, protectedDomains: ['pivot-test.dev'] }), /protected domain/);
  assert.deepEqual(sendingReady({ ...S, sharedSender: 'refuse', protectedDomains: ['pivot-test.dev'] }), []);
  // In test mode config has none of it, and refuses the shared mailbox.
  assert.equal(sendingReady().length, 3);
});

test('a mailbox on a protected domain, or under one, is refused; look-alikes are not', () => {
  const P = { ...S, protectedDomains: ['owner-co.test'] };
  for (const e of ['me@owner-co.test', 'ME@Owner-Co.TEST', 'me@mail.owner-co.test', 'me@a.b.owner-co.test']) has([senderAddressProblem(e, P) ?? ''], /protected domain/);
  for (const e of ['me@owner-co.test.evil', 'me@notowner-co.test', 'me@send.pivot-test.dev']) assert.equal(senderAddressProblem(e, P), null, e);
  assert.equal(protectedDomainOf('mail.owner-co.test', ['x.test', 'owner-co.test']), 'owner-co.test');
  assert.match(senderAddressProblem('not an address', P) ?? '', /not a mailbox/);
});

test('the governor: bounces over 5% of at least 20 sent, or 2 requests to stop', () => {
  assert.deepEqual(governorTrips({ sent: 19, bounces: 5, stops: 1 }), [], 'too few sent to judge the bounce rate');
  assert.deepEqual(governorTrips({ sent: 20, bounces: 1, stops: 0 }), [], 'exactly 5% is not over');
  has(governorTrips({ sent: 20, bounces: 2, stops: 0 }), /bounced/);
  has(governorTrips({ sent: 3, bounces: 0, stops: 2 }), /asked us to stop/);
});

// ---------------------------------------------------------------------------
// Send slots: the daily cap as a reservation.

/** Start each slot test from an empty day. */
const clearDay = async () => {
  await run("DELETE FROM effects WHERE kind = 'send.slot'");
  await run("UPDATE messages SET sent_at = '2000-01-01T00:00:00.000Z' WHERE status = 'sent'");
};
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}_${i}`);

test('slots are granted up to the cap, in order, and the rest are refused untouched', async () => {
  await clearDay();
  const r = await reserveSendSlots(ids('a', 5), { cap: 3 });
  assert.deepEqual(r.granted, ['a_0', 'a_1', 'a_2']);
  assert.deepEqual(r.refused, ['a_3', 'a_4']);
  assert.equal(await sendSlotsUsedToday(), 3);
  assert.deepEqual((await reserveSendSlots(['later'], { cap: 3 })).granted, [], 'the day is full for everyone');
});

test('asking again for the same messages takes nothing: a retried send never counts twice', async () => {
  await clearDay();
  await reserveSendSlots(ids('b', 4), { cap: 10 });
  for (let i = 0; i < 3; i++) assert.equal((await reserveSendSlots(ids('b', 4), { cap: 10 })).granted.length, 4);
  assert.equal(await sendSlotsUsedToday(), 4);
  // A message that holds a slot and is then marked sent is one, not two.
  const sentId = await messageTo('slot@once-co.test', 0, 'held');
  await reserveSendSlots([sentId], { cap: 10 });
  await run("UPDATE messages SET status = 'sent', sent_at = ? WHERE id = ?", now(), sentId);
  assert.equal(await sendSlotsUsedToday(), 5);
});

test('many callers at once never pass the cap between them', async () => {
  await clearDay();
  const cap = 20;
  // 30 workers, each wanting 3 slots for its own test, all at the same moment.
  const results = await Promise.all(Array.from({ length: 30 }, (_, w) => reserveSendSlots(ids(`w${w}`, 3), { cap })));
  const granted = results.flatMap((r) => r.granted);
  assert.equal(granted.length, cap, 'exactly the cap, not one more');
  assert.equal(new Set(granted).size, cap);
  assert.equal(results.flatMap((r) => r.refused).length, 30 * 3 - cap);
  assert.equal(await sendSlotsUsedToday(), cap);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'send.slot' AND status = 'done'"), cap);
  // The same callers trying again change nothing.
  const again = await Promise.all(Array.from({ length: 30 }, (_, w) => reserveSendSlots(ids(`w${w}`, 3), { cap })));
  assert.deepEqual(again.flatMap((r) => r.granted).sort(), [...granted].sort());
  assert.equal(await sendSlotsUsedToday(), cap);
});

test('a released slot is free again; the slot of a sent message is never released', async () => {
  await clearDay();
  const held = await messageTo('release@slot-co.test', 0, 'held');
  const sent = await messageTo('keep@slot-co.test', 0, 'held');
  await reserveSendSlots([held, sent], { cap: 2 });
  await run("UPDATE messages SET status = 'sent', sent_at = ? WHERE id = ?", now(), sent);
  await releaseSendSlot(held, 'a guard refused it');
  await releaseSendSlot(sent, 'by mistake');
  assert.equal(await sendSlotsUsedToday(), 1);
  assert.deepEqual((await reserveSendSlots(['next'], { cap: 2 })).granted, ['next']);
  // A released message can take a slot again later, while there is room.
  assert.deepEqual((await reserveSendSlots([held], { cap: 3 })).granted, [held]);
});

test('a slot left over from yesterday is moved to today only if today has room', async () => {
  await clearDay();
  const yesterday = new Date(Date.now() - 86_400_000);
  await reserveSendSlots(['stale_1', 'stale_2'], { cap: 5, now: yesterday });
  assert.equal(await sendSlotsUsedToday(), 0, "yesterday's reservations do not count today");
  await reserveSendSlots(['fresh'], { cap: 2 });
  const r = await reserveSendSlots(['stale_1', 'stale_2'], { cap: 2 });
  assert.deepEqual(r.granted, ['stale_1']);
  assert.deepEqual(r.refused, ['stale_2']);
  assert.equal(await sendSlotsUsedToday(), 2);
});
