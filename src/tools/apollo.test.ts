import { after, test } from 'node:test';
import { closeDb } from '../core/db';
import assert from 'node:assert/strict';
import { isDefiniteFailure } from '../core/effects';
import { HttpError, resetBreaker } from '../core/http';
import { ApolloAuthError, icpToFilter, makeApollo } from './apollo';
import { fakeFetch, ICP, useProviders } from './testkit';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

useProviders('apollo');

test('an ICP becomes an Apollo filter, and relaxing drops tags first, then seniorities', () => {
  const full = icpToFilter(ICP, 0);
  assert.deepEqual(full.person_titles, ICP.titles);
  assert.deepEqual(full.person_seniorities, ['director', 'vp', 'c_suite']);
  assert.deepEqual(full.organization_num_employees_ranges, ['51,200', '201,500']);
  assert.deepEqual(full.person_locations, ['United States']);
  assert.deepEqual(full.q_organization_keyword_tags, ['saas', 'customer support']);
  assert.equal(icpToFilter(ICP, 1).q_organization_keyword_tags, undefined);
  assert.ok(icpToFilter(ICP, 1).person_seniorities);
  assert.equal(icpToFilter(ICP, 2).person_seniorities, undefined);
  assert.deepEqual(icpToFilter({ ...ICP, locations: [] }, 0).person_locations, ['United States'], 'no location means the United States');
});

test('search posts the filter with the key in the x-api-key header and maps people', async () => {
  const person = { id: 'ap1', first_name: 'Dana', last_name_obfuscated: 'Sm***h', title: 'Head of Support', has_email: true, organization: { name: 'Acme', primary_domain: 'acme.test' } };
  const { seen } = fakeFetch(() => ({ body: { total_entries: 321, people: [person] } }));
  const res = await makeApollo({ apiKey: 'test-key' }).searchPeople(ICP, { page: 2, perPage: 500 });
  assert.equal(res.total, 321);
  assert.deepEqual(
    { ...res.people[0], raw: undefined },
    { id: 'ap1', firstName: 'Dana', lastName: 'Sm***h', name: 'Dana Sm***h', title: 'Head of Support', company: 'Acme', domain: 'acme.test', linkedinUrl: null, country: null, hasEmail: true, raw: undefined },
  );
  const { url, init, headers } = seen[0];
  assert.equal(url.origin + url.pathname, 'https://api.apollo.io/api/v1/mixed_people/api_search');
  assert.equal(init.method, 'POST');
  assert.equal(headers['x-api-key'], 'test-key');
  assert.deepEqual(url.searchParams.getAll('person_titles[]'), ICP.titles);
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('per_page'), '100', 'never more than 100 a page');
  assert.ok(!url.href.includes('test-key'), 'the key is never in the URL');
});

test('reveal asks for work emails only, 10 at a time, keeps only verified ones, and counts the credits', async () => {
  const matches = [
    { id: 'a', first_name: 'Dana', last_name: 'Smith', email: 'Dana@Acme.test', email_status: 'verified', country: 'United States', organization: { name: 'Acme', primary_domain: 'acme.test' } },
    { id: 'b', first_name: 'Lee', last_name: 'Park', email: 'lee@guess.test', email_status: 'extrapolated' },
    null,
  ];
  const { seen } = fakeFetch(({ url }) => (assert.equal(url.pathname, '/api/v1/people/bulk_match'), { body: { credits_consumed: 2, matches } }));
  const lines: string[] = [];
  const people = Array.from({ length: 12 }, (_, i) => ({ id: `id${i}`, firstName: 'X', company: 'Co', domain: 'co.test' }));
  const res = await makeApollo({ apiKey: 'test-key', log: (l) => lines.push(l) }).reveal(people);
  assert.equal(seen.length, 2, '12 people are two calls');
  assert.equal(seen[0].body.details.length, 10);
  assert.equal(seen[0].url.searchParams.get('reveal_personal_emails'), 'false');
  assert.equal(seen[0].url.searchParams.get('reveal_phone_number'), 'false');
  assert.equal(res.creditsUsed, 4);
  assert.equal(res.people[0].email, 'dana@acme.test');
  assert.equal(res.people[0].country, 'United States');
  assert.equal(res.people[1].email, null, 'an unverified address is not used');
  assert.equal(res.people[0].raw, null, 'the raw record is not carried into the ledger');
  assert.match(lines.join('\n'), /4 credits used/);
});

test('with no key nothing reaches Apollo; a refused key (401 or 403) is a setting to fix: one call, a clear message, never the key', async () => {
  const quiet = fakeFetch(() => ({ body: {} }));
  const none = makeApollo({ apiKey: '' });
  assert.equal(none.configured, false);
  await assert.rejects(none.searchPeople(ICP), (e: Error) => e instanceof ApolloAuthError && /APOLLO_API_KEY is not set/.test(e.message));
  assert.equal(quiet.seen.length, 0);

  for (const status of [401, 403]) {
    const { seen } = fakeFetch(() => ({ status, body: { error: 'Invalid access credentials.' } }));
    await assert.rejects(makeApollo({ apiKey: 'secret-key-value' }).searchPeople(ICP), (e: Error) => {
      assert.ok(e instanceof ApolloAuthError);
      assert.equal(e.status, status);
      assert.match(e.message, status === 401 ? /APOLLO_API_KEY.*wrong, expired or a placeholder/ : /APOLLO_API_KEY.*master API key/);
      assert.ok(!e.message.includes('secret-key-value'));
      assert.ok(isDefiniteFailure(e), 'nothing happened, so the ledger may let it be tried again once the key is fixed');
      return true;
    });
    assert.equal(seen.length, 1, 'not retried');
  }
});

test('the search is a read and is retried through an outage; a reveal is never sent twice', async () => {
  const search = fakeFetch((_s, nth) => (nth === 1 ? { status: 503, body: {} } : { body: { people: [], total_entries: 0 } }));
  await makeApollo({ apiKey: 'k' }).searchPeople(ICP);
  assert.equal(search.seen.length, 2);

  await resetBreaker('apollo');
  const reveal = fakeFetch(() => new Error('socket hang up'));
  await assert.rejects(makeApollo({ apiKey: 'k' }).reveal([{ id: 'a' }]), (e: Error) => e instanceof HttpError && e.definite === false);
  assert.equal(reveal.seen.length, 1, 'the outcome is unknown: it may have spent a credit, so it is not repeated');
});
