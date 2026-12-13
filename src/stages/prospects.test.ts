import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb, count, suppress } from '../core/db';
import { ApolloAuthError } from '../tools/apollo';
import { CrustdataAuthError } from '../tools/crustdata';
import { makePeople, type FoundPerson, type PeopleSearchOptions, type PeopleSource } from '../tools/people';
import type { Prospect, Test } from '../core/types';
import { makeProspects, type ProspectsDeps } from './prospects';
import { apolloPerson, ctxFor, fakeApollo, fakeFit, httpLike, seedProspects, seedTest } from './outbound-testkit';

after(() => closeDb());

const people = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => apolloPerson(`${prefix}${i}`));
/** Apollo that returns these people on the first page and nobody after. */
const onePage = (found: ReturnType<typeof people>) => fakeApollo({ found: (_relax, page) => (page === 1 ? found : []) });
const stored = (testId: string) => all<Prospect>('SELECT * FROM prospects WHERE test_id = ?', testId);
const runFor = async (t: Test, deps: Partial<ProspectsDeps>, ctx?: Awaited<ReturnType<typeof ctxFor>>) => makeProspects({ generateJson: fakeFit().generateJson, ...deps })(ctx ?? (await ctxFor(t, 'prospects')));
const fresh = async () => (await seedTest()).test;

test('stores up to 40 new prospects, reveals no emails, and moves on to outreach', async () => {
  const { test: t, hypothesis } = await seedTest();
  const apollo = onePage(people('a', 60));
  const res = await runFor(t, { apollo });
  assert.equal(res.next, 'outreach');
  assert.equal(res.pause, undefined);
  const rows = await stored(t.id);
  assert.equal(rows.length, 40);
  assert.ok(rows.every((p) => p.status === 'found' && p.source === 'apollo' && p.email === null && p.hypothesis_id === hypothesis.id && p.country === 'United States'));
  assert.equal(apollo.reveals.length, 0, 'no credits are spent while prospecting');
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ?', t.id), 0, 'a search is a read: nothing for the ledger');
});

test('nobody is stored twice: by a second run, by two at once, or after a run that died part way', async () => {
  const t = await fresh();
  const apollo = onePage(people('b', 15));
  await runFor(t, { apollo });
  await runFor(t, { apollo });
  assert.equal(new Set((await stored(t.id)).map((p) => p.source_id)).size, 15);
  assert.equal((await stored(t.id)).length, 15);

  const t2 = await fresh();
  const both = onePage(people('k', 20));
  await Promise.all([runFor(t2, { apollo: both }), runFor(t2, { apollo: both })]);
  assert.equal((await stored(t2.id)).length, 20);

  // The first attempt reads one page of 100, stores some, and dies on the second page.
  const t3 = await fresh();
  let dying = true;
  const flaky = fakeApollo({
    found: (_relax, page) => (page === 1 ? [...people('g', 25), ...Array.from({ length: 75 }, (_, i) => apolloPerson(`gx${i}`, { hasEmail: false }))] : page === 2 ? people('h', 30) : []),
    fail: (method, nth) => (dying && method === 'searchPeople' && nth === 2 ? httpLike('apollo POST /mixed_people/api_search: timed out', false) : null),
  });
  await assert.rejects(runFor(t3, { apollo: flaky }), /timed out/);
  assert.equal((await stored(t3.id)).length, 25, 'what was read before the failure is kept');
  dying = false;
  assert.equal((await runFor(t3, { apollo: flaky })).next, 'outreach');
  const rows = await stored(t3.id);
  assert.equal(rows.length, 40);
  assert.equal(new Set(rows.map((p) => p.source_id)).size, 40);
});

test('people with no email on file and suppressed addresses are skipped', async () => {
  const t = await fresh();
  await suppress('blocked@c2.test', 'manual', t.workspace_id);
  await runFor(t, { apollo: onePage([...people('c', 12).slice(3), apolloPerson('c0', { hasEmail: false }), apolloPerson('c2', { raw: { id: 'c2', email: 'Blocked@c2.test' } })]) });
  const ids = (await stored(t.id)).map((p) => p.source_id);
  assert.equal(ids.length, 9);
  assert.ok(!ids.includes('c0') && !ids.includes('c2'));
});

test('when nothing is found it says so, pauses, and invents nobody', async () => {
  const t = await fresh();
  const apollo = fakeApollo({ found: () => [] });
  const res = await runFor(t, { apollo });
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /No prospects who fit were found.*Nobody was made up/);
  assert.equal((await stored(t.id)).length, 0);
  assert.deepEqual(apollo.searches.map((s) => s.relax), [0, 1, 2], 'it tried the wider searches before giving up');
});

test('the search is widened only when the full ICP finds too few, and the summary says so', async () => {
  const t = await fresh();
  const apollo = fakeApollo({ found: (relax, page) => (page !== 1 ? [] : relax === 0 ? people('d', 2) : people('e', 30)) });
  const res = await runFor(t, { apollo });
  assert.equal((await stored(t.id)).length, 32);
  assert.match(res.summary, /widened/);
  assert.deepEqual(apollo.searches.map((s) => s.relax), [0, 1]);

  const enough = onePage(people('f', 12));
  const res2 = await runFor(await fresh(), { apollo: enough });
  assert.deepEqual(enough.searches.map((s) => s.relax), [0]);
  assert.doesNotMatch(res2.summary, /widened/);
});

test('a missing or refused Apollo key pauses at once with what to fix, instead of failing three times', async () => {
  const missing = fakeApollo({ configured: false });
  const res = await runFor(await fresh(), { apollo: missing });
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /APOLLO_API_KEY is not set.*resume/);
  assert.equal(missing.searches.length, 0);

  const t = await fresh();
  const refused = fakeApollo({ fail: () => new ApolloAuthError(401, 'Apollo refused the API key (401). APOLLO_API_KEY in .env is wrong, expired or a placeholder. Put a working key there and resume.') });
  const res2 = await runFor(t, { apollo: refused });
  assert.equal(res2.next, 'prospects');
  assert.match(res2.pause ?? '', /APOLLO_API_KEY in \.env is wrong, expired or a placeholder/);
  assert.equal(refused.searches.length, 1, 'one call, no retry');
  assert.equal((await stored(t.id)).length, 0);
});

// ---------- any provider, through the people source ----------

const found = (id: string, over: Partial<FoundPerson> = {}): FoundPerson => ({
  source: 'crustdata', sourceId: id, name: 'Pat Lee', firstName: 'Pat', title: 'Head of Support', company: `Co ${id}`, domain: `${id}.test`,
  linkedinUrl: `https://www.linkedin.com/in/pat-${id}`, country: 'United States', raw: { crustdata_person_id: Number(id) }, ...over,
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
      const left = pool(o.relax).filter((p) => !(o.exclude ?? []).includes(p.sourceId));
      const page = left.slice((o.page - 1) * o.perPage, o.page * o.perPage);
      return { people: page, total: left.length, more: left.length > o.page * o.perPage, skipped: 0, creditsUsed: Math.round(page.length * 23) / 100, costUsd: page.length * 0.01 };
    },
    revealEmail: async () => assert.fail('prospecting never reveals an email'),
    ...over,
  };
  return src;
}
const pool = (prefix: number, n: number) => Array.from({ length: n }, (_, i) => found(String(prefix + i)));

test('prospects are stored with the provider that found them, and a paid search asks only for what is needed', async () => {
  const { test: t, hypothesis } = await seedTest();
  const src = paidSource(() => pool(1000, 300));
  const ctx = await ctxFor(t, 'prospects');
  const res = await runFor(t, { people: src, target: 12 }, ctx);
  assert.equal(res.next, 'outreach');
  assert.match(res.summary, /Found 12 new prospects .* on Crustdata; 12 are waiting/);
  const rows = await stored(t.id);
  assert.equal(rows.length, 12);
  assert.ok(rows.every((p) => p.source === 'crustdata' && /^\d+$/.test(p.source_id ?? '') && p.email === null && p.status === 'found' && p.hypothesis_id === hypothesis.id));
  assert.ok(rows.every((p) => JSON.parse(p.raw_json ?? '{}').country_from === 'crustdata'));
  assert.deepEqual(src.searches.map((s) => [s.page, s.perPage, s.relax]), [[1, 12, 0]], 'one page of exactly the 12 wanted: nobody is paid for and thrown away');
  // What the search cost is on the run and in its log.
  assert.equal(ctx.costs.length, 1);
  assert.ok(Math.abs(ctx.costs[0] - 0.12) < 1e-9);
  assert.match(ctx.logs.join('\n'), /Crustdata says 300 people fit/);
  assert.match(ctx.logs.join('\n'), /about 2\.76 Crustdata credits spent on the search/);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM effects WHERE test_id = ?', t.id), 0);
});

test('a later run leaves out the people already stored, so a paid provider is not paid for them again', async () => {
  const t = await fresh();
  const src = paidSource(() => pool(2000, 30));
  await runFor(t, { people: src, target: 8 });
  const first = (await stored(t.id)).map((p) => p.source_id);
  assert.equal(first.length, 8);
  await runFor(t, { people: src, target: 14 });
  const second = src.searches[1];
  assert.deepEqual([...(second.exclude ?? [])].sort(), [...first].sort());
  assert.equal(second.perPage, 6, 'it tops the list up');
  const rows = await stored(t.id);
  assert.equal(rows.length, 14);
  assert.equal(new Set(rows.map((p) => p.source_id)).size, 14);
});

test('on a paid provider the search is still widened honestly, and suppressed people are never stored', async () => {
  const t = await fresh();
  await suppress('blocked@3001.test', 'manual', t.workspace_id);
  const src = paidSource((relax) => (relax === 0 ? [found('3000'), found('3001', { raw: { email: 'Blocked@3001.test' } })] : relax === 1 ? pool(3100, 20) : []));
  const res = await runFor(t, { people: src, target: 10 });
  const ids = (await stored(t.id)).map((p) => p.source_id);
  assert.equal(ids.length, 10);
  assert.ok(ids.includes('3000') && !ids.includes('3001'));
  assert.deepEqual(src.searches.map((s) => s.relax), [0, 1]);
  assert.match(res.summary, /widened to the ICP with its industry and keyword tags loosened or dropped/);
});

test('a person already stored from another provider is not stored a second time', async () => {
  const { test: t, hypothesis } = await seedTest();
  await seedProspects(t, hypothesis, 1, { linkedin_url: 'http://linkedin.com/in/pat-4000/' });
  await runFor(t, { people: paidSource(() => [found('4000'), found('4001')]), target: 3 });
  const rows = await stored(t.id);
  assert.deepEqual(rows.filter((p) => p.source === 'crustdata').map((p) => p.source_id), ['4001'], 'the same profile, written differently, is the same person');
  assert.equal(rows.length, 2);
});

test('with no people provider it pauses and says which keys to set', async () => {
  const t = await fresh();
  const src = makePeople({ apollo: fakeApollo({ configured: false }), crustdata: { configured: false, searchPeople: async () => assert.fail('no search'), revealEmail: async () => assert.fail('no reveal') }, prefer: '' });
  const res = await runFor(t, { people: src });
  assert.equal(res.next, 'prospects');
  for (const re of [/No people provider is configured/, /CRUSTDATA_API_KEY/, /APOLLO_API_KEY/, /resume/]) assert.match(res.pause ?? '', re);
  assert.equal((await stored(t.id)).length, 0);
});

test('a provider that refuses part way pauses with its reason and keeps what was found', async () => {
  const t = await fresh();
  let calls = 0;
  const base = paidSource(() => pool(5000, 40));
  const src: PeopleSource = {
    ...base,
    pageSize: () => 5,
    search: async (icp, o) => {
      if (++calls === 2) throw new CrustdataAuthError(402, 'Crustdata has no credits left for the key in CRUSTDATA_API_KEY (402 on /person/search). Add credits at app.crustdata.com, or set another people provider, and resume.');
      return base.search(icp, o);
    },
  };
  const ctx = await ctxFor(t, 'prospects');
  const res = await runFor(t, { people: src, target: 12 }, ctx);
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /no credits left/);
  assert.match(res.summary, /Crustdata refused it/);
  assert.equal(calls, 2, 'no retry');
  assert.equal((await stored(t.id)).length, 5, 'the first page is kept');
  assert.match(ctx.logs.join('\n'), /Crustdata refused the search \(402\)\. 5 people were stored before that/);
});

// ---------- the fit check ----------

test('people who do not fit the customer profile are dropped with the reason, and the search goes again for more', async () => {
  const t = await fresh();
  const pages: number[] = [];
  // 12 people a call; every call returns people not seen before.
  const apollo = fakeApollo({
    found: (_relax, page) => {
      pages.push(page);
      return page === 1 ? people(`f${pages.length}_`, 12) : [];
    },
  });
  // Every other person is at the wrong kind of company.
  let k = 0;
  const judge = fakeFit(() => (k++ % 2 ? { fit: 'no', reason: 'The employer is a software company, not a distributor.' } : { fit: 'yes', reason: 'A COO at a distributor.' }), ['has no developer on staff']);
  const res = await runFor(t, { apollo, target: 12, enough: 10, generateJson: judge.generateJson });

  const rows = await stored(t.id);
  const waiting = rows.filter((p) => p.status === 'found');
  assert.ok(waiting.length >= 10, `searched again until enough fit: ${waiting.length} waiting`);
  assert.ok(waiting.every((p) => p.fit === 'yes'));
  const dropped = rows.filter((p) => p.status === 'dropped');
  assert.ok(dropped.length >= 6 && dropped.every((p) => p.fit === 'no' && /software company/.test(p.fit_reason ?? '')));
  assert.ok(rows.every((p) => p.fit), 'everyone stored was judged');
  assert.equal(judge.shown.length, rows.length, 'each person is judged once');
  assert.ok(judge.shown.every((p) => !('name' in p) && !('email' in p) && !('linkedin_url' in p)), 'the judge is shown facts, never who the person is');
  assert.match(res.summary, /did not fit and were dropped \(for example: .*software company/);
  assert.match(res.summary, /A contact database cannot show: has no developer on staff\. Only a reply can\./);
  assert.equal(res.next, 'outreach');
});

test('when nobody fits, the test stops and says so; a second run judges nobody twice', async () => {
  const t = await fresh();
  const judge = fakeFit(() => ({ fit: 'no', reason: 'A board member, not an operator.' }));
  const apollo = onePage(people('n', 5));
  const res = await runFor(t, { apollo, generateJson: judge.generateJson });
  assert.match(res.pause ?? '', /No prospects who fit were found.*5 were found and none fit.*board member/);
  assert.equal((await stored(t.id)).filter((p) => p.status === 'found').length, 0);

  const again = fakeFit();
  await runFor(t, { apollo, generateJson: again.generateJson });
  assert.equal(again.shown.length, 0, 'people already judged are not judged again');
});

test('a person the judge leaves out, or cannot tell about, is kept as unknown and never dropped', async () => {
  const t = await fresh();
  const generateJson = (async (opts: any) => ({ people: [{ n: 1, fit: 'unknown', reason: 'No industry is listed.' }], cannot_be_checked: [] })) as any;
  const res = await runFor(t, { apollo: onePage(people('u', 3)), generateJson });
  const rows = await stored(t.id);
  assert.deepEqual(rows.map((p) => [p.status, p.fit]), [['found', 'unknown'], ['found', 'unknown'], ['found', 'unknown']]);
  assert.match(res.summary, /0 fit, 3 could not be told/);
});
