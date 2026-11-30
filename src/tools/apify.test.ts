import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb as closeDbAfterTests } from '../db';
import { UncertainEffectError, isDefiniteFailure, type EffectRow } from '../effects';
import { deps as http, resetBreaker } from '../http';
import type { Icp } from '../types';
import {
  APIFY_PAGE_SIZE,
  APIFY_PEOPLE_ACTOR,
  ApifyAuthError,
  ApifySpendCapError,
  apifyMaxUsdPerDay,
  apifySpentUsd,
  countKey,
  icpToInput,
  makeApify,
  reserveApifySpend,
  searchKey,
  toPerson,
} from './apify';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

const ICP: Icp = {
  summary: 'Heads of support at B2B SaaS companies',
  titles: ['head of support', 'director of customer support'],
  seniorities: ['Director', 'VP', 'c-suite', 'wizard'],
  industries: ['SaaS', 'Internet'],
  companySizes: ['51,200', '201,500', '11,20', 'big'],
  locations: ['USA'],
  keywords: ['customer support'],
};
/** A search of its own for each test: the ledger is shared by the whole file. */
let n = 0;
const icp = (): Icp => ({ ...ICP, titles: [`head of support ${++n}`] });
/** A day of its own for each test, so one test's spend does not count against another's ceiling. */
const dayFor = () => `2031-01-${String(++n).padStart(2, '0')}`;
const clock = (day: string) => () => new Date(`${day}T12:00:00.000Z`);

/** A lead in the shape the actor answered live (2026-11-29). */
const lead = (id: string, over: Record<string, unknown> = {}) => ({
  firstName: 'Pat',
  lastName: `Lee${id}`,
  fullName: `Pat Lee${id}`,
  title: 'Head of Support',
  position: 'head of support',
  seniority: 'director',
  email: `Pat.${id}@acme${id}.test`,
  emailStatus: 'deliverable',
  phone: '+1 555 0100',
  linkedinUrl: `linkedin.com/in/Pat-${id}`,
  personCountry: 'United States',
  companyName: `Acme ${id}`,
  companyDomain: `acme${id}.test`,
  companySize: 120,
  rowType: 'lead',
  ...over,
});
const leads = (from: number, count: number) => Array.from({ length: count }, (_, i) => lead(String(from + i)));

interface Seen { url: URL; init: RequestInit; body: any }
/** Replaces the fetch of the shared HTTP client, so the real request path (timeouts, retries, breaker) is what runs. */
function fakeActor(answer: (body: any, nth: number) => { status?: number; body: unknown } | Error) {
  const seen: Seen[] = [];
  http.fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : null;
    seen.push({ url, init, body });
    const a = answer(body, seen.length);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status ?? 201, headers: { 'content-type': 'application/json' } });
  };
  return { seen, runs: () => seen.filter((s) => !s.body.countOnly), counts: () => seen.filter((s) => s.body.countOnly) };
}
/** An actor holding `total` people: answers counts, and pages by offset. */
const actorWith = (total: number, each: (id: string) => Record<string, unknown> = () => ({})) =>
  fakeActor((body) => {
    if (body.countOnly) return { body: [{ count: total, filters: {}, notCharged: true }] };
    const from = body.customOffset ?? 0;
    return { body: leads(from, Math.max(0, Math.min(body.totalResults, total - from))).map((l) => ({ ...l, ...each(String(l.lastName).slice(3)) })) };
  });
const effectRows = (key: string) => all<EffectRow>('SELECT * FROM effects WHERE idempotency_key = ?', key);
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

beforeEach(async () => {
  http.sleep = async () => {};
  await resetBreaker('apify');
});

test('an ICP becomes the actor input: verified emails only, closed lists respected, and relaxing drops tags, then seniorities', () => {
  const full = icpToInput(ICP, 0);
  assert.deepEqual(full.personTitleIncludes, ['head of support', 'director of customer support']);
  assert.equal(full.includeTitleVariants, true);
  // The actor's seniority list is closed: known words are mapped onto it, unknown ones are dropped, never sent.
  assert.deepEqual(full.seniorityIncludes, ['director', 'vp', 'c_suite']);
  assert.equal(full.roleMatchMode, 'all', 'a prospect has the title and the level, not either');
  assert.deepEqual(full.personLocationCountryIncludes, ['United States']);
  // "11,20" reads as the bucket that holds it; "big" is not a range and is dropped.
  assert.deepEqual(full.companySizeIncludes, ['11-50', '51-200', '201-500']);
  // A tag that is one of the actor's industries is sent as one; the rest are keywords.
  assert.deepEqual(full.companyIndustryIncludes, ['Computer Software', 'Internet']);
  assert.deepEqual(full.companyKeywordIncludes, ['saas', 'customer support']);
  assert.equal(full.companyMatchMode, 'any');
  assert.equal(full.hasEmail, true);
  assert.deepEqual(full.emailStatusIncludes, ['verified']);
  assert.ok(!('totalResults' in full) && !('customOffset' in full), 'paging is not part of what names a search');

  const one = icpToInput(ICP, 1);
  assert.ok(!('companyIndustryIncludes' in one) && !('companyKeywordIncludes' in one) && !('companyMatchMode' in one));
  assert.deepEqual(one.seniorityIncludes, ['director', 'vp', 'c_suite']);
  const two = icpToInput(ICP, 2);
  assert.ok(!('seniorityIncludes' in two) && !('roleMatchMode' in two));
  assert.deepEqual(Object.keys(two), ['personTitleIncludes', 'includeTitleVariants', 'personLocationCountryIncludes', 'companySizeIncludes', 'hasEmail', 'emailStatusIncludes']);
  assert.deepEqual(two.emailStatusIncludes, ['verified'], 'every level asks for verified emails only');

  assert.deepEqual(icpToInput({ ...ICP, locations: [] }, 2).personLocationCountryIncludes, ['United States']);
  assert.notEqual(searchKey(full, 0, 1), searchKey(one, 1, 1));
  assert.match(searchKey(full, 0, 3), /^apify\.people\.search:[0-9a-f]{16}:r0:p3$/);
  assert.equal(searchKey(icpToInput(ICP, 0), 0, 1), searchKey(full, 0, 1), 'the same ICP is the same search');
});

test('a person keeps an email only when the vendor marks it deliverable and it is a work address', () => {
  const p = toPerson(lead('7'))!;
  assert.deepEqual(p, {
    id: 'li:pat-7',
    name: 'Pat Lee7',
    firstName: 'Pat',
    title: 'Head of Support',
    company: 'Acme 7',
    domain: 'acme7.test',
    linkedinUrl: 'https://www.linkedin.com/in/pat-7',
    country: 'United States',
    email: 'pat.7@acme7.test',
    emailStatus: 'deliverable',
  });
  assert.ok(!JSON.stringify(p).includes('555'), 'the phone number is not kept');

  for (const status of ['catch_all', 'pattern_match', 'unverified', 'unavailable', '', null]) {
    const q = toPerson(lead('8', { emailStatus: status }))!;
    assert.equal(q.email, null, `an address marked "${status}" is not used`);
    assert.match(q.emailStatus, /^not verified/);
  }
  assert.equal(toPerson(lead('9', { email: 'pat@gmail.com' }))!.email, null);
  assert.match(toPerson(lead('9', { email: 'pat@gmail.com' }))!.emailStatus, /free mail/);
  // No address is ever put together from a name and a domain.
  const none = toPerson(lead('10', { email: null }))!;
  assert.equal(none.email, null);
  assert.equal(none.emailStatus, 'no email returned');
  assert.ok(!JSON.stringify(none).includes('@'));

  // Without a profile address the id is a hash of the email, never the email.
  const hashed = toPerson(lead('11', { linkedinUrl: null }))!;
  assert.match(hashed.id, /^em:[0-9a-f]{24}$/);
  assert.equal(hashed.linkedinUrl, null);
  assert.equal(toPerson(lead('12', { linkedinUrl: null, email: null })), null, 'nothing to know them by');
  assert.equal(toPerson({ rowType: 'notice', message: 'limit reached' }), null);
  assert.equal(toPerson({ count: 3 }), null);
});

test('a search is one bounded run through the ledger: token in the header, a hard charge cap, and its real cost recorded', async () => {
  const day = dayFor();
  const lines: string[] = [];
  const { seen, runs, counts } = actorWith(60);
  const client = makeApify({ token: 'apify_api_SECRETVALUE', maxUsdPerDay: 2, now: clock(day), log: (l) => lines.push(l) });
  const mine = icp();
  const input = icpToInput(mine, 0);

  const res = await client.searchPeople(mine, { page: 1, relax: 0 });
  assert.equal(res.people.length, APIFY_PAGE_SIZE);
  assert.ok(res.people.every((p) => p.email && p.emailStatus === 'deliverable'));
  assert.equal(res.total, 60);
  assert.equal(res.more, true);
  assert.equal(res.leadsCharged, 25);
  // 25 leads at 0.001, a run fee of 0.00001 for the run and one for the count.
  assert.ok(near(res.costUsd, 0.02502), String(res.costUsd));

  assert.equal(counts().length, 1);
  assert.equal(runs().length, 1);
  const call = runs()[0];
  assert.equal(call.url.pathname, `/v2/acts/${APIFY_PEOPLE_ACTOR}/run-sync-get-dataset-items`);
  assert.equal(call.init.method, 'POST');
  assert.equal((call.init.headers as Record<string, string>).authorization, 'Bearer apify_api_SECRETVALUE');
  assert.ok(!call.url.toString().includes('SECRETVALUE'), 'the token is never in the address');
  assert.equal(call.url.searchParams.get('maxTotalChargeUsd'), '0.02501', 'the run cannot be charged more than its worst case');
  assert.equal(call.url.searchParams.get('maxItems'), '25');
  assert.deepEqual([call.body.totalResults, call.body.customOffset, call.body.dontSaveProgress], [25, 0, true]);
  assert.deepEqual(call.body.emailStatusIncludes, ['verified']);
  assert.equal(counts()[0].url.searchParams.get('maxTotalChargeUsd'), '0.00101', "the least the actor accepts");

  const [row] = await effectRows(searchKey(input, 0, 1));
  assert.equal(row.kind, 'apify.people.search');
  assert.equal(row.provider, 'apify');
  assert.equal(row.status, 'done');
  assert.ok(near(row.cost_usd, 0.02501));
  const asked = JSON.parse(row.request_json ?? 'null');
  assert.deepEqual([asked.actor, asked.relax, asked.page, asked.offset, asked.limit], [APIFY_PEOPLE_ACTOR, 0, 1, 0, 25]);
  assert.ok(!(row.request_json ?? '').includes('@') && !(row.request_json ?? '').includes('SECRETVALUE'));
  const [count] = await effectRows(countKey(input, 0, day));
  assert.equal(count.status, 'done');
  assert.ok(near(count.cost_usd, 0.00001));
  assert.ok(near(await apifySpentUsd(day), 0.02502), 'the reservations were settled to what the runs cost');
  assert.ok(!lines.join('\n').includes('@') && !lines.join('\n').includes('Lee') && !lines.join('\n').includes('SECRETVALUE'), 'the log names nobody');

  // Asked again (a retried stage, another worker, another test with the same ICP): the stored page, no run, no charge.
  const again = await client.searchPeople(mine, { page: 1, relax: 0 });
  assert.deepEqual(again.people, res.people);
  assert.deepEqual([again.leadsCharged, again.costUsd], [0, 0]);
  assert.equal(seen.length, 2, 'nothing more was sent');
  assert.ok(near(await apifySpentUsd(day), 0.02502));

  // The next page is its own entry, at its own offset; a different relax level is a different search.
  const second = await client.searchPeople(mine, { page: 2, relax: 0 });
  assert.equal(runs()[1].body.customOffset, 25);
  assert.equal(second.people[0].id, 'li:pat-25');
  assert.equal(counts().length, 1, 'the count is asked once a day');
  const last = await client.searchPeople(mine, { page: 3, relax: 0 });
  assert.deepEqual([last.people.length, last.more, last.leadsCharged], [10, false, 10]);
  assert.ok(near(last.costUsd, 0.01001), 'a short page is settled to what came back');
  const beyond = await client.searchPeople(mine, { page: 4, relax: 0 });
  assert.deepEqual([beyond.people.length, beyond.more, beyond.costUsd], [0, false, 0]);
  assert.equal(runs().length, 3, 'a page past the count is not run');
  await client.searchPeople(mine, { page: 1, relax: 2 });
  assert.equal((await effectRows(searchKey(icpToInput(mine, 2), 2, 1))).length, 1);
});

test('people without a verified work email are charged for, counted as skipped, and not handed on', async () => {
  const day = dayFor();
  actorWith(4, (id) => (id === '1' ? { emailStatus: 'catch_all' } : id === '2' ? { email: 'pat@gmail.com' } : {}));
  const res = await makeApify({ token: 't', now: clock(day) }).searchPeople(icp(), {});
  assert.deepEqual(res.people.map((p) => p.id), ['li:pat-0', 'li:pat-3']);
  assert.equal(res.skipped, 2);
  assert.equal(res.leadsCharged, 4);
  assert.ok(near(res.costUsd, 0.00402));
});

test('nobody fits: the count answers 0 and no paid run is started', async () => {
  const day = dayFor();
  const { runs, counts } = actorWith(0);
  const res = await makeApify({ token: 't', now: clock(day) }).searchPeople(icp(), { page: 1 });
  assert.deepEqual([res.people.length, res.total, res.more, res.leadsCharged], [0, 0, false, 0]);
  assert.equal(counts().length, 1);
  assert.equal(runs().length, 0);
  assert.ok(near(await apifySpentUsd(day), 0.00001));
});

test('pages the caller already holds in full are passed over without a charge, so a top-up reaches new people', async () => {
  const day = dayFor();
  const { runs } = actorWith(200);
  const client = makeApify({ token: 't', now: clock(day) });
  const mine = icp();
  const first = await client.searchPeople(mine, { page: 1 });
  const second = await client.searchPeople(mine, { page: 2 });
  assert.equal(runs().length, 2);

  // A later run of the stage holds everyone on page 1 and some of page 2.
  const held = [...first.people.map((p) => p.id), ...second.people.slice(0, 5).map((p) => p.id)];
  const topUp = await client.searchPeople(mine, { page: 1, exclude: held });
  assert.equal(topUp.page, 2, 'page 1 is all known, so "the first page" is page 2');
  assert.deepEqual([topUp.leadsCharged, topUp.costUsd], [0, 0]);
  assert.equal(runs().length, 2);
  const next = await client.searchPeople(mine, { page: 2, exclude: held });
  assert.equal(next.page, 3);
  assert.equal(runs().length, 3);
  assert.equal(runs()[2].body.customOffset, 50);
  // Ids from elsewhere pass nothing over.
  assert.equal((await client.searchPeople(mine, { page: 1, exclude: ['li:somebody-else'] })).page, 1);
});

test('the day ceiling is kept in the database: a run that would pass it is refused before anything is sent', async () => {
  const day = dayFor();
  const { seen } = actorWith(100);
  // Room for the count (reserved at the actor's floor, 0.00101) and one page (0.02501), not for a second page.
  const client = makeApify({ token: 't', maxUsdPerDay: 0.03, now: clock(day) });
  const mine = icp();
  await client.searchPeople(mine, { page: 1 });
  assert.ok(near(await apifySpentUsd(day), 0.02502));

  const err = await client.searchPeople(mine, { page: 2 }).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof ApifySpendCapError && err instanceof ApifyAuthError);
  assert.ok(isDefiniteFailure(err), 'nothing was run');
  assert.match(err.message, /spend ceiling for today is reached: \$0\.0250 is counted and this run could cost up to \$0\.0250, past the ceiling of \$0\.03 a day \(PIVOT_APIFY_MAX_USD_PER_DAY\)/);
  assert.equal(seen.length, 2, 'the refused run was never sent');
  assert.ok(near(await apifySpentUsd(day), 0.02502), 'a refused run counts nothing');
  const [row] = await effectRows(searchKey(icpToInput(mine, 0), 0, 2));
  assert.equal(row.status, 'failed', 'so it may be tried again');

  // The next day, or a higher ceiling, lets the same page through, once.
  const tomorrow = makeApify({ token: 't', maxUsdPerDay: 0.03, now: clock(dayFor()) });
  assert.equal((await tomorrow.searchPeople(mine, { page: 2 })).leadsCharged, 25);
  assert.equal((await effectRows(searchKey(icpToInput(mine, 0), 0, 2)))[0].status, 'done');

  // A ceiling of 0 buys nothing at all.
  const zero = dayFor();
  await assert.rejects(makeApify({ token: 't', maxUsdPerDay: 0, now: clock(zero) }).searchPeople(icp(), {}), ApifySpendCapError);
  assert.equal(await apifySpentUsd(zero), 0);
});

test('two callers at once cannot pass the ceiling together', async () => {
  const day = dayFor();
  const got = await Promise.all([reserveApifySpend(0.6, 1, day), reserveApifySpend(0.6, 1, day)]);
  assert.deepEqual([...got].sort(), [false, true], 'exactly one is let through');
  assert.ok(near(await apifySpentUsd(day), 0.6));
  assert.equal(await reserveApifySpend(0.4, 1, day), true, 'up to the ceiling, not past it');
  assert.equal(await reserveApifySpend(0.000001, 1, day), false);
  assert.ok(near(await apifySpentUsd(day), 1));

  // The same through the client: two workers, two different pages, room for one.
  const d2 = dayFor();
  const { runs } = actorWith(500);
  const mine = icp();
  const a = makeApify({ token: 't', maxUsdPerDay: 0.04, now: clock(d2) });
  const b = makeApify({ token: 't', maxUsdPerDay: 0.04, now: clock(d2) });
  await a.searchPeople(mine, { page: 1 }); // 0.02502 counted; one more page (0.02501) does not fit
  const both = await Promise.allSettled([a.searchPeople(mine, { page: 2 }), b.searchPeople(mine, { page: 3 })]);
  assert.deepEqual(both.map((r) => r.status), ['rejected', 'rejected']);
  assert.equal(runs().length, 1);

  const d3 = dayFor();
  const c = makeApify({ token: 't', maxUsdPerDay: 0.06, now: clock(d3) });
  const d = makeApify({ token: 't', maxUsdPerDay: 0.06, now: clock(d3) });
  const other = icp();
  await c.searchPeople(other, { page: 1 }); // 0.02502 counted; exactly one more page fits under 0.06
  const racing = await Promise.allSettled([c.searchPeople(other, { page: 2 }), d.searchPeople(other, { page: 3 })]);
  assert.deepEqual(racing.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.ok(racing.find((r) => r.status === 'rejected')!.reason instanceof ApifySpendCapError);
  assert.ok((await apifySpentUsd(d3)) <= 0.06);
});

test('two callers asking for the same page pay for it once', async () => {
  const day = dayFor();
  const { runs } = actorWith(80);
  const mine = icp();
  const a = makeApify({ token: 't', now: clock(day) });
  await a.searchPeople(mine, { page: 1 });
  const both = await Promise.allSettled([a.searchPeople(mine, { page: 2 }), makeApify({ token: 't', now: clock(day) }).searchPeople(mine, { page: 2 })]);
  assert.equal(runs().length, 2, 'page 2 ran once');
  assert.ok(both.some((r) => r.status === 'fulfilled'));
  assert.ok(near(await apifySpentUsd(day), 0.05003));
});

test('a refusal gives the reservation back and says what to fix; an unknown outcome keeps it and stops for a person', async () => {
  const day = dayFor();
  const client = makeApify({ token: 'bad', now: clock(day) });
  const refuse = (status: number, type: string, message = 'no') => fakeActor(() => ({ status, body: { error: { type, message } } }));

  refuse(401, 'user-or-token-not-found');
  const mine = icp();
  await assert.rejects(client.searchPeople(mine, {}), (e: unknown) => e instanceof ApifyAuthError && e.status === 401 && /APIFY_TOKEN/.test(e.message) && !/bad/.test(e.message) && isDefiniteFailure(e));
  assert.equal(await apifySpentUsd(day), 0, 'nothing ran, so nothing is counted');

  refuse(402, 'not-enough-usage-to-run-paid-actor', 'Monthly usage hard limit exceeded');
  await assert.rejects(client.searchPeople(mine, {}), (e: unknown) => e instanceof ApifyAuthError && e.status === 402 && /Monthly usage hard limit exceeded/.test(e.message) && /Billing/.test(e.message));
  refuse(403, 'insufficient-permissions');
  await assert.rejects(client.searchPeople(mine, {}), (e: unknown) => e instanceof ApifyAuthError && e.status === 403);
  refuse(404, 'record-not-found');
  await assert.rejects(client.searchPeople(mine, {}), (e: unknown) => e instanceof ApifyAuthError && e.status === 404 && /renamed or withdrawn/.test(e.message));
  refuse(400, 'invalid-input', 'Input is not valid: Field input.personLocationCountryIncludes.0 must be equal to one of the allowed values');
  await assert.rejects(client.searchPeople(mine, {}), (e: unknown) => e instanceof ApifyAuthError && e.status === 400 && /did not accept this ICP.*personLocationCountryIncludes/.test(e.message));
  assert.equal(await apifySpentUsd(day), 0);

  // The count works, then the paid run is lost: it may have run and been charged.
  let lost: 'timeout' | 'failed-run' | null = 'timeout';
  const { runs } = fakeActor((body) => {
    if (body.countOnly) return { body: [{ count: 90 }] };
    if (lost === 'timeout') return Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (lost === 'failed-run') return { status: 400, body: { error: { type: 'run-failed', message: 'The run failed' } } };
    return { body: leads(body.customOffset, 25) };
  });
  await assert.rejects(client.searchPeople(mine, {}), UncertainEffectError);
  assert.ok(near(await apifySpentUsd(day), 0.02502), 'the worst case stays counted');
  await assert.rejects(client.searchPeople(mine, {}), UncertainEffectError);
  assert.equal(runs().length, 1, 'the run with the unknown outcome is never sent again');
  assert.equal((await effectRows(searchKey(icpToInput(mine, 0), 0, 1)))[0].status, 'uncertain');

  // A run that started and then failed is a 400 from Apify, and is not taken as "nothing happened".
  lost = 'failed-run';
  const other = icp();
  await assert.rejects(client.searchPeople(other, {}), UncertainEffectError);
  assert.ok(near(await apifySpentUsd(day), 0.05004));
  // Another page of the same search is unaffected.
  lost = null;
  assert.equal((await client.searchPeople(other, { page: 2 })).leadsCharged, 25);
});

test('without a token nothing is sent, and the ceiling is read from the environment', async () => {
  const { seen } = actorWith(10);
  const client = makeApify({ token: '' });
  assert.equal(client.configured, false);
  await assert.rejects(client.searchPeople(icp(), {}), (e: unknown) => e instanceof ApifyAuthError && /APIFY_TOKEN is not set/.test(e.message));
  assert.equal(seen.length, 0);
  assert.equal(makeApify({ token: 'x' }).configured, true);

  assert.equal(apifyMaxUsdPerDay({}), 2);
  assert.equal(apifyMaxUsdPerDay({ PIVOT_APIFY_MAX_USD_PER_DAY: ' 0.5 ' }), 0.5);
  assert.equal(apifyMaxUsdPerDay({ PIVOT_APIFY_MAX_USD_PER_DAY: '0' }), 0);
  assert.equal(apifyMaxUsdPerDay({ PIVOT_APIFY_MAX_USD_PER_DAY: 'lots' }), 2);
  assert.equal(apifyMaxUsdPerDay({ PIVOT_APIFY_MAX_USD_PER_DAY: '-1' }), 2);
});
