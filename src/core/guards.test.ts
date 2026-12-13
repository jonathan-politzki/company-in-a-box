import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb, count, insert, newId, now, run, suppress } from './db';
import {
  MAX_WORDS,
  OPT_OUT,
  governorTrips,
  messageProblems,
  prospectProblems,
  protectedDomainOf,
  releaseSendSlot,
  reserveSendSlots,
  sendSlotsUsedToday,
  senderAddressProblem,
  sendingReady,
  type OutboundSettings,
} from './guards';
import { ADDRESS, SETTINGS } from '../stages/outbound-testkit';

after(() => closeDb());

const S: OutboundSettings = { ...SETTINGS, sendMode: 'instantly', senderCompany: '', publicBaseUrl: 'https://pivot.example-tests.dev' };
const body = (middle = 'I am a founder exploring an idea. How do you handle repeated answers today?') => `Hi Dana,\n\n${middle}\n\nSam Founder\n\n${OPT_OUT}\n${ADDRESS}`;
const msg = (b = body(), subject = 'support replies') => ({ subject, body: b });
const has = (problems: string[], re: RegExp) => assert.ok(problems.some((p) => re.test(p)), `expected ${re} in ${JSON.stringify(problems)}`);
const words = (n: number) => Array.from({ length: n }, () => 'word').join(' ');

test('messageProblems: what a clean email passes, and each rule it refuses', () => {
  for (const ok of [msg(), msg(body(`A page: ${S.publicBaseUrl}/r/m_abc123`)), msg(body(`Here: ${S.publicBaseUrl}/r/m_1.`)), msg(body(words(MAX_WORDS - 10)))]) {
    assert.deepEqual(messageProblems(ok, S), [], ok.body);
  }
  const refused: [ReturnType<typeof msg>, RegExp, Partial<OutboundSettings>?][] = [
    [msg(body().replace(OPT_OUT, 'Cheers')), /opt-out line is missing/],
    [msg(body().replace(ADDRESS, '')), /postal address is not in the body/],
    [msg(), /no postal address/, { postalAddress: '' }],
    [msg(body().replace(ADDRESS, '123 Main Street, Anytown')), /placeholder/, { postalAddress: '123 Main Street, Anytown' }],
    // Plain text only.
    [msg(body('Hello <b>there</b>, how are you?')), /HTML/],
    [msg(body('Line one<br/>line two')), /HTML/],
    [msg(body('Fish &amp; chips?')), /HTML/],
    // Unfilled merge tags.
    [msg(body('Hi {{first_name}}, a question?')), /merge tag/],
    [msg(body('Hi [First Name], a question?')), /merge tag/],
    [msg(body('See LINK for more?')), /merge tag/],
    [msg(body(), 'for {{company}}'), /merge tag/],
    // At most about 120 words, not counting the footer.
    [msg(body(words(MAX_WORDS + 5))), /over the limit of 120/],
    // The only link allowed is a Company in a Box link; a host that only starts with ours is not ours.
    [msg(body('See https://evil.example.com/x for more?')), /not a Company in a Box link/],
    [msg(body('See www.other-site.org for more?')), /not a Company in a Box link/],
    [msg(body('See acme.io/pricing for more?')), /not a Company in a Box link/],
    [msg(body(`See ${S.publicBaseUrl}.evil.com/r/x ok?`)), /not a Company in a Box link/],
    [msg(body(), 'see bit.ly/abc'), /not a Company in a Box link/],
  ];
  for (const [m, re, over] of refused) has(messageProblems(m, { ...S, ...over }), re);
  // Only the outreach stage may draft without an address, and such a draft still cannot be sent.
  assert.deepEqual(messageProblems(msg(body().replace(ADDRESS, '(not set)')), { ...S, postalAddress: '' }, { draft: true }), []);
  // A live send refuses a link that only opens on this machine.
  const local = { ...S, publicBaseUrl: 'http://localhost:4747' };
  const m = msg(body('Here: http://localhost:4747/r/m_1'));
  assert.deepEqual(messageProblems(m, local), []);
  has(messageProblems(m, local, { live: true }), /only opens on this machine/);
});

const us = (email: string | null) => ({ email, country: 'United States' });

test('prospectProblems: a US work address passes; suppression (per workspace), free mail, bad addresses and other countries are refused', async () => {
  assert.deepEqual(await prospectProblems(us('dana@clean-co.test')), []);
  assert.deepEqual(await prospectProblems({ email: 'dana@clean-co2.test', country: 'USA' }), []);

  await insert('workspaces', { id: 'ws_other', name: 'Other', created_at: now() });
  await suppress('Gone@Left-Co.test', 'unsubscribe');
  has(await prospectProblems(us('gone@left-co.test')), /suppression list/);
  has(await prospectProblems(us('gone@left-co.test'), { workspaceId: 'ws_default' }), /suppression list/);
  assert.deepEqual(await prospectProblems(us('gone@left-co.test'), { workspaceId: 'ws_other' }), [], 'another workspace keeps its own list');

  for (const e of ['a@gmail.com', 'b@yahoo.co.uk', 'c@outlook.com', 'd@hotmail.fr', 'e@icloud.com', 'f@proton.me']) has(await prospectProblems(us(e)), /free or personal mailbox/);
  has(await prospectProblems(us(null)), /no email address/);
  has(await prospectProblems(us('not-an-address')), /not an email address/);
  has(await prospectProblems({ email: 'a@berlin-co.test', country: 'Germany' }), /in Germany/);
  for (const country of [null, '  ']) has(await prospectProblems({ email: 'a@nowhere-co.test', country }), /country unknown/);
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

test('sendingReady lists every reason live sending cannot happen', () => {
  assert.deepEqual(sendingReady(S), []);
  const cases: [Partial<OutboundSettings>, RegExp][] = [
    [{ sendMode: 'dry_run' }, /PIVOT_SEND_MODE/],
    [{ instantlySendingAccount: '' }, /INSTANTLY_SENDING_ACCOUNT/],
    [{ postalAddress: '' }, /OUTBOUND_POSTAL_ADDRESS/],
    [{ postalAddress: 'TBD' }, /OUTBOUND_POSTAL_ADDRESS/],
    [{ senderName: ' ' }, /SENDER_NAME/],
    [{ protectedDomains: ['pivot-test.dev'] }, /protected domain/],
  ];
  for (const [over, re] of cases) has(sendingReady({ ...S, ...over }), re);
  // The shared mailbox matters only when it is allowed; each test otherwise sends from its own.
  assert.deepEqual(sendingReady({ ...S, sharedSender: 'refuse', instantlySendingAccount: '' }), []);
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
// Send slots: the daily cap as a reservation. Each test starts from an empty day.

const clearDay = async () => {
  await run("DELETE FROM effects WHERE kind = 'send.slot'");
  await run("UPDATE messages SET sent_at = '2000-01-01T00:00:00.000Z' WHERE status = 'sent'");
};
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}_${i}`);
const markSent = (id: string) => run("UPDATE messages SET status = 'sent', sent_at = ? WHERE id = ?", now(), id);

test('slots are granted up to the cap, in order, and the rest are refused untouched; an email sent with no slot still counts', async () => {
  await clearDay();
  const r = await reserveSendSlots(ids('a', 5), { cap: 3 });
  assert.deepEqual([r.granted, r.refused], [['a_0', 'a_1', 'a_2'], ['a_3', 'a_4']]);
  assert.equal(await sendSlotsUsedToday(), 3);
  assert.deepEqual((await reserveSendSlots(['later'], { cap: 3 })).granted, [], 'the day is full for everyone');
  await messageTo('today@cap-co.test', 0);
  assert.equal(await sendSlotsUsedToday(), 4);
});

test('asking again for the same messages takes nothing: a retried send never counts twice', async () => {
  await clearDay();
  await reserveSendSlots(ids('b', 4), { cap: 10 });
  for (let i = 0; i < 3; i++) assert.equal((await reserveSendSlots(ids('b', 4), { cap: 10 })).granted.length, 4);
  assert.equal(await sendSlotsUsedToday(), 4);
  // A message that holds a slot and is then marked sent is one, not two.
  const sentId = await messageTo('slot@once-co.test', 0, 'held');
  await reserveSendSlots([sentId], { cap: 10 });
  await markSent(sentId);
  assert.equal(await sendSlotsUsedToday(), 5);
});

test('many callers at once never pass the cap between them', async () => {
  await clearDay();
  const cap = 20;
  // 30 workers, each wanting 3 slots for its own test, all at the same moment; then the same again.
  const reserveAll = () => Promise.all(Array.from({ length: 30 }, (_, w) => reserveSendSlots(ids(`w${w}`, 3), { cap })));
  const results = await reserveAll();
  const granted = results.flatMap((r) => r.granted);
  assert.equal(granted.length, cap, 'exactly the cap, not one more');
  assert.equal(new Set(granted).size, cap);
  assert.equal(results.flatMap((r) => r.refused).length, 30 * 3 - cap);
  assert.equal(await sendSlotsUsedToday(), cap);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM effects WHERE kind = 'send.slot' AND status = 'done'"), cap);
  assert.deepEqual((await reserveAll()).flatMap((r) => r.granted).sort(), [...granted].sort(), 'trying again changes nothing');
  assert.equal(await sendSlotsUsedToday(), cap);
});

test('a released slot is free again; the slot of a sent message is never released', async () => {
  await clearDay();
  const held = await messageTo('release@slot-co.test', 0, 'held');
  const sent = await messageTo('keep@slot-co.test', 0, 'held');
  await reserveSendSlots([held, sent], { cap: 2 });
  await markSent(sent);
  await releaseSendSlot(held, 'a guard refused it');
  await releaseSendSlot(sent, 'by mistake');
  assert.equal(await sendSlotsUsedToday(), 1);
  assert.deepEqual((await reserveSendSlots(['next'], { cap: 2 })).granted, ['next']);
  // A released message can take a slot again later, while there is room.
  assert.deepEqual((await reserveSendSlots([held], { cap: 3 })).granted, [held]);
});

test('a slot left over from yesterday is moved to today only if today has room', async () => {
  await clearDay();
  await reserveSendSlots(['stale_1', 'stale_2'], { cap: 5, now: new Date(Date.now() - 86_400_000) });
  assert.equal(await sendSlotsUsedToday(), 0, "yesterday's reservations do not count today");
  await reserveSendSlots(['fresh'], { cap: 2 });
  const r = await reserveSendSlots(['stale_1', 'stale_2'], { cap: 2 });
  assert.deepEqual([r.granted, r.refused], [['stale_1'], ['stale_2']]);
  assert.equal(await sendSlotsUsedToday(), 2);
});
