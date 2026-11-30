import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, count, suppress } from '../db';
import { ApolloAuthError } from '../tools/apollo';
import { CrustdataAuthError } from '../tools/crustdata';
import { makePeople, type FoundPerson, type PeopleSearchOptions, type PeopleSource } from '../tools/people';
import type { Prospect } from '../types';
import { makeProspects } from './prospects';
import { apolloPerson, ctxFor, fakeApollo, httpLike, seedProspects, seedTest } from './outbound-testkit';
import { closeDb as closeDbAfterTests } from '../db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

const people = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => apolloPerson(`${prefix}${i}`));
const stored = (testId: string) => all<Prospect>('SELECT * FROM prospects WHERE test_id = ?', testId);

test('stores up to 40 new prospects, reveals no emails, and moves on to outreach', async () => {
  const { test: t, hypothesis } = await seedTest();
  const apollo = fakeApollo({ found: (_relax, page) => (page === 1 ? people('a', 60) : []) });
  const res = await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal(res.next, 'outreach');
  assert.equal(res.pause, undefined);
  const rows = await stored(t.id);
  assert.equal(rows.length, 40);
  assert.ok(rows.every((p) => p.status === 'found' && p.source === 'apollo' && p.email === null && p.hypothesis_id === hypothesis.id));
  assert.ok(rows.every((p) => p.country === 'United States'));
  assert.equal(apollo.reveals.length, 0, 'no credits are spent while prospecting');
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ?", t.id), 0, 'a search is a read: nothing for the ledger');
});

test('a second run does not store the same person twice', async () => {
  const { test: t } = await seedTest();
  const apollo = fakeApollo({ found: (_relax, page) => (page === 1 ? people('b', 15) : []) });
  await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal((await stored(t.id)).length, 15);
  assert.equal(new Set((await stored(t.id)).map((p) => p.source_id)).size, 15);
});

test('a run that died part way is finished by the next one, with nobody stored twice', async () => {
  const { test: t } = await seedTest();
  // The first attempt reads one page of 100, stores some, and dies on the second page.
  let dying = true;
  const apollo = fakeApollo({
    found: (_relax, page) => (page === 1 ? [...people('g', 25), ...Array.from({ length: 75 }, (_, i) => apolloPerson(`gx${i}`, { hasEmail: false }))] : page === 2 ? people('h', 30) : []),
    fail: (method, nth) => (dying && method === 'searchPeople' && nth === 2 ? httpLike('apollo POST /mixed_people/api_search: timed out', false) : null),
  });
  await assert.rejects(makeProspects({ apollo })(await ctxFor(t, 'prospects')), /timed out/);
  assert.equal((await stored(t.id)).length, 25, 'what was read before the failure is kept');
  dying = false;
  const res = await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal(res.next, 'outreach');
  const rows = await stored(t.id);
  assert.equal(rows.length, 40);
  assert.equal(new Set(rows.map((p) => p.source_id)).size, 40);
});

test('two attempts at once store each person once', async () => {
  const { test: t } = await seedTest();
  const apollo = fakeApollo({ found: (_relax, page) => (page === 1 ? people('k', 20) : []) });
  await Promise.all([makeProspects({ apollo })(await ctxFor(t, 'prospects')), makeProspects({ apollo })(await ctxFor(t, 'prospects'))]);
  assert.equal((await stored(t.id)).length, 20);
});

test('people with no email on file and suppressed addresses are skipped', async () => {
  const { test: t } = await seedTest();
  await suppress('blocked@c2.test', 'manual', t.workspace_id);
  const apollo = fakeApollo({
    found: (_relax, page) =>
      page === 1
        ? [...people('c', 12).slice(3), apolloPerson('c0', { hasEmail: false }), apolloPerson('c2', { raw: { id: 'c2', email: 'Blocked@c2.test' } })]
        : [],
  });
  await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  const ids = (await stored(t.id)).map((p) => p.source_id);
  assert.equal(ids.length, 9);
  assert.ok(!ids.includes('c0') && !ids.includes('c2'));
});

test('when nothing is found it says so, pauses, and invents nobody', async () => {
  const { test: t } = await seedTest();
  const apollo = fakeApollo({ found: () => [] });
  const res = await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /No prospects were found/);
  assert.match(res.pause ?? '', /Nobody was made up/);
  assert.equal((await stored(t.id)).length, 0);
  assert.deepEqual(apollo.searches.map((s) => s.relax), [0, 1, 2], 'it tried the wider searches before giving up');
});

test('the search is widened only when the full ICP finds too few, and the summary says so', async () => {
  const { test: t } = await seedTest();
  const apollo = fakeApollo({ found: (relax, page) => (page !== 1 ? [] : relax === 0 ? people('d', 2) : people('e', 30)) });
  const res = await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal((await stored(t.id)).length, 32);
  assert.match(res.summary, /widened/);
  assert.deepEqual(apollo.searches.map((s) => s.relax), [0, 1]);

  const { test: t2 } = await seedTest();
  const enough = fakeApollo({ found: (_relax, page) => (page === 1 ? people('f', 12) : []) });
  const res2 = await makeProspects({ apollo: enough })(await ctxFor(t2, 'prospects'));
  assert.deepEqual(enough.searches.map((s) => s.relax), [0]);
  assert.doesNotMatch(res2.summary, /widened/);
});

test('without an Apollo key it pauses and says what to set', async () => {
  const { test: t } = await seedTest();
  const apollo = fakeApollo({ configured: false });
  const res = await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /APOLLO_API_KEY is not set/);
  assert.match(res.pause ?? '', /resume/);
  assert.equal(apollo.searches.length, 0);
});

// ---------- any provider, through the people source ----------

const found = (id: string, over: Partial<FoundPerson> = {}): FoundPerson => ({
  source: 'crustdata',
  sourceId: id,
  name: 'Pat Lee',
  firstName: 'Pat',
  title: 'Head of Support',
  company: `Co ${id}`,
  domain: `${id}.test`,
  linkedinUrl: `https://www.linkedin.com/in/pat-${id}`,
  country: 'United States',
  raw: { crustdata_person_id: Number(id) },
  ...over,
});

/** A people source that charges per person returned, as Crustdata does: it returns no more than asked and leaves out known ids. */
function paidSource(pool: (relax: number) => FoundPerson[], over: Partial<PeopleSource> = {}): PeopleSource & { searches: PeopleSearchOptions[] } {
  const src: PeopleSource & { searches: PeopleSearchOptions[] } = {
    provider: 'crustdata',
    searches: [],
    notReady: () => null,
    pageSize: (need) => Math.min(50, Math.max(5, need)),
    describe: (_icp, relax) => `filter ${relax}`,
    async search(_icp, o) {
      src.searches.push(o);
      const fresh = pool(o.relax).filter((p) => !(o.exclude ?? []).includes(p.sourceId));
      const page = fresh.slice((o.page - 1) * o.perPage, o.page * o.perPage);
      return { people: page, total: fresh.length, more: fresh.length > o.page * o.perPage, skipped: 0, creditsUsed: Math.round(page.length * 23) / 100, costUsd: page.length * 0.01 };
    },
    revealEmail: async () => {
      throw new Error('prospecting never reveals an email');
    },
    ...over,
  };
  return src;
}
const pool = (prefix: number, n: number) => Array.from({ length: n }, (_, i) => found(String(prefix + i)));

test('prospects are stored with the provider that found them, and a paid search asks only for what is needed', async () => {
  const { test: t, hypothesis } = await seedTest();
  const people = paidSource(() => pool(1000, 300));
  const ctx = await ctxFor(t, 'prospects');
  const res = await makeProspects({ people, target: 12 })(ctx);
  assert.equal(res.next, 'outreach');
  assert.match(res.summary, /Found 12 new prospects .* on Crustdata; 12 are waiting/);
  const rows = await stored(t.id);
  assert.equal(rows.length, 12);
  assert.ok(rows.every((p) => p.source === 'crustdata' && /^\d+$/.test(p.source_id ?? '') && p.email === null && p.status === 'found' && p.hypothesis_id === hypothesis.id));
  assert.ok(rows.every((p) => JSON.parse(p.raw_json ?? '{}').country_from === 'crustdata'));
  assert.deepEqual(people.searches.map((s) => [s.page, s.perPage, s.relax]), [[1, 12, 0]], 'one page of exactly the 12 wanted: nobody is paid for and thrown away');
  // What the search cost is on the run and in its log.
  assert.equal(ctx.costs.length, 1);
  assert.ok(Math.abs(ctx.costs[0] - 0.12) < 1e-9);
  assert.match(ctx.logs.join('\n'), /Crustdata says 300 people fit/);
  assert.match(ctx.logs.join('\n'), /about 2\.76 Crustdata credits spent on the search/);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ?', t.id), 0);
});

test('a later run leaves out the people already stored, so a paid provider is not paid for them again', async () => {
  const { test: t } = await seedTest();
  const people = paidSource(() => pool(2000, 30));
  await makeProspects({ people, target: 8 })(await ctxFor(t, 'prospects'));
  const first = (await stored(t.id)).map((p) => p.source_id);
  assert.equal(first.length, 8);
  await makeProspects({ people, target: 14 })(await ctxFor(t, 'prospects'));
  const second = people.searches[1];
  assert.deepEqual([...(second.exclude ?? [])].sort(), [...first].sort());
  assert.equal(second.perPage, 6, 'it tops the list up');
  const rows = await stored(t.id);
  assert.equal(rows.length, 14);
  assert.equal(new Set(rows.map((p) => p.source_id)).size, 14);
});

test('on a paid provider the search is still widened honestly, and suppressed people are never stored', async () => {
  const { test: t } = await seedTest();
  await suppress('blocked@3001.test', 'manual', t.workspace_id);
  const people = paidSource((relax) => (relax === 0 ? [found('3000'), found('3001', { raw: { email: 'Blocked@3001.test' } })] : relax === 1 ? pool(3100, 20) : []));
  const res = await makeProspects({ people, target: 10 })(await ctxFor(t, 'prospects'));
  const ids = (await stored(t.id)).map((p) => p.source_id);
  assert.equal(ids.length, 10);
  assert.ok(ids.includes('3000') && !ids.includes('3001'));
  assert.deepEqual(people.searches.map((s) => s.relax), [0, 1]);
  assert.match(res.summary, /widened to the ICP without its industry and keyword tags/);
});

test('a person already stored from another provider is not stored a second time', async () => {
  const { test: t, hypothesis } = await seedTest();
  await seedProspects(t, hypothesis, 1, { linkedin_url: 'http://linkedin.com/in/pat-4000/' });
  const people = paidSource(() => [found('4000'), found('4001')]);
  await makeProspects({ people, target: 3 })(await ctxFor(t, 'prospects'));
  const rows = await stored(t.id);
  assert.deepEqual(rows.filter((p) => p.source === 'crustdata').map((p) => p.source_id), ['4001'], 'the same profile, written differently, is the same person');
  assert.equal(rows.length, 2);
});

test('with no people provider it pauses and says which keys to set', async () => {
  const { test: t } = await seedTest();
  const people = makePeople({ apollo: fakeApollo({ configured: false }), crustdata: { configured: false, searchPeople: async () => assert.fail('no search'), revealEmail: async () => assert.fail('no reveal') }, prefer: '' });
  const res = await makeProspects({ people })(await ctxFor(t, 'prospects'));
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /No people provider is configured/);
  assert.match(res.pause ?? '', /CRUSTDATA_API_KEY/);
  assert.match(res.pause ?? '', /APOLLO_API_KEY/);
  assert.match(res.pause ?? '', /resume/);
  assert.equal((await stored(t.id)).length, 0);
});

test('a provider that refuses part way pauses with its reason and keeps what was found', async () => {
  const { test: t } = await seedTest();
  let calls = 0;
  const base = paidSource(() => pool(5000, 40));
  const people: PeopleSource = {
    ...base,
    pageSize: () => 5,
    search: async (icp, o) => {
      if (++calls === 2) throw new CrustdataAuthError(402, 'Crustdata has no credits left for the key in CRUSTDATA_API_KEY (402 on /person/search). Add credits at app.crustdata.com, or set another people provider, and resume.');
      return base.search(icp, o);
    },
  };
  const ctx = await ctxFor(t, 'prospects');
  const res = await makeProspects({ people, target: 12 })(ctx);
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /no credits left/);
  assert.match(res.summary, /Crustdata refused it/);
  assert.equal(calls, 2, 'no retry');
  assert.equal((await stored(t.id)).length, 5, 'the first page is kept');
  assert.match(ctx.logs.join('\n'), /Crustdata refused the search \(402\)\. 5 people were stored before that/);
});

test('a key Apollo refuses pauses the test at once with what to fix, instead of failing three times', async () => {
  const { test: t } = await seedTest();
  const apollo = fakeApollo({ fail: () => new ApolloAuthError(401, 'Apollo refused the API key (401). APOLLO_API_KEY in .env is wrong, expired or a placeholder. Put a working key there and resume.') });
  const res = await makeProspects({ apollo })(await ctxFor(t, 'prospects'));
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /APOLLO_API_KEY in \.env is wrong, expired or a placeholder/);
  assert.equal(apollo.searches.length, 1, 'one call, no retry');
  assert.equal((await stored(t.id)).length, 0);
});
