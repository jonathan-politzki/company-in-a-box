import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb, one, run } from '../core/db';
import { MAX_FACTS, MAX_FACT_CHARS, factsUsed, getSenderProfile, setSenderProfile, unsupportedSenderClaims, type SenderProfile } from './sender';

after(() => closeDb());

const PROFILE: SenderProfile = {
  name: 'Sam Rivera',
  role: 'Founder',
  company: 'Northbound',
  facts: ['I ran dispatch at a regional freight broker for six years.', 'I have personally booked more than 4,000 loads.'],
};

test('a profile is stored per workspace, tidied, and read back; there is none until one is set', async () => {
  assert.equal(await getSenderProfile(), null);
  await setSenderProfile({ ...PROFILE, name: '  Sam   Rivera ', facts: [` ${PROFILE.facts[0]}\n`, PROFILE.facts[1], PROFILE.facts[1].toUpperCase()] });
  assert.deepEqual(await getSenderProfile(), { ...PROFILE, facts: [PROFILE.facts[0], PROFILE.facts[1].toUpperCase()] }, 'trimmed, one line each, the same fact held once');
  assert.equal(await getSenderProfile('ws_other'), null, 'another workspace has its own');
  assert.ok(await one("SELECT 1 AS x FROM settings WHERE key = 'sender_profile:ws_default'"));

  // Setting again replaces it.
  await setSenderProfile({ ...PROFILE, company: '', facts: [PROFILE.facts[1]] }, 'ws_other');
  await setSenderProfile(PROFILE);
  assert.deepEqual(await getSenderProfile(), PROFILE);
  assert.deepEqual(await getSenderProfile('ws_other'), { ...PROFILE, company: '', facts: [PROFILE.facts[1]] });
});

test('a profile that could put something untrue or unsendable in an email is refused, and the stored one is left alone', async () => {
  await setSenderProfile(PROFILE);
  const bad: [Partial<SenderProfile>, RegExp][] = [
    [{ name: ' ' }, /name is required/],
    [{ role: '' }, /role is required/],
    [{ facts: Array.from({ length: MAX_FACTS + 1 }, (_, i) => `I have shipped product number ${i} to market.`) }, /At most 8 facts/],
    [{ facts: [`I ${'really '.repeat(40)}ran dispatch.`] }, new RegExp(`at most ${MAX_FACT_CHARS} characters`)],
    [{ facts: ['See https://example.com/about for my background.'] }, /must not contain a link/],
    [{ facts: ['I worked at {{company}} for years.'] }, /plain text/],
    [{ facts: ['Founder'] }, /whole statement/],
    [{ company: '<b>Northbound</b>' }, /plain text/],
  ];
  for (const [over, why] of bad) await assert.rejects(setSenderProfile({ ...PROFILE, ...over }), why);
  assert.deepEqual(await getSenderProfile(), PROFILE);

  // Something else wrote the row by hand: it is not read as a profile.
  await run("UPDATE settings SET value = ? WHERE key = 'sender_profile:ws_default'", JSON.stringify({ name: 'X', facts: 'not a list' }));
  assert.equal(await getSenderProfile(), null);
  await run("UPDATE settings SET value = 'not json' WHERE key = 'sender_profile:ws_default'");
  assert.equal(await getSenderProfile(), null);
});

test('factsUsed finds a fact only as it was written', () => {
  const body = `Hi Pat,\n\nA bit about me: i ran dispatch at a regional\nfreight broker for six years, and I'm starting a company.`;
  assert.deepEqual(factsUsed(body, PROFILE), [PROFILE.facts[0]], 'case, line breaks and the closing full stop aside');
  assert.deepEqual(factsUsed('I ran dispatch at a freight broker for six years.', PROFILE), [], 'a word dropped is not the fact');
  assert.deepEqual(factsUsed('I ran dispatch at a regional freight broker for seven years.', PROFILE), []);
  assert.deepEqual(factsUsed(body, null), []);
});

test('unsupportedSenderClaims passes honest sentences and facts as written, and names what the profile does not carry', () => {
  const honest = [
    "Hi {{first_name}},\n\nI'm Sam, a founder. I ran dispatch at a regional freight broker for six years. I'm starting a company to solve problems for people who run operations at brokers like {{company}}, and I haven't built anything yet.\n\nWhich recurring task eats the most of your week?",
    "Hi {{first_name}},\n\nI'm a founder exploring an idea about support replies, and I'm writing to you because you run support at {{company}}.\n\nMy guess is that new agents spend their first months rewriting the same answers. How do you handle repeated answers today?",
    'I have not built anything yet. We have built nothing so far. How many years has your team used the current system?',
    'For context, I have personally booked more than 4,000 loads',
  ];
  for (const text of honest) assert.deepEqual(unsupportedSenderClaims(text, PROFILE), [], text);

  const invented = [
    'I spent a decade at Google.',
    'I previously led operations at a top-ten brokerage.',
    "I'm a former VP of Operations.",
    'As an ex-McKinsey consultant I see this a lot.',
    'I have 12 years of experience in logistics.',
    'We work with brokers like yours.',
    'Our customers cut check calls in half.',
    "We're backed by Y Combinator.",
    'I co-founded and sold a TMS company.',
    'My background in freight tech goes back a long way.',
    'I ran dispatch at a regional freight broker for nearly a decade.',
    'I ran dispatch at Coyote for six years.',
  ];
  for (const text of invented) {
    assert.equal(unsupportedSenderClaims(`Hi {{first_name}},\n\n${text}\n\nWhat takes the most time?`, PROFILE).length, 1, text);
    assert.equal(unsupportedSenderClaims(text, null).length, 1, `${text} (no profile)`);
  }
  // A true fact does not excuse what is added after it.
  const out = unsupportedSenderClaims(`${PROFILE.facts[0]} I also managed a team of forty.`, PROFILE);
  assert.equal(out.length, 1);
  assert.match(out[0], /managed a team of forty/);
});
