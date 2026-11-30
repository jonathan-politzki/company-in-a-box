import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { isDefiniteFailure } from '../effects';
import { HttpError, deps as http, resetBreaker } from '../http';
import type { Icp } from '../types';
import { CRUSTDATA_MAX_PER_PAGE, CrustdataAuthError, icpToFilter, makeCrustdata, pickEmail, toPerson } from './crustdata';
import { closeDb as closeDbAfterTests } from '../db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

const ICP: Icp = {
  summary: 'Heads of support at B2B SaaS companies',
  titles: ['head of support', 'director of customer support'],
  seniorities: ['Director', 'VP', 'c-suite', 'wizard'],
  industries: ['SaaS'],
  companySizes: ['51,200', '201,500', 'big'],
  locations: ['USA'],
  keywords: ['customer support'],
};
const CUR = 'experience.employment_details.current';

interface Seen { url: URL; init: RequestInit; body: any }
/** Replaces the fetch of the shared HTTP client, so the real request path (timeouts, retries, breaker) is what runs. */
function fakeFetch(answer: (body: any, nth: number, url: URL) => { status?: number; body: unknown } | Error) {
  const seen: Seen[] = [];
  http.fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) : null;
    seen.push({ url, init, body });
    const a = answer(body, seen.length, url);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { seen };
}
beforeEach(async () => {
  http.sleep = async () => {};
  await resetBreaker('crustdata');
});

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
        { name: `Acme ${id}`, company_website: `https://www.acme${id}.test/about`, title: 'Global Head of Support', is_default: true, seniority_level: 'Director', company_headcount_latest: 120, business_email_verified: true },
      ],
    },
  },
  ...over,
});
const conditions = (f: any): any[] => f.conditions;
const fieldsOf = (f: any): string[] => (f.conditions ? f.conditions.flatMap(fieldsOf) : [f.field]);

test('an ICP becomes a Crustdata filter, and relaxing drops tags first, then seniorities', () => {
  const full = conditions(icpToFilter(ICP, 0));
  assert.deepEqual(full[0], { op: 'or', conditions: [{ field: `${CUR}.title`, type: '[.]', value: 'head of support' }, { field: `${CUR}.title`, type: '[.]', value: 'director of customer support' }] });
  // "51,200" and "201,500" are ranges on the same role; "big" is not a range and is dropped.
  assert.deepEqual(full[1].conditions.map((g: any) => g.conditions.map((c: any) => [c.type, c.value])), [[['=>', 51], ['=<', 200]], [['=>', 201], ['=<', 500]]]);
  assert.deepEqual(full[2], { field: 'basic_profile.location.country', type: 'in', value: ['United States'] }, 'the person location wants the full country name');
  // Crustdata's seniority list is closed: known words are mapped onto it, unknown ones are dropped, never sent.
  assert.deepEqual(full[3], { field: `${CUR}.seniority_level`, type: 'in', value: ['Director', 'Vice President', 'CXO'] });
  // The tags are words looked for in the employer's industries, the role and the headline.
  assert.deepEqual([...new Set(full[4].conditions.map((c: any) => c.value))], ['software', 'customer support']);
  assert.ok(full[4].conditions.every((c: any) => c.type === '(.)'));
  assert.deepEqual(full[5], { field: 'contact.has_business_email', type: '=', value: true });
  assert.equal(full.length, 6);

  const one = fieldsOf(icpToFilter(ICP, 1));
  assert.ok(!one.includes(`${CUR}.company_industries`) && !one.includes('basic_profile.headline'));
  assert.ok(one.includes(`${CUR}.seniority_level`));
  const two = fieldsOf(icpToFilter(ICP, 2));
  assert.ok(!two.includes(`${CUR}.seniority_level`));
  assert.deepEqual([...new Set(two)], [`${CUR}.title`, `${CUR}.company_headcount_latest`, 'basic_profile.location.country', 'contact.has_business_email']);
  // Every level only finds people there is a business email on file for.
  for (const level of [0, 1, 2] as const) assert.ok(fieldsOf(icpToFilter(ICP, level)).includes('contact.has_business_email'));
});

test('no location means the United States, and known people are left out by id', () => {
  const f = conditions(icpToFilter({ ...ICP, locations: [], seniorities: [], industries: [], keywords: [], companySizes: [] }, 0, ['12', 'ap_7', '12', '40']));
  assert.deepEqual(f[1], { field: 'basic_profile.location.country', type: 'in', value: ['United States'] });
  assert.deepEqual(f[f.length - 1], { field: 'crustdata_person_id', type: 'not_in', value: [12, 40] }, 'only Crustdata ids, each once');
});

test('search sends the key and version in headers, a bounded page, and maps people', async () => {
  const lines: string[] = [];
  const { seen } = fakeFetch(() => ({ body: { profiles: [profile(1), profile(2), { basic_profile: { name: 'No Id' } }], next_cursor: 'c2', total_count: 342 } }));
  const client = makeCrustdata({ apiKey: 'crust-key-123', log: (l) => lines.push(l) });
  const res = await client.searchPeople(ICP, { perPage: 500, exclude: ['9'] });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url.href, 'https://api.crustdata.com/person/search');
  assert.equal(seen[0].init.method, 'POST');
  const headers = seen[0].init.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer crust-key-123');
  assert.equal(headers['x-api-version'], '2025-11-01');
  assert.equal(seen[0].body.limit, CRUSTDATA_MAX_PER_PAGE, 'one call can never return, or cost, more than the cap');
  assert.deepEqual(seen[0].body.sorts, [{ field: 'crustdata_person_id', order: 'asc' }]);
  assert.equal(seen[0].body.cursor, undefined);
  assert.deepEqual(seen[0].body.filters, icpToFilter(ICP, 0, ['9']));
  assert.ok(seen[0].body.fields.includes(`${CUR}.company_website`) && !seen[0].body.fields.some((f: string) => /email|phone/.test(f) && f !== 'contact.has_business_email' && f !== `${CUR}.business_email_verified`));

  assert.equal(res.total, 342);
  assert.equal(res.more, true);
  assert.equal(res.people.length, 2, 'a record with no id is not a person Pivot can keep');
  const p = res.people[0];
  assert.deepEqual(
    { id: p.id, name: p.name, firstName: p.firstName, title: p.title, company: p.company, domain: p.domain, linkedinUrl: p.linkedinUrl, country: p.country },
    { id: '1', name: 'Pat Lee1', firstName: 'Pat', title: 'Global Head of Support', company: 'Acme 1', domain: 'acme1.test', linkedinUrl: 'https://www.linkedin.com/in/pat-1', country: 'United States' },
    'the main current role is the one read',
  );
  // 3 profiles were returned and paid for: 0.23 each.
  assert.equal(res.creditsUsed, 0.69);
  assert.match(lines.join('\n'), /3 of 342 people returned.*0\.69 credits/);
  assert.ok(!lines.join('\n').includes('crust-key-123') && !lines.join('\n').includes('Pat'));
});

test('a first name is only the first plain word of the name, never made up', () => {
  assert.equal(toPerson(profile(1, { basic_profile: { name: 'Dr. Sam Okafor' } })).firstName, null);
  assert.equal(toPerson(profile(1, { basic_profile: { name: 'J Smith' } })).firstName, null);
  assert.equal(toPerson(profile(1, { basic_profile: { name: "Zoë O'Neil" } })).firstName, 'Zoë');
  const bare = toPerson({ crustdata_person_id: 5 });
  assert.deepEqual({ ...bare, raw: null }, { id: '5', name: null, firstName: null, title: null, company: null, domain: null, linkedinUrl: null, country: null, raw: null });
});

test('pages follow the cursor; the last page says there is no more', async () => {
  const { seen } = fakeFetch((body) =>
    !body.cursor ? { body: { profiles: [profile(1), profile(2)], next_cursor: 'c2', total_count: 3 } } : { body: { profiles: [profile(3)], next_cursor: null, total_count: 3 } },
  );
  const client = makeCrustdata({ apiKey: 'k' });
  const one = await client.searchPeople(ICP, { page: 1, perPage: 2, relax: 1 });
  const two = await client.searchPeople(ICP, { page: 2, perPage: 2, relax: 1 });
  const three = await client.searchPeople(ICP, { page: 3, perPage: 2, relax: 1 });
  assert.deepEqual([one.more, two.more, three.more], [true, false, false]);
  assert.deepEqual(two.people.map((p) => p.id), ['3']);
  assert.deepEqual(three.people, []);
  assert.equal(three.creditsUsed, 0);
  assert.equal(seen.length, 2, 'a page after the last one costs no call');
  assert.equal(seen[1].body.cursor, 'c2');
  assert.deepEqual(seen[1].body.filters, seen[0].body.filters, 'the cursor belongs to the same search');
});

test('a later page asked for cold is reached by reading ids only, and never past the page limit', async () => {
  const { seen } = fakeFetch((body) => ({ body: { profiles: [profile(body.cursor ? 2 : 1)], next_cursor: body.cursor ? 'c3' : 'c2', total_count: 9 } }));
  const client = makeCrustdata({ apiKey: 'k' });
  const res = await client.searchPeople(ICP, { page: 2, perPage: 1 });
  assert.deepEqual(res.people.map((p) => p.id), ['2']);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].body.fields, ['crustdata_person_id'], 'the page read only for its cursor asks for the cheapest answer');
  assert.equal(seen[1].body.cursor, 'c2');
  assert.deepEqual((await client.searchPeople(ICP, { page: 21, perPage: 1 })).people, []);
  assert.equal(seen.length, 2);
});

test('a refused key, an empty balance and a plan without the endpoint are settings to fix, never retried', async () => {
  for (const [status, words] of [[401, /CRUSTDATA_API_KEY in \.env is wrong/], [402, /no credits left/], [403, /not enabled on the plan/]] as const) {
    await resetBreaker('crustdata');
    const { seen } = fakeFetch(() => ({ status, body: { error: { type: 'x', message: 'no' } } }));
    const client = makeCrustdata({ apiKey: 'crust-key-123' });
    await assert.rejects(client.searchPeople(ICP), (e: unknown) => {
      assert.ok(e instanceof CrustdataAuthError);
      assert.equal(e.status, status);
      assert.equal(e.name, 'CrustdataAuthError');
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

test('a search that times out is tried again; a bad request is not', async () => {
  const flaky = fakeFetch((_b, nth) => (nth === 1 ? Object.assign(new Error('timeout'), { name: 'TimeoutError' }) : { body: { profiles: [profile(1)], next_cursor: null, total_count: 1 } }));
  assert.equal((await makeCrustdata({ apiKey: 'k' }).searchPeople(ICP)).people.length, 1);
  assert.equal(flaky.seen.length, 2);
  const bad = fakeFetch(() => ({ status: 400, body: { error: { type: 'invalid_request', message: 'Invalid value' } } }));
  await assert.rejects(makeCrustdata({ apiKey: 'k' }).searchPeople(ICP), (e: unknown) => e instanceof HttpError && e.status === 400 && e.definite);
  assert.equal(bad.seen.length, 1);
});

const enrichAnswer = (emails: unknown, id = 77) => [{ matched_on: String(id), match_type: 'crustdata_person_id', match_status: 'found', matches: [{ confidence_score: 1, person_data: { contact: { business_emails: emails }, crustdata_person_id: id } }] }];

test('an email lookup asks for the verified business email only, by Crustdata id', async () => {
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
  assert.deepEqual(pickEmail([{ email: 'a@acme.test', status: 'catch_all' }, { email: 'b@acme.test', status: 'unknown' }, { email: 'c@acme.test', status: 'invalid' }], 'acme.test'), { email: null, status: 'not verified (catch_all, unknown, invalid)' });
  assert.deepEqual(pickEmail([], 'acme.test'), { email: null, status: 'no business email found' });
  assert.deepEqual(pickEmail(undefined, 'acme.test'), { email: null, status: 'no business email found' });
  assert.equal(pickEmail([{ email: 'not an address', status: 'deliverable' }], null).email, null);
  assert.equal(pickEmail([{ email: 'pat@gmail.com', status: 'deliverable' }], null).email, null, 'a free mailbox is not a business email');
  // With several verified addresses, the one at the employer's domain is used.
  assert.equal(pickEmail([{ email: 'pat@old-employer.test', status: 'deliverable' }, { email: 'pat@mail.acme.test', status: 'deliverable' }], 'acme.test').email, 'pat@mail.acme.test');
  assert.equal(pickEmail([{ email: 'pat@acme.test', status: 'deliverable' }], null).email, 'pat@acme.test');

  // A person with a known domain and no verified address gets no address: none is built from the name and domain.
  fakeFetch(() => ({ body: enrichAnswer([{ email: 'pat@acme.test', status: 'catch_all' }]) }));
  const res = await makeCrustdata({ apiKey: 'k' }).revealEmail({ id: '77', domain: 'acme.test' });
  assert.equal(res.email, null);
  assert.equal(res.creditsUsed, 1.5, 'Crustdata bills a verified address it returns even when Pivot will not use it');
  fakeFetch(() => ({ body: [{ matched_on: '77', match_type: 'crustdata_person_id', match_status: 'not_found', matches: [] }] }));
  assert.deepEqual(await makeCrustdata({ apiKey: 'k' }).revealEmail({ id: '77', domain: 'acme.test' }), { email: null, status: 'no business email found', creditsUsed: 0 });
});

test('an email lookup is never repeated here: a lost answer is an unknown outcome', async () => {
  const { seen } = fakeFetch(() => Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
  await assert.rejects(makeCrustdata({ apiKey: 'k' }).revealEmail({ id: '77' }), (e: unknown) => e instanceof HttpError && !isDefiniteFailure(e));
  assert.equal(seen.length, 1, 'a second call could spend a second 1.5 credits');
});
