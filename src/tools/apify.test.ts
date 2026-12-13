import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb } from '../core/db';
import { UncertainEffectError, isDefiniteFailure, type EffectRow } from '../core/effects';
import type { Icp } from '../core/types';
import { APIFY_PAGE_SIZE, APIFY_PEOPLE_ACTOR, ApifyAuthError, ApifySpendCapError, apifyMaxUsdPerDay, apifySpentUsd, countKey, icpToInput, makeApify, reserveApifySpend, searchKey, toPerson } from './apify';
import { fakeFetch, ICP as BASE, timeout, useProviders, type Answer, type Seen } from './testkit';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

useProviders('apify');

const ICP: Icp = { ...BASE, industries: ['SaaS', 'Internet'], companySizes: ['51,200', '201,500', '11,20', 'big'] };
/** A search of its own for each test, and a day of its own: the ledger and the spend rows are shared by the whole file. */
let n = 0;
const icp = (): Icp => ({ ...ICP, titles: [`head of support ${++n}`] });
const dayFor = () => `2031-01-${String(++n).padStart(2, '0')}`;
const clock = (day: string) => () => new Date(`${day}T12:00:00.000Z`);

/** A lead in the shape the actor answered live (2026-11-29). */
const lead = (id: string, over: Record<string, unknown> = {}) => ({
  firstName: 'Pat', lastName: `Lee${id}`, fullName: `Pat Lee${id}`, title: 'Head of Support', position: 'head of support', seniority: 'director',
  email: `Pat.${id}@acme${id}.test`, emailStatus: 'deliverable', phone: '+1 555 0100', linkedinUrl: `linkedin.com/in/Pat-${id}`,
  personCountry: 'United States', companyName: `Acme ${id}`, companyDomain: `acme${id}.test`, companySize: 120, rowType: 'lead', ...over,
});
const leads = (from: number, count: number) => Array.from({ length: count }, (_, i) => lead(String(from + i)));

function fakeActor(answer: (body: any) => Answer) {
  const { seen } = fakeFetch((s: Seen) => answer(s.body));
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

test('an ICP becomes the actor input: verified emails only, closed lists respected, and relaxing drops tags, then seniorities', () => {
  const full = icpToInput(ICP, 0);
  assert.deepEqual(full.personTitleIncludes, ['head of support', 'director of customer support']);
  assert.equal(full.includeTitleVariants, true);
  // The seniority list is closed: known words are mapped onto it, unknown ones are dropped, never sent.
  assert.deepEqual(full.seniorityIncludes, ['director', 'vp', 'c_suite']);
  assert.equal(full.roleMatchMode, 'all', 'a prospect has the title and the level, not either');
  assert.deepEqual(full.personLocationCountryIncludes, ['United States']);
  // "11,20" reads as the bucket that holds it; "big" is not a range and is dropped.
  assert.deepEqual(full.companySizeIncludes, ['11-50', '51-200', '201-500']);
  // A tag that is one of the actor's industries is sent as one; the rest are keywords.
  assert.deepEqual(full.companyIndustryIncludes, ['Computer Software', 'Internet']);
  assert.deepEqual(full.companyKeywordIncludes, ['saas', 'customer support']);
  assert.deepEqual([full.companyMatchMode, full.hasEmail, full.emailStatusIncludes], ['any', true, ['verified']]);
  assert.ok(!('totalResults' in full) && !('customOffset' in full), 'paging is not part of what names a search');

  const one = icpToInput(ICP, 1);
  assert.ok(!('companyIndustryIncludes' in one) && !('companyKeywordIncludes' in one) && !('companyMatchMode' in one));
  assert.deepEqual(one.seniorityIncludes, ['director', 'vp', 'c_suite']);
  const two = icpToInput(ICP, 2);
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
    id: 'li:pat-7', name: 'Pat Lee7', firstName: 'Pat', title: 'Head of Support', company: 'Acme 7', domain: 'acme7.test',
    linkedinUrl: 'https://www.linkedin.com/in/pat-7', country: 'United States', email: 'pat.7@acme7.test', emailStatus: 'deliverable',
  });
  assert.ok(!JSON.stringify(p).includes('555'), 'the phone number is not kept');

  for (const status of ['catch_all', 'pattern_match', 'unverified', 'unavailable', '', null]) {
    const q = toPerson(lead('8', { emailStatus: status }))!;
    assert.equal(q.email, null, `an address marked "${status}" is not used`);
    assert.match(q.emailStatus, /^not verified/);
  }
  const free = toPerson(lead('9', { email: 'pat@gmail.com' }))!;
  assert.equal(free.email, null);
  assert.match(free.emailStatus, /free mail/);
  // No address is ever put together from a name and a domain.
  const none = toPerson(lead('10', { email: null }))!;
  assert.deepEqual([none.email, none.emailStatus], [null, 'no email returned']);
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
  assert.deepEqual([res.total, res.more, res.leadsCharged], [60, true, 25]);
  // 25 leads at 0.001, a run fee of 0.00001 for the run and one for the count.
  assert.ok(near(res.costUsd, 0.02502), String(res.costUsd));

  assert.deepEqual([counts().length, runs().length], [1, 1]);
  const call = runs()[0];
  assert.equal(call.url.pathname, `/v2/acts/${APIFY_PEOPLE_ACTOR}/run-sync-get-dataset-items`);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.headers.authorization, 'Bearer apify_api_SECRETVALUE');
  assert.ok(!call.url.toString().includes('SECRETVALUE'), 'the token is never in the address');
  assert.equal(call.url.searchParams.get('maxTotalChargeUsd'), '0.02501', 'the run cannot be charged more than its worst case');
  assert.equal(call.url.searchParams.get('maxItems'), '25');
  assert.deepEqual([call.body.totalResults, call.body.customOffset, call.body.dontSaveProgress], [25, 0, true]);
  assert.deepEqual(call.body.emailStatusIncludes, ['verified']);
  assert.equal(counts()[0].url.searchParams.get('maxTotalChargeUsd'), '0.00101', 'the least the actor accepts');

  const [row] = await effectRows(searchKey(input, 0, 1));
  assert.deepEqual([row.kind, row.provider, row.status], ['apify.people.search', 'apify', 'done']);
  assert.ok(near(row.cost_usd, 0.02501));
  const asked = JSON.parse(row.request_json ?? 'null');
  assert.deepEqual([asked.actor, asked.relax, asked.page, asked.offset, asked.limit], [APIFY_PEOPLE_ACTOR, 0, 1, 0, 25]);
  assert.ok(!(row.request_json ?? '').includes('@') && !(row.request_json ?? '').includes('SECRETVALUE'));
  const [count] = await effectRows(countKey(input, 0, day));
  assert.equal(count.status, 'done');
  assert.ok(near(count.cost_usd, 0.00001));
  assert.ok(near(await apifySpentUsd(day), 0.02502), 'the reservations were settled to what the runs cost');
  const logged = lines.join('\n');
  assert.ok(!logged.includes('@') && !logged.includes('Lee') && !logged.includes('SECRETVALUE'), 'the log names nobody');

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

test('people without a verified work email are charged for and skipped; when nobody fits no paid run is started', async () => {
  actorWith(4, (id) => (id === '1' ? { emailStatus: 'catch_all' } : id === '2' ? { email: 'pat@gmail.com' } : {}));
  const res = await makeApify({ token: 't', now: clock(dayFor()) }).searchPeople(icp(), {});
  assert.deepEqual(res.people.map((p) => p.id), ['li:pat-0', 'li:pat-3']);
  assert.deepEqual([res.skipped, res.leadsCharged], [2, 4]);
  assert.ok(near(res.costUsd, 0.00402));

  const day = dayFor();
  const { runs, counts } = actorWith(0);
  const nobody = await makeApify({ token: 't', now: clock(day) }).searchPeople(icp(), { page: 1 });
  assert.deepEqual([nobody.people.length, nobody.total, nobody.more, nobody.leadsCharged], [0, 0, false, 0]);
  assert.deepEqual([counts().length, runs().length], [1, 0]);
  assert.ok(near(await apifySpentUsd(day), 0.00001));
});

test('pages the caller already holds in full are passed over without a charge, so a top-up reaches new people', async () => {
  const { runs } = actorWith(200);
  const client = makeApify({ token: 't', now: clock(dayFor()) });
  const mine = icp();
  const first = await client.searchPeople(mine, { page: 1 });
  const second = await client.searchPeople(mine, { page: 2 });
  assert.equal(runs().length, 2);

  // A later run of the stage holds everyone on page 1 and some of page 2.
  const held = [...first.people.map((p) => p.id), ...second.people.slice(0, 5).map((p) => p.id)];
  const topUp = await client.searchPeople(mine, { page: 1, exclude: held });
  assert.equal(topUp.page, 2, 'page 1 is all known, so "the first page" is page 2');
  assert.deepEqual([topUp.leadsCharged, topUp.costUsd, runs().length], [0, 0, 2]);
  const next = await client.searchPeople(mine, { page: 2, exclude: held });
  assert.deepEqual([next.page, runs().length, runs()[2].body.customOffset], [3, 3, 50]);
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

  await assert.rejects(client.searchPeople(mine, { page: 2 }), (err: unknown) => {
    assert.ok(err instanceof ApifySpendCapError && err instanceof ApifyAuthError);
    assert.ok(isDefiniteFailure(err), 'nothing was run');
    assert.match(err.message, /spend ceiling for today is reached: \$0\.0250 is counted and this run could cost up to \$0\.0250, past the ceiling of \$0\.03 a day \(PIVOT_APIFY_MAX_USD_PER_DAY\)/);
    return true;
  });
  assert.equal(seen.length, 2, 'the refused run was never sent');
  assert.ok(near(await apifySpentUsd(day), 0.02502), 'a refused run counts nothing');
  assert.equal((await effectRows(searchKey(icpToInput(mine, 0), 0, 2)))[0].status, 'failed', 'so it may be tried again');

  // The next day, or a higher ceiling, lets the same page through, once.
  const tomorrow = makeApify({ token: 't', maxUsdPerDay: 0.03, now: clock(dayFor()) });
  assert.equal((await tomorrow.searchPeople(mine, { page: 2 })).leadsCharged, 25);
  assert.equal((await effectRows(searchKey(icpToInput(mine, 0), 0, 2)))[0].status, 'done');

  // A ceiling of 0 buys nothing at all.
  const zero = dayFor();
  await assert.rejects(makeApify({ token: 't', maxUsdPerDay: 0, now: clock(zero) }).searchPeople(icp(), {}), ApifySpendCapError);
  assert.equal(await apifySpentUsd(zero), 0);
});

test('two callers at once cannot pass the ceiling together, and pay for the same page once', async () => {
  const day = dayFor();
  const got = await Promise.all([reserveApifySpend(0.6, 1, day), reserveApifySpend(0.6, 1, day)]);
  assert.deepEqual([...got].sort(), [false, true], 'exactly one is let through');
  assert.ok(near(await apifySpentUsd(day), 0.6));
  assert.equal(await reserveApifySpend(0.4, 1, day), true, 'up to the ceiling, not past it');
  assert.equal(await reserveApifySpend(0.000001, 1, day), false);
  assert.ok(near(await apifySpentUsd(day), 1));

  // Two workers, two different pages, room for one more page (0.02502 counted, a page is 0.02501) or none.
  const { runs } = actorWith(500);
  const race = async (ceiling: number) => {
    const d = dayFor();
    const [a, b] = [makeApify({ token: 't', maxUsdPerDay: ceiling, now: clock(d) }), makeApify({ token: 't', maxUsdPerDay: ceiling, now: clock(d) })];
    const mine = icp();
    await a.searchPeople(mine, { page: 1 });
    return { d, settled: await Promise.allSettled([a.searchPeople(mine, { page: 2 }), b.searchPeople(mine, { page: 3 })]) };
  };
  const none = await race(0.04);
  assert.deepEqual(none.settled.map((r) => r.status), ['rejected', 'rejected']);
  assert.equal(runs().length, 1);
  const one = await race(0.06);
  assert.deepEqual(one.settled.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.ok((one.settled.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason instanceof ApifySpendCapError);
  assert.ok((await apifySpentUsd(one.d)) <= 0.06);

  const same = dayFor();
  const page = actorWith(80);
  const mine = icp();
  const a = makeApify({ token: 't', now: clock(same) });
  await a.searchPeople(mine, { page: 1 });
  const both = await Promise.allSettled([a.searchPeople(mine, { page: 2 }), makeApify({ token: 't', now: clock(same) }).searchPeople(mine, { page: 2 })]);
  assert.equal(page.runs().length, 2, 'page 2 ran once');
  assert.ok(both.some((r) => r.status === 'fulfilled'));
  assert.ok(near(await apifySpentUsd(same), 0.05003));
});

test('a refusal gives the reservation back and says what to fix; an unknown outcome keeps it and stops for a person', async () => {
  const day = dayFor();
  const client = makeApify({ token: 'bad', now: clock(day) });
  const mine = icp();
  const refusals: [number, string, string, RegExp][] = [
    [401, 'user-or-token-not-found', 'no', /APIFY_TOKEN/],
    [402, 'not-enough-usage-to-run-paid-actor', 'Monthly usage hard limit exceeded', /Monthly usage hard limit exceeded.*Billing/],
    [403, 'insufficient-permissions', 'no', /403/],
    [404, 'record-not-found', 'no', /renamed or withdrawn/],
    [400, 'invalid-input', 'Input is not valid: Field input.personLocationCountryIncludes.0 must be equal to one of the allowed values', /did not accept this ICP.*personLocationCountryIncludes/],
  ];
  for (const [status, type, message, words] of refusals) {
    fakeActor(() => ({ status, body: { error: { type, message } } }));
    await assert.rejects(client.searchPeople(mine, {}), (e: unknown) => e instanceof ApifyAuthError && e.status === status && words.test(e.message) && !/bad/.test(e.message) && isDefiniteFailure(e));
    assert.equal(await apifySpentUsd(day), 0, 'nothing ran, so nothing is counted');
  }

  // The count works, then the paid run is lost: it may have run and been charged.
  let lost: 'timeout' | 'failed-run' | null = 'timeout';
  const { runs } = fakeActor((body) => {
    if (body.countOnly) return { body: [{ count: 90 }] };
    if (lost === 'timeout') return timeout();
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
  const ceilings = [undefined, ' 0.5 ', '0', 'lots', '-1'].map((v) => apifyMaxUsdPerDay(v === undefined ? {} : { PIVOT_APIFY_MAX_USD_PER_DAY: v }));
  assert.deepEqual(ceilings, [2, 0.5, 0, 2, 2]);
});
