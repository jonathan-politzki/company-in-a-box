import { after, test } from 'node:test';
import { closeDb } from '../core/db';
import assert from 'node:assert/strict';
import { isDefiniteFailure } from '../core/effects';
import { HttpError, resetBreaker } from '../core/http';
import { CRUSTDATA_MAX_PER_PAGE, CrustdataAuthError, icpToFilter, makeCrustdata, pickEmail, toPerson } from './crustdata';
import { fakeFetch, ICP, timeout, useProviders } from './testkit';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

useProviders('crustdata');

const CUR = 'experience.employment_details.current';
/** A profile in the shape /person/search answered live (2026-11-29). */
const profile = (id: number, over: Record<string, unknown> = {}) => ({
  crustdata_person_id: id,
  basic_profile: { name: `Pat Lee${id}`, current_title: 'Head of Support', location: { country: 'United States' } },
  contact: { has_business_email: true },
  social_handles: { professional_network_identifier: { profile_url: `https://www.linkedin.com/in/pat-${id}` } },
  experience: {
    employment_details: {
      current: [
        { name: 'Side Project', company_website: 'https://side.test', title: 'Advisor', is_default: false },
        { name: `Acme ${id}`, company_website: `https://www.acme${id}.test/about`, title: 'Global Head of Support', is_default: true, seniority_level: 'Director', company_headcount_latest: 120 },
      ],
    },
  },
  ...over,
});
const page = (ids: number[], next: string | null, total: number) => ({ body: { profiles: ids.map((id) => profile(id)), next_cursor: next, total_count: total } });
const conditions = (f: any): any[] => f.conditions;
const fieldsOf = (f: any): string[] => (f.conditions ? f.conditions.flatMap(fieldsOf) : [f.field]);
const enrichAnswer = (emails: unknown, id = 77) => [{ matched_on: String(id), match_type: 'crustdata_person_id', match_status: 'found', matches: [{ confidence_score: 1, person_data: { contact: { business_emails: emails }, crustdata_person_id: id } }] }];

test('an ICP becomes a Crustdata filter: the employer industry first, then tags anywhere, then neither, and known people are left out by id', () => {
  const full = conditions(icpToFilter(ICP, 0));
  assert.deepEqual(full[0], { op: 'or', conditions: [{ field: `${CUR}.title`, type: '[.]', value: 'head of support' }, { field: `${CUR}.title`, type: '[.]', value: 'director of customer support' }] });
  // "51,200" and "201,500" are ranges on the same role; "big" is not a range and is dropped.
  assert.deepEqual(full[1].conditions.map((g: any) => g.conditions.map((c: any) => [c.type, c.value])), [[['=>', 51], ['=<', 200]], [['=>', 201], ['=<', 500]]]);
  assert.deepEqual(full[2], { field: 'basic_profile.location.country', type: 'in', value: ['United States'] }, 'the person location wants the full country name');
  // The seniority list is closed: known words are mapped onto it, unknown ones are dropped, never sent.
  assert.deepEqual(full[3], { field: `${CUR}.seniority_level`, type: 'in', value: ['Director', 'Vice President', 'CXO'] });
  // The kind of company is asked of the employer's industries only: a keyword in a headline is no way in.
  assert.deepEqual(full[4], { field: `${CUR}.company_industries`, type: '(.)', value: 'software' });
  assert.deepEqual(full[5], { field: 'contact.has_business_email', type: '=', value: true });
  assert.equal(full.length, 6);

  const one = fieldsOf(icpToFilter(ICP, 1));
  // Looser: an industry or a keyword anywhere on the profile.
  const loose = conditions(icpToFilter(ICP, 1))[4];
  assert.deepEqual([...new Set(loose.conditions.map((c: any) => c.value))], ['software', 'customer support']);
  assert.ok(one.includes(`${CUR}.company_industries`) && one.includes('basic_profile.headline') && one.includes(`${CUR}.seniority_level`));
  assert.deepEqual(conditions(icpToFilter({ ...ICP, industries: [] }, 0))[4].conditions.map((c: any) => c.value), ['customer support', 'customer support', 'customer support'], 'with no industry named, the keywords are all there is');
  const two = fieldsOf(icpToFilter(ICP, 2));
  assert.deepEqual([...new Set(two)], [`${CUR}.title`, `${CUR}.company_headcount_latest`, 'basic_profile.location.country', 'contact.has_business_email']);
  // Every level only finds people there is a business email on file for.
  for (const level of [0, 1, 2] as const) assert.ok(fieldsOf(icpToFilter(ICP, level)).includes('contact.has_business_email'));

  const bare = conditions(icpToFilter({ ...ICP, locations: [], seniorities: [], industries: [], keywords: [], companySizes: [] }, 0, ['12', 'ap_7', '12', '40']));
  assert.deepEqual(bare[1], { field: 'basic_profile.location.country', type: 'in', value: ['United States'] });
  assert.deepEqual(bare.at(-1), { field: 'crustdata_person_id', type: 'not_in', value: [12, 40] }, 'only Crustdata ids, each once');
});

test('search sends the key and version in headers, a bounded page, and maps people', async () => {
  const lines: string[] = [];
  const { seen } = fakeFetch(() => ({ body: { profiles: [profile(1), profile(2), { basic_profile: { name: 'No Id' } }], next_cursor: 'c2', total_count: 342 } }));
  const res = await makeCrustdata({ apiKey: 'crust-key-123', log: (l) => lines.push(l) }).searchPeople(ICP, { perPage: 500, exclude: ['9'] });

  assert.equal(seen.length, 1);
  const { url, init, headers, body } = seen[0];
  assert.deepEqual([url.href, init.method, headers.authorization, headers['x-api-version']], ['https://api.crustdata.com/person/search', 'POST', 'Bearer crust-key-123', '2025-11-01']);
  assert.equal(body.limit, CRUSTDATA_MAX_PER_PAGE, 'one call can never return, or cost, more than the cap');
  assert.deepEqual(body.sorts, [{ field: 'crustdata_person_id', order: 'asc' }]);
  assert.equal(body.cursor, undefined);
  assert.deepEqual(body.filters, icpToFilter(ICP, 0, ['9']));
  assert.ok(body.fields.includes(`${CUR}.company_website`));
  assert.ok(!body.fields.some((f: string) => /email|phone/.test(f) && f !== 'contact.has_business_email' && f !== `${CUR}.business_email_verified`));

  assert.deepEqual([res.total, res.more], [342, true]);
  assert.equal(res.people.length, 2, 'a record with no id is not a person Company in a Box can keep');
  assert.deepEqual(
    { ...res.people[0], raw: null },
    { id: '1', name: 'Pat Lee1', firstName: 'Pat', title: 'Global Head of Support', company: 'Acme 1', domain: 'acme1.test', linkedinUrl: 'https://www.linkedin.com/in/pat-1', country: 'United States', raw: null },
    'the main current role is the one read',
  );
  // 3 profiles were returned and paid for: 0.23 each.
  assert.equal(res.creditsUsed, 0.69);
  assert.match(lines.join('\n'), /3 of 342 people returned.*0\.69 credits/);
  assert.ok(!lines.join('\n').includes('crust-key-123') && !lines.join('\n').includes('Pat'));
});

test('a first name is only the first plain word of the name, never made up', () => {
  const first = (name: string) => toPerson(profile(1, { basic_profile: { name } })).firstName;
  assert.deepEqual([first('Dr. Sam Okafor'), first('J Smith'), first("Zoë O'Neil")], [null, null, 'Zoë']);
  const bare = toPerson({ crustdata_person_id: 5 });
  assert.deepEqual({ ...bare, raw: null }, { id: '5', name: null, firstName: null, title: null, company: null, domain: null, linkedinUrl: null, country: null, raw: null });
});

test('pages follow the cursor, the last page says there is no more, and a later page asked for cold is reached by ids only', async () => {
  const { seen } = fakeFetch(({ body }) => (!body.cursor ? page([1, 2], 'c2', 3) : page([3], null, 3)));
  const client = makeCrustdata({ apiKey: 'k' });
  const get = (n: number) => client.searchPeople(ICP, { page: n, perPage: 2, relax: 1 });
  const one = await get(1);
  const two = await get(2);
  const three = await get(3);
  assert.deepEqual([one.more, two.more, three.more], [true, false, false]);
  assert.deepEqual(two.people.map((p) => p.id), ['3']);
  assert.deepEqual([three.people, three.creditsUsed], [[], 0]);
  assert.equal(seen.length, 2, 'a page after the last one costs no call');
  assert.equal(seen[1].body.cursor, 'c2');
  assert.deepEqual(seen[1].body.filters, seen[0].body.filters, 'the cursor belongs to the same search');

  const cold = fakeFetch(({ body }) => page([body.cursor ? 2 : 1], body.cursor ? 'c3' : 'c2', 9));
  const fresh = makeCrustdata({ apiKey: 'k' });
  assert.deepEqual((await fresh.searchPeople(ICP, { page: 2, perPage: 1 })).people.map((p) => p.id), ['2']);
  assert.equal(cold.seen.length, 2);
  assert.deepEqual(cold.seen[0].body.fields, ['crustdata_person_id'], 'the page read only for its cursor asks for the cheapest answer');
  assert.equal(cold.seen[1].body.cursor, 'c2');
  assert.deepEqual((await fresh.searchPeople(ICP, { page: 21, perPage: 1 })).people, [], 'never past the page limit');
  assert.equal(cold.seen.length, 2);
});

test('a refused key, an empty balance and a plan without the endpoint are settings to fix, never retried', async () => {
  for (const [status, words] of [[401, /CRUSTDATA_API_KEY in \.env is wrong/], [402, /no credits left/], [403, /not enabled on the plan/]] as const) {
    await resetBreaker('crustdata');
    const { seen } = fakeFetch(() => ({ status, body: { error: { type: 'x', message: 'no' } } }));
    await assert.rejects(makeCrustdata({ apiKey: 'crust-key-123' }).searchPeople(ICP), (e: unknown) => {
      assert.ok(e instanceof CrustdataAuthError);
      assert.deepEqual([e.status, e.name], [status, 'CrustdataAuthError']);
      assert.match(e.message, words);
      assert.match(e.message, /resume/);
      assert.ok(isDefiniteFailure(e), 'nothing happened, so a retry after the fix is clean');
      assert.ok(!e.message.includes('crust-key-123'));
      return true;
    });
    assert.equal(seen.length, 1);
  }
  const { seen } = fakeFetch(() => ({ body: {} }));
  const none = makeCrustdata({ apiKey: '' });
  assert.equal(none.configured, false);
  await assert.rejects(none.searchPeople(ICP), /CRUSTDATA_API_KEY is not set/);
  await assert.rejects(none.revealEmail({ id: '1' }), /CRUSTDATA_API_KEY is not set/);
  assert.equal(seen.length, 0);
});

test('a search that times out is tried again; a bad request is not; a lost email lookup is an unknown outcome, never repeated', async () => {
  const flaky = fakeFetch((_s, nth) => (nth === 1 ? timeout() : page([1], null, 1)));
  assert.equal((await makeCrustdata({ apiKey: 'k' }).searchPeople(ICP)).people.length, 1);
  assert.equal(flaky.seen.length, 2);
  const bad = fakeFetch(() => ({ status: 400, body: { error: { type: 'invalid_request', message: 'Invalid value' } } }));
  await assert.rejects(makeCrustdata({ apiKey: 'k' }).searchPeople(ICP), (e: unknown) => e instanceof HttpError && e.status === 400 && e.definite);
  assert.equal(bad.seen.length, 1);
  const lost = fakeFetch(() => timeout());
  await assert.rejects(makeCrustdata({ apiKey: 'k' }).revealEmail({ id: '77' }), (e: unknown) => e instanceof HttpError && !isDefiniteFailure(e));
  assert.equal(lost.seen.length, 1, 'a second call could spend a second 1.5 credits');
});

test('an email lookup asks for the verified business email only, by Crustdata id, else by profile address', async () => {
  const lines: string[] = [];
  const { seen } = fakeFetch(() => ({ body: enrichAnswer([{ email: 'Pat.Lee@Acme.test', status: 'deliverable' }]) }));
  const res = await makeCrustdata({ apiKey: 'k', log: (l) => lines.push(l) }).revealEmail({ id: '77', linkedinUrl: 'https://www.linkedin.com/in/pat', domain: 'acme.test' });
  assert.equal(seen[0].url.pathname, '/person/contact/enrich');
  assert.deepEqual(seen[0].body, { crustdata_person_ids: [77], fields: ['contact.business_emails'], verified: true }, 'no personal emails, no phone numbers');
  assert.deepEqual(res, { email: 'pat.lee@acme.test', status: 'deliverable', creditsUsed: 1.5 });
  assert.ok(!lines.join('\n').includes('acme.test'), 'the address is not logged');

  // Without a numeric id, the profile address is the identifier; with neither, nothing is called.
  const byUrl = fakeFetch(() => ({ body: enrichAnswer([]) }));
  const client = makeCrustdata({ apiKey: 'k' });
  assert.deepEqual(await client.revealEmail({ id: 'ap_1', linkedinUrl: 'https://www.linkedin.com/in/pat' }), { email: null, status: 'no business email found', creditsUsed: 0 });
  assert.deepEqual(byUrl.seen[0].body, { professional_network_profile_urls: ['https://www.linkedin.com/in/pat'], fields: ['contact.business_emails'], verified: true });
  assert.equal((await client.revealEmail({ id: null })).email, null);
  assert.equal(byUrl.seen.length, 1);
});

test('only an address Crustdata marks deliverable is used; nothing is guessed', async () => {
  const bad = [{ email: 'a@acme.test', status: 'catch_all' }, { email: 'b@acme.test', status: 'unknown' }, { email: 'c@acme.test', status: 'invalid' }];
  assert.deepEqual(pickEmail(bad, 'acme.test'), { email: null, status: 'not verified (catch_all, unknown, invalid)' });
  for (const none of [[], undefined]) assert.deepEqual(pickEmail(none, 'acme.test'), { email: null, status: 'no business email found' });
  assert.equal(pickEmail([{ email: 'not an address', status: 'deliverable' }], null).email, null);
  assert.equal(pickEmail([{ email: 'pat@gmail.com', status: 'deliverable' }], null).email, null, 'a free mailbox is not a business email');
  // With several verified addresses, the one at the employer's domain is used.
  assert.equal(pickEmail([{ email: 'pat@old-employer.test', status: 'deliverable' }, { email: 'pat@mail.acme.test', status: 'deliverable' }], 'acme.test').email, 'pat@mail.acme.test');
  assert.equal(pickEmail([{ email: 'pat@acme.test', status: 'deliverable' }], null).email, 'pat@acme.test');

  // A known domain and no verified address: no address is built from the name and domain.
  fakeFetch(() => ({ body: enrichAnswer([{ email: 'pat@acme.test', status: 'catch_all' }]) }));
  const res = await makeCrustdata({ apiKey: 'k' }).revealEmail({ id: '77', domain: 'acme.test' });
  assert.equal(res.email, null);
  assert.equal(res.creditsUsed, 1.5, 'Crustdata bills a verified address it returns even when Company in a Box will not use it');
  fakeFetch(() => ({ body: [{ matched_on: '77', match_type: 'crustdata_person_id', match_status: 'not_found', matches: [] }] }));
  assert.deepEqual(await makeCrustdata({ apiKey: 'k' }).revealEmail({ id: '77', domain: 'acme.test' }), { email: null, status: 'no business email found', creditsUsed: 0 });
});
