import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb } from '../core/db';
import { UncertainEffectError, type EffectRow } from '../core/effects';
import { apolloPerson, ctxFor, fakeApollo, httpLike, ICP, seedProspects, seedTest } from '../stages/outbound-testkit';
import { ApifyAuthError, ApifySpendCapError, type ApifyClient, type ApifyPerson, type ApifySearchResult } from './apify';
import { ApolloAuthError } from './apollo';
import { CrustdataAuthError, type CrustdataClient, type CrustdataEmailResult, type CrustdataPerson } from './crustdata';
import { isPeopleAuthError, makePeople, PeopleAuthError } from './people';

after(() => closeDb());

const person = (id: string) => ({ name: 'Pat Lee', firstName: 'Pat', title: 'Head of Support', company: `Co ${id}`, domain: `${id}.test`, linkedinUrl: `https://www.linkedin.com/in/pat-${id}`, country: 'United States' });
const crustPerson = (id: string): CrustdataPerson => ({ id, ...person(id), raw: { crustdata_person_id: Number(id) } });
const apifyPerson = (id: string): ApifyPerson => ({ id: `li:pat-${id}`, ...person(id), email: `pat@${id}.test`, emailStatus: 'deliverable' });

type FakeCrustdata = CrustdataClient & { searches: object[]; reveals: { id: string | null; linkedinUrl?: string | null; domain?: string | null }[] };
function fakeCrustdata(opts: { configured?: boolean; found?: CrustdataPerson[]; email?: (id: string | null) => CrustdataEmailResult; fail?: () => Error | null } = {}): FakeCrustdata {
  const fake: FakeCrustdata = {
    configured: opts.configured ?? true,
    searches: [],
    reveals: [],
    async searchPeople(_icp, o = {}) {
      fake.searches.push(o);
      const people = opts.found ?? [];
      return { people, total: 342, more: false, creditsUsed: Math.round(people.length * 23) / 100 };
    },
    async revealEmail(p) {
      fake.reveals.push(p);
      const err = opts.fail?.();
      if (err) throw err;
      return opts.email ? opts.email(p.id) : { email: `${p.id}@${p.domain}`, status: 'deliverable', creditsUsed: 1.5 };
    },
  };
  return fake;
}
type FakeApify = ApifyClient & { searches: object[] };
function fakeApify(opts: { configured?: boolean; result?: Partial<ApifySearchResult>; fail?: () => Error | null } = {}): FakeApify {
  const fake: FakeApify = {
    configured: opts.configured ?? true,
    searches: [],
    async searchPeople(_icp, o = {}) {
      fake.searches.push(o);
      const err = opts.fail?.();
      if (err) throw err;
      return { people: [], total: 0, more: false, skipped: 0, leadsCharged: 0, costUsd: 0, page: o.page ?? 1, ...opts.result };
    },
  };
  return fake;
}
// Every client is handed in: the defaults read keys from the environment, and a test must not depend on the shell it runs in.
const none = { apollo: fakeApollo({ configured: false }), apify: fakeApify({ configured: false }), crustdata: fakeCrustdata({ configured: false }) };
const effects = (testId: string) => all<EffectRow>('SELECT * FROM effects WHERE test_id = ? ORDER BY created_at', testId);
const near = (a: number | undefined, b: number) => Math.abs((a ?? 0) - b) < 1e-9;

test('the provider is Apollo when it has a key, else Apify, else Crustdata, else none, and the setting overrides', () => {
  const all3 = { apollo: fakeApollo(), apify: fakeApify(), crustdata: fakeCrustdata() };
  const provider = (deps: object, prefer = '') => makePeople({ ...deps, prefer }).provider;
  assert.equal(provider(all3), 'apollo');
  assert.equal(makePeople({ ...all3, prefer: '' }).notReady(), null);
  assert.equal(provider({ ...all3, apollo: none.apollo }), 'apify', 'without Apollo: Apify, ahead of Crustdata');
  assert.equal(provider({ ...none, apify: all3.apify }), 'apify');
  assert.equal(makePeople({ ...none, apify: all3.apify, prefer: '' }).notReady(), null);
  assert.equal(provider({ ...none, crustdata: all3.crustdata }), 'crustdata');
  assert.equal(provider({ ...all3, apify: none.apify }, ' Crustdata '), 'crustdata');
  assert.equal(provider(all3, 'APIFY'), 'apify');
  assert.equal(provider({ ...all3, apollo: none.apollo }, 'crustdata'), 'crustdata');
  const noToken = makePeople({ ...all3, apify: none.apify, prefer: 'apify' });
  assert.equal(noToken.provider, 'apify');
  assert.match(noToken.notReady() ?? '', /set to "apify".*APIFY_TOKEN is not set/);

  const nothing = makePeople({ ...none, prefer: '' });
  assert.equal(nothing.provider, null);
  assert.match(nothing.notReady() ?? '', /No people provider is configured.*APIFY_TOKEN.*CRUSTDATA_API_KEY.*APOLLO_API_KEY.*resume/);

  // A chosen provider without its key is not quietly swapped for the other one.
  const wanted = makePeople({ ...none, crustdata: all3.crustdata, prefer: 'apollo' });
  assert.equal(wanted.provider, 'apollo');
  assert.match(wanted.notReady() ?? '', /set to "apollo".*APOLLO_API_KEY is not set/);
  const typo = makePeople({ ...all3, prefer: 'apolo' });
  assert.equal(typo.provider, null);
  assert.match(typo.notReady() ?? '', /"apolo", which is not a people provider/);
});

test('without a provider a search refuses with what to set and calls nothing; every provider refusal pauses the test', async () => {
  await assert.rejects(makePeople({ ...none, prefer: '' }).search(ICP, { page: 1, perPage: 10, relax: 0 }), (e: unknown) => e instanceof PeopleAuthError && isPeopleAuthError(e) && e.name === 'PeopleAuthError' && /No people provider is configured/.test(e.message));
  assert.equal(none.apollo.searches.length + none.apify.searches.length + none.crustdata.searches.length, 0);
  for (const e of [new ApolloAuthError(401, 'x'), new CrustdataAuthError(402, 'x'), new ApifyAuthError(401, 'x'), new ApifySpendCapError('x')]) assert.ok(isPeopleAuthError(e));
  assert.ok(!isPeopleAuthError(new Error('x')));

  // An Apify refusal or the day ceiling reaches the stage as such an error.
  let error: Error = new ApifySpendCapError("Apify's spend ceiling for today is reached");
  const src = makePeople({ ...none, apify: fakeApify({ fail: () => error }), prefer: '' });
  await assert.rejects(src.search(ICP, { page: 1, perPage: 25, relax: 0 }), (e: unknown) => isPeopleAuthError(e) && e.status === 0 && /spend ceiling/.test(e.message));
  error = new ApifyAuthError(402, 'Apify cannot charge this run');
  await assert.rejects(src.search(ICP, { page: 1, perPage: 25, relax: 0 }), (e: unknown) => isPeopleAuthError(e) && e.status === 402);
});

test('an Apollo search is free, drops people Apollo holds no email for, and says how many', async () => {
  const apollo = fakeApollo({ found: () => [apolloPerson('a1'), apolloPerson('a2', { hasEmail: false }), apolloPerson('a3', { hasEmail: null })] });
  const src = makePeople({ ...none, apollo, prefer: '' });
  const res = await src.search(ICP, { page: 2, perPage: 3, relax: 1, exclude: ['a0'] });
  assert.deepEqual(apollo.searches, [{ page: 2, relax: 1 }]);
  assert.deepEqual(res.people.map((p) => [p.source, p.sourceId]), [['apollo', 'a1'], ['apollo', 'a3']]);
  assert.equal(res.skipped, 1);
  assert.equal(res.more, true, 'the page came back full');
  assert.equal(res.creditsUsed, 0);
  assert.equal(src.pageSize?.(7), 100);
  assert.match(src.describe?.(ICP, 0) ?? '', /person_titles/);
});

test('a Crustdata search passes on the known ids, reports its credits, and asks only for what is needed', async () => {
  const crustdata = fakeCrustdata({ found: [crustPerson('11'), crustPerson('12')] });
  const src = makePeople({ ...none, crustdata, prefer: '', creditUsd: () => 0.1 });
  const res = await src.search(ICP, { page: 1, perPage: 7, relax: 2, exclude: ['5', '6'] });
  assert.deepEqual(crustdata.searches, [{ page: 1, perPage: 7, relax: 2, exclude: ['5', '6'] }]);
  assert.deepEqual(res.people.map((p) => [p.source, p.sourceId, p.domain]), [['crustdata', '11', '11.test'], ['crustdata', '12', '12.test']]);
  assert.deepEqual([res.total, res.creditsUsed], [342, 0.46]);
  assert.ok(near(res.costUsd, 0.046));
  assert.deepEqual([src.pageSize?.(1), src.pageSize?.(18), src.pageSize?.(400)], [5, 18, 50]);
  assert.match(src.describe?.(ICP, 0) ?? '', /has_business_email/);
  assert.notEqual(src.describe?.(ICP, 0), src.describe?.(ICP, 1));
});

test('an Apify search costs money for each person, holds the email aside, and reports dollars, not a credit price', async () => {
  const apify = fakeApify({ result: { people: [apifyPerson('1'), apifyPerson('2')], total: 60, more: true, skipped: 1, leadsCharged: 3, costUsd: 0.00302, page: 4 } });
  // A credit price is never asked for Apify: it is charged in dollars.
  const src = makePeople({ ...none, apify, prefer: '', creditUsd: () => 99 });
  const res = await src.search(ICP, { page: 2, perPage: 7, relax: 1, exclude: ['li:pat-0'] });
  assert.deepEqual(apify.searches, [{ page: 2, relax: 1, exclude: ['li:pat-0'] }]);
  assert.deepEqual(res.people.map((p) => [p.source, p.sourceId, p.domain, p.linkedinUrl]), [
    ['apify', 'li:pat-1', '1.test', 'https://www.linkedin.com/in/pat-1'],
    ['apify', 'li:pat-2', '2.test', 'https://www.linkedin.com/in/pat-2'],
  ]);
  // What is stored with the prospect: the address and the provider's word for it, nothing else.
  assert.deepEqual(res.people[0].raw, { email: 'pat@1.test', emailStatus: 'deliverable' });
  assert.deepEqual([res.total, res.more, res.skipped, res.creditsUsed, res.costUsd], [60, true, 1, 3, 0.00302]);
  assert.deepEqual([src.pageSize?.(3), src.pageSize?.(400)], [25, 25], 'pages are one fixed size, so a page is one entry in the ledger');
  assert.match(src.describe?.(ICP, 0) ?? '', /"emailStatusIncludes":\["verified"\]/);
  assert.notEqual(src.describe?.(ICP, 0), src.describe?.(ICP, 1));

  // A page read from the ledger is free.
  const again = await makePeople({ ...none, apify: fakeApify({ result: { people: [apifyPerson('1')] } }), prefer: 'apify' }).search(ICP, { page: 1, perPage: 25, relax: 0 });
  assert.deepEqual([again.creditsUsed, again.costUsd], [0, 0]);
});

test('a reveal goes through the ledger once, by the provider that found the person, and records its cost', async () => {
  const { test: t, hypothesis } = await seedTest();
  const [p] = await seedProspects(t, hypothesis, 1, { source: 'crustdata', source_id: '4242', domain: 'acme.test', linkedin_url: 'https://www.linkedin.com/in/pat', country: 'United States' });
  const crustdata = fakeCrustdata();
  // Apollo is the provider in use, and the prospect is still revealed on Crustdata, where it was found.
  const apollo = fakeApollo();
  const src = makePeople({ apollo, apify: none.apify, crustdata, prefer: 'apollo', creditUsd: (name) => (name === 'crustdata' ? 0.2 : 9) });
  const ctx = await ctxFor(t);

  assert.deepEqual(await src.revealEmail(ctx, p), { email: '4242@acme.test', country: 'United States' });
  assert.deepEqual(crustdata.reveals, [{ id: '4242', linkedinUrl: 'https://www.linkedin.com/in/pat', domain: 'acme.test' }]);
  assert.equal(apollo.reveals.length, 0);
  assert.equal(ctx.costs.length, 1);
  assert.ok(near(ctx.costs[0], 0.3), '1.5 credits at the price the owner set');
  assert.ok(!ctx.logs.join('\n').includes('acme.test'), 'the run log does not hold the address');

  const rows = await effects(t.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].idempotency_key, rows[0].kind, rows[0].provider, rows[0].status], ['crustdata.reveal:4242', 'crustdata.reveal', 'crustdata', 'done']);
  assert.ok(near(rows[0].cost_usd, 0.3));
  assert.deepEqual(JSON.parse(rows[0].request_json ?? 'null'), { personId: '4242' });

  // Asked again (a retried stage, another run): the stored answer, no second call, no second cost.
  const again = await ctxFor(t);
  assert.deepEqual(await src.revealEmail(again, p), { email: '4242@acme.test', country: 'United States' });
  assert.equal(crustdata.reveals.length, 1);
  assert.deepEqual(again.costs, []);
  assert.equal((await effects(t.id)).length, 1);
});

test('an Apollo prospect is revealed on Apollo under the key the ledger already uses', async () => {
  const { test: t, hypothesis } = await seedTest();
  const [p, q] = await seedProspects(t, hypothesis, 2, { country: null });
  const apollo = fakeApollo({ emailFor: (r) => (r.id === q.source_id ? { email: null, emailStatus: 'unverified' } : { country: 'Canada' }) });
  const crustdata = fakeCrustdata();
  const src = makePeople({ apollo, apify: none.apify, crustdata, prefer: 'crustdata', creditUsd: () => 0 });
  const ctx = await ctxFor(t);
  assert.deepEqual(await src.revealEmail(ctx, p), { email: `${p.source_id}@${p.domain}`.toLowerCase(), country: 'Canada' });
  // An address the provider did not verify is no address.
  assert.deepEqual(await src.revealEmail(ctx, q), { email: null, country: 'United States' });
  assert.equal(crustdata.reveals.length, 0);
  assert.deepEqual((await effects(t.id)).map((e) => e.idempotency_key), [`apollo.reveal:${p.source_id}`, `apollo.reveal:${q.source_id}`]);
  assert.deepEqual(ctx.costs, [], 'credits without a price are logged, not charged to the budget');
  assert.match(ctx.logs.join('\n'), /Apollo email lookup: a verified work email, 1 credit\n.*Apollo email lookup: none \(unverified\), 0 credits/);
});

test('no verified address means null, and a prospect whose provider is not configured says which key is missing', async () => {
  const { test: t, hypothesis } = await seedTest();
  const [p] = await seedProspects(t, hypothesis, 1, { source: 'crustdata', source_id: '900', first_name: 'Pat', name: 'Pat Lee', domain: 'acme.test' });
  const unverified = fakeCrustdata({ email: () => ({ email: null, status: 'not verified (catch_all)', creditsUsed: 1.5 }) });
  const ctx = await ctxFor(t);
  assert.equal((await makePeople({ ...none, crustdata: unverified, prefer: '' }).revealEmail(ctx, p)).email, null, 'nothing is guessed from the name and domain');
  assert.match(ctx.logs.join('\n'), /Crustdata email lookup: none \(not verified \(catch_all\)\), 1\.5 credits/);

  const { test: t2, hypothesis: h2 } = await seedTest();
  const [fromApollo] = await seedProspects(t2, h2, 1);
  const [unknown] = await seedProspects(t2, h2, 1, { source: 'import' });
  const [noId] = await seedProspects(t2, h2, 1, { source: 'crustdata', source_id: null });
  const crustdata = fakeCrustdata();
  const src = makePeople({ ...none, crustdata, prefer: '' });
  const ctx2 = await ctxFor(t2);
  await assert.rejects(src.revealEmail(ctx2, fromApollo), (e: unknown) => e instanceof PeopleAuthError && /found on Apollo, so its work email has to come from Apollo, which is not configured.*APOLLO_API_KEY is not set/.test(e.message));
  await assert.rejects(src.revealEmail(ctx2, unknown), /came from "import", which is not a provider/);
  assert.deepEqual(await src.revealEmail(ctx2, noId), { email: null, country: 'United States' });
  assert.equal(crustdata.reveals.length, 0);
  assert.equal((await effects(t2.id)).length, 0);
  assert.deepEqual(ctx2.costs, []);
});

test('a refused lookup can be tried again; a lost one stops for a person and is never paid for twice', async () => {
  const { test: t, hypothesis } = await seedTest();
  const [p, q] = await seedProspects(t, hypothesis, 2, { source: 'crustdata' });
  let error: Error | null = new CrustdataAuthError(402, 'Crustdata has no credits left');
  const crustdata = fakeCrustdata({ fail: () => error });
  const src = makePeople({ ...none, crustdata, prefer: '' });
  const ctx = await ctxFor(t);

  await assert.rejects(src.revealEmail(ctx, p), (e: unknown) => isPeopleAuthError(e) && e.status === 402);
  error = null;
  assert.ok((await src.revealEmail(ctx, p)).email, 'a refusal proved nothing was spent, so the retry is clean');
  assert.equal(crustdata.reveals.length, 2);

  error = httpLike('crustdata POST /person/contact/enrich: timed out', false);
  await assert.rejects(src.revealEmail(ctx, q), UncertainEffectError);
  error = null;
  await assert.rejects(src.revealEmail(ctx, q), UncertainEffectError);
  assert.equal(crustdata.reveals.length, 3, 'the lookup with the unknown outcome is not sent again');
});

test('an Apify prospect is handed the verified email its search returned: no call, no charge, no ledger entry', async () => {
  const { test: t, hypothesis } = await seedTest();
  const held = (person: unknown) => JSON.stringify({ person, country_from: 'apify', search: 'the full ICP' });
  const seed = async (id: string, over: object) => (await seedProspects(t, hypothesis, 1, { source: 'apify', source_id: `li:pat-${id}`, domain: 'acme.test', ...over }))[0];
  const good = await seed('1', { raw_json: held({ email: ' Pat@Acme.test ', emailStatus: 'deliverable' }) });
  const others = [
    await seed('2', { first_name: 'Pat', raw_json: held({ email: 'pat@acme.test', emailStatus: 'catch_all' }) }),
    await seed('3', { raw_json: held({ email: 'pat@acme.test' }) }),
    await seed('4', { first_name: 'Pat', name: 'Pat Lee', raw_json: held({ email: null, emailStatus: 'no email returned' }) }),
    await seed('5', { raw_json: 'not json' }),
  ];
  const bare = await seed('6', { country: null, raw_json: null });

  const apify = fakeApify();
  // Crustdata is the provider in use, and Apify has no token: the email is still the one Apify gave, and nothing is called.
  const src = makePeople({ ...none, apify: fakeApify({ configured: false }), crustdata: fakeCrustdata(), prefer: 'crustdata' });
  const ctx = await ctxFor(t);
  assert.deepEqual(await src.revealEmail(ctx, good), { email: 'pat@acme.test', country: 'United States' });
  // Only an address the provider marked verified. Never one put together from the name and the domain.
  for (const p of others) assert.deepEqual(await src.revealEmail(ctx, p), { email: null, country: 'United States' });
  assert.deepEqual(await src.revealEmail(ctx, bare), { email: null, country: null });

  assert.equal(apify.searches.length, 0);
  assert.equal((await effects(t.id)).length, 0);
  assert.deepEqual(ctx.costs, []);
  const logged = ctx.logs.join('\n');
  assert.ok(!logged.includes('acme.test'), 'the run log does not hold the address');
  assert.match(logged, /Apify email lookup: the verified work email that came with the search, no further charge/);
  assert.match(logged, /Apify email lookup: none \(not verified \(catch_all\)\), no further charge/);
  assert.match(logged, /Apify email lookup: none \(no email came with the search\), no further charge/);
});
