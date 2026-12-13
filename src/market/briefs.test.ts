import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, insert, one, run, now } from '../core/db';
import { sharedSuppression } from '../core/suppression';
import { drawArm, evidenceFor } from './briefs';
import { signalScore } from '../portfolio/portfolio';
import { call, BROWSER } from '../server/testkit';
import { makeOutreach } from '../stages/outreach';
import { ctxFor, seedTest, seedPage, seedProspects, SETTINGS, fakeApollo, fakeGenerate } from '../stages/outbound-testkit';

after(closeDb);
test('one sourced offer through draft, review, tracked link, private pilot and withdrawal', async () => {
  const { test: t, hypothesis } = await seedTest(3);
  t.kind = 'population';
  await run("UPDATE tests SET kind='population' WHERE id=?", t.id);
  const page = await seedPage(t, hypothesis);
  await insert('company_runs', {
    test_id: t.id,
    plan_json: '{"targetCalls":3}',
    published_page: page.id,
    ends_at: new Date(Date.now() + 86400000).toISOString(),
  });
  const domain = 'example.org',
    quote = 'We need a support routing partner';
  await insert('run_sources', {
    test_id: t.id,
    domain,
    url: 'https://example.org/support',
    quote,
    score: 25,
    action: 'Test & compare routing.',
    published: now(),
  });
  await seedProspects(t, hypothesis, 1, { domain });
  assert.equal(await evidenceFor(t.id, { domain, email: 'x@wrong.org' }), undefined);
  const model = fakeGenerate(({ input }) => ({
    variants: input.angles.map((a: { name: string }) => ({
      angle: a.name,
      subject: 'Support routing pilot',
      body: 'Hi {{first_name}}, your request says “{{evidence}}”. Would this trial help? {{link}}',
    })),
  }));
  const out = await makeOutreach({
    apollo: fakeApollo(),
    settings: SETTINGS,
    generateJson: model.fn,
    autoApprove: async () => ({ approved: true, reason: 'test' }),
  })(await ctxFor(t));
  assert.equal(out.next, 'awaiting_approval', out.summary);
  const m = await one<{ id: string; body: string }>("SELECT id,body FROM messages WHERE test_id=? AND status='held'", t.id);
  assert.ok(m?.body.includes(quote));
  const path = '/briefs/' + m!.id;
  assert.equal((await call(path)).status, 404);
  const approval = (await call('/api/approvals')).json;
  assert.ok(JSON.stringify(approval).includes('Test & compare routing.'));
  await run("UPDATE messages SET status='sent',sent_at=? WHERE id=?", now(), m!.id);
  assert.ok((await call('/r/' + m!.id)).headers.get('location')?.endsWith(path));
  const brief = await call(path, { headers: { 'user-agent': BROWSER } });
  assert.equal(brief.status, 200);
  assert.ok(brief.text.includes(quote) && brief.text.includes('Test &amp; compare') && !brief.text.includes('@example.org'));
  assert.ok(await one('SELECT 1 FROM messages WHERE id=? AND brief_viewed_at IS NOT NULL', m!.id));
  await run('UPDATE company_runs SET published_page=NULL WHERE test_id=?', t.id);
  assert.equal((await call(path)).status, 404);
});
test('response evidence informs sampling while the company signal counts booking attribution only', () => {
  const arms = [
    { id: 'first', wins: 0, trials: 50 },
    { id: 'second', wins: 40, trials: 50 },
  ];
  assert.equal(
    drawArm(arms, () => 0.3),
    'second',
  );
  assert.equal(
    signalScore({ positive: 10, signups: 20, sent: 50, company: { bookedProspects: 1 } }),
    signalScore({ positive: 1, signups: 0, sent: 50 }),
  );
});
test('shared suppression accepts plain and hashed exports, reloads changes and fails closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pivot-test-'));
  const filename = join(dir, 'blocked');
  try {
    await assert.rejects(sharedSuppression('x@example.org', filename));
    writeFileSync(filename, '# CRM\nx@example.org\n' + createHash('sha256').update('y@example.org').digest('hex'));
    for (const email of ['X@EXAMPLE.ORG', 'y@example.org']) assert.equal(await sharedSuppression(email, filename), true);
    assert.equal(await sharedSuppression('z@example.org', filename), false);
    writeFileSync(filename, 'a broken export');
    await assert.rejects(sharedSuppression('z@example.org', filename));
  } finally {
    rmSync(dir, { recursive: true });
  }
});
