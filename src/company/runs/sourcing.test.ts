import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bookCall, freeStarts } from '../native-calendar';
import { verifySource, explore } from './explorations';
import { createHmac } from 'node:crypto';
import { call, post } from '../../server/testkit';
import { companyYaml, readPlan } from './company-plan';
import { closeDb, insert, now, one } from '../../core/db';
import { launchCompanies, companies } from './companies';
import { testMetrics } from '../../market/metrics';

after(closeDb);
const plan = readPlan(readFileSync('examples/chicago.json', 'utf8'));
const quote = 'Please send proposals for maintenance routing software.';
const page = { url: 'https://www.example.org/rfp', text: quote, title: 'RFP', published: now() };
const match = { index: 0, quote, blatancy: 5, deliverability: 4, action: 'Sketch a routing matrix for a review.' };
test('plans round-trip through YAML, rejecting extra authority and alias expansion', () => {
  assert.deepEqual(readPlan(companyYaml(plan)), plan);
  assert.throws(() => readPlan(companyYaml(plan) + 'approve: true\n'));
  assert.throws(() => readPlan('name: &a [1,2]\nidea: *a'));
});
test('a needle needs a dated page, a verbatim excerpt and a supported source index', async () => {
  assert.equal(verifySource(page, { ...match, quote: 'Made up' }), null);
  assert.equal(verifySource({ ...page, published: '2020-01-01' }, match), null);
  assert.equal(verifySource({ ...page, url: 'javascript:alert(1)' }, match), null);
  const answers: Record<string, unknown> = {
    'triage-demand': { queries: ['maintenance RFP'] },
    'verify-demand': { needs: [match, { ...match, index: 3 }] },
    'distill-demand': {
      offers: [
        { name: plan.name, idea: plan.idea, indices: [0, 0, 4] },
        { name: 'Duplicate', idea: 'No repeated domains', indices: [0] },
      ],
    },
  };
  const out = await explore(
    { kind: 'population', prompt: 'Chicago', budgetUsd: 5 },
    { log() {}, async addCost() {} },
    {
      generateJson: async ({ playbook, schema }) => schema.parse(answers[playbook]),
      exa: {
        search: async () => ({ results: [page], failed: [], costUsd: 0.01 }),
        contents: async () => {
          throw new Error('unexpected');
        },
      },
    },
  );
  assert.equal(out.length, 1);
  assert.deepEqual(
    out[0].sources.map((s) => [s.domain, s.score]),
    [['example.org', 20]],
  );
  const [id] = await launchCompanies('ws_default', { plans: [plan], deskOnly: true, budgetUsd: 1 }, [out[0].sources]);
  assert.ok(await one("SELECT 1 FROM tests WHERE id=? AND kind='population'", id));
  assert.ok(await one("SELECT 1 FROM research_notes WHERE test_id=? AND confidence='sourced' AND claim=?", id, quote));
});
test('Chicago hours adjust across DST and reject conflicts and daily overflow', () => {
  const at = Date.parse('2026-03-06T10:00:00Z');
  const slots = freeStarts(at, [], []);
  assert.equal(new Date(slots[0]).toISOString(), '2026-03-06T15:00:00.000Z');
  assert.ok(slots.includes(Date.parse('2026-03-09T14:00:00Z')));
  assert.equal(freeStarts(at, [], slots.slice(0, 4))[0], Date.parse('2026-03-09T14:00:00Z'));
  assert.equal(freeStarts(at, [{ start: '2026-03-06T14:45:00Z', end: '2026-03-06T14:55:00Z' }], [])[0], slots[1]);
});
test('native booking reserves a shared slot once, paid sessions deduplicate and exclude tests', async () => {
  const [id] = await launchCompanies('ws_default', { plans: [plan], deskOnly: false, budgetUsd: 5 });
  await insert('pages', { id: 'testpage', slug: 'native', test_id: id, title: 'Native', html: '<p>Page</p>', created_at: now() });
  const keys = ['PIVOT_GOOGLE_CLIENT_ID', 'PIVOT_GOOGLE_CLIENT_SECRET', 'PIVOT_GOOGLE_REFRESH_TOKEN', 'PIVOT_STRIPE_WEBHOOK_SECRET'];
  keys.forEach((k) => (process.env[k] = 'example'));
  const binding = await post('/api/companies/' + id + '/publish', {
    pageId: 'testpage',
    booking: 'google',
    eventType: null,
    checkout: 'https://buy.stripe.com/test_example',
    stripeLink: 'plink_demo',
  });
  assert.equal(binding.status, 200, binding.text);
  const slot = freeStarts(Date.now(), [], [])[1];
  let invites = 0;
  const provider = async () => ({
    busy: async () => [],
    invite: async (id: string) => {
      invites++;
      return { id };
    },
  });
  const submit = () => bookCall('native', slot, 'a@example.com', provider);
  assert.deepEqual((await Promise.all([submit(), submit()])).sort(), [false, true]);
  assert.equal(invites, 1);
  assert.equal((await testMetrics(id)).calls, 1);
  const t = Math.floor(Date.now() / 1000);
  const pay = async (livemode = true, secret = 'example', timestamp = t) => {
    const payload = {
      type: 'checkout.session.completed',
      created: t + 1,
      livemode,
      data: { object: { id: 'cs_live_demo', payment_link: 'plink_demo', payment_status: 'paid', amount_total: 2500, currency: 'usd' } },
    };
    const mac = createHmac('sha256', secret)
      .update(timestamp + '.' + JSON.stringify(payload))
      .digest('hex');
    return post('/webhooks/stripe', payload, { 'stripe-signature': 't=' + timestamp + ',v1=' + mac });
  };
  assert.equal((await pay(true, 'bad')).status, 401);
  assert.equal((await pay(true, 'example', t - 400)).status, 401);
  assert.equal((await pay(false)).status, 200);
  assert.equal((await companies('ws_default')).runs[0].paid, 0);
  await pay();
  await pay();
  const row = (await companies('ws_default')).runs.find((r) => r.id === id)!;
  assert.equal(row.gross, 2500);
  assert.equal(row.paid, 1);
  const token = await one<{ pay_token: string }>('SELECT pay_token FROM company_runs WHERE test_id=?', id);
  assert.equal((await call('/pay/' + token?.pay_token)).headers.get('location'), 'https://buy.stripe.com/test_example');
  keys.forEach((k) => delete process.env[k]);
});
