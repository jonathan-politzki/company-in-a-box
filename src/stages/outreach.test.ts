import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { all, count, one, run, suppress } from '../db';
import { EffectInFlightError, UncertainEffectError, resolveEffect } from '../effects';
import { decide, pendingApprovals } from '../gate';
import { OPT_OUT } from '../guards';
import { trackedUrl } from '../links';
import { batchClass, type BatchPayload } from '../policy';
import { ApolloAuthError } from '../tools/apollo';
import type { SenderProfile } from '../sender';
import type { Approval, Message, Variant } from '../types';
import { makeOutreach, senderProblems } from './outreach';
import { ADDRESS, SETTINGS, ctxFor, fakeApollo, fakeGenerate, goodDrafts, httpLike, prospectRow, seedPage, seedProspects, seedTest } from './outbound-testkit';
import { closeDb as closeDbAfterTests } from '../db';

// Close the database when the file is done, so the process exits at once.
after(() => closeDbAfterTests());

const variantsOf = (testId: string) => all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY created_at, label', testId);
const held = (testId: string) => all<Message>("SELECT * FROM messages WHERE test_id = ? AND direction = 'out' AND status = 'held' ORDER BY created_at, id", testId);
const approvalsOf = (testId: string) => all<Approval>('SELECT * FROM approvals WHERE test_id = ? ORDER BY created_at, id', testId);
const drafts = () => fakeGenerate(({ input }) => goodDrafts(input.angles, input.has_page));
const never = async () => ({ approved: false, reason: 'off' });

test('drafts one variant per angle and holds a fully rendered email per prospect for approval', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  const page = await seedPage(t, hypothesis);
  const people = await seedProspects(t, hypothesis, 6);
  const apollo = fakeApollo();
  const gen = drafts();
  const res = await makeOutreach({ apollo, generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 4 } })(await ctxFor(t));

  assert.equal(res.next, 'awaiting_approval');
  assert.equal(gen.calls.length, 1);
  assert.equal(gen.calls[0].playbook, 'outreach');
  assert.equal(gen.calls[0].input.has_page, true);

  const vs = await variantsOf(t.id);
  assert.deepEqual(vs.map((v) => [v.label, v.angle, v.status]), [['A', 'time', 'draft'], ['B', 'quality', 'draft']]);

  // Only what the batch needs is revealed, one person per call, each under its own ledger key.
  assert.equal(apollo.reveals.length, 4);
  assert.ok(apollo.reveals.every((r) => r.length === 1));
  const ledger = await all<{ idempotency_key: string; status: string }>("SELECT idempotency_key, status FROM effects WHERE test_id = ? AND kind = 'apollo.reveal'", t.id);
  assert.deepEqual(ledger.map((e) => e.idempotency_key).sort(), people.slice(0, 4).map((p) => `apollo.reveal:${p.source_id}`).sort());
  assert.ok(ledger.every((e) => e.status === 'done'));

  const msgs = await held(t.id);
  assert.equal(msgs.length, 4);
  assert.deepEqual(msgs.map((m) => m.variant_id).sort(), [vs[0].id, vs[0].id, vs[1].id, vs[1].id].sort(), 'variants go round-robin');
  for (const m of msgs) {
    const p = await prospectRow(m.prospect_id!);
    assert.equal(p.status, 'queued');
    assert.ok(p.email);
    assert.ok(m.body.startsWith(`Hi ${p.first_name},`));
    assert.ok(m.body.includes(p.company!));
    assert.ok(m.body.includes(trackedUrl(m.id, SETTINGS.publicBaseUrl)), 'its own tracked link');
    assert.ok(m.body.includes('Sam Founder'));
    assert.ok(m.body.includes(OPT_OUT));
    assert.ok(m.body.trimEnd().endsWith(ADDRESS));
    assert.doesNotMatch(m.body, /\{\{/);
  }
  let stillFound = 0;
  for (const p of people) if ((await prospectRow(p.id)).status === 'found') stillFound++;
  assert.equal(stillFound, 2);

  const [approval] = await pendingApprovals(t.id);
  assert.equal(approval.kind, 'send_batch');
  assert.equal(approval.workspace_id, t.workspace_id);
  const payload = JSON.parse(approval.payload_json) as BatchPayload;
  assert.deepEqual([...payload.messageIds].sort(), msgs.map((m) => m.id).sort());
  assert.deepEqual(payload.variantIds, vs.map((v) => v.id));
  assert.equal(payload.pageId, page.id);
  assert.equal(payload.policyClass, await batchClass('outreach'), 'the batch names its class, for the approval policy');
  assert.match(approval.summary, /4 emails to Heads of support/);
  assert.match(approval.summary, /A ".*" \(time, 2\)/);
  assert.match(approval.summary, /dry run/);
});

test('without a page the emails carry no link, and the batch never exceeds the daily cap', async () => {
  const { test: t, hypothesis } = await seedTest(3);
  await seedProspects(t, hypothesis, 8);
  const gen = drafts();
  await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 10, dailySendCap: 3 } })(await ctxFor(t));
  assert.equal(gen.calls[0].input.has_page, false);
  const msgs = await held(t.id);
  assert.equal(msgs.length, 3);
  assert.equal(new Set(msgs.map((m) => m.variant_id)).size, 3);
  for (const m of msgs) assert.doesNotMatch(m.body, /https?:\/\//);
});

test('people the guards refuse are dropped, people who opted out are suppressed, and the batch is filled from the rest', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  const [free, gone, noEmail, abroad, unknown] = await seedProspects(t, hypothesis, 5);
  const ok = await seedProspects(t, hypothesis, 3);
  await suppress(`${gone.source_id}@${gone.domain}`, 'unsubscribe', t.workspace_id);
  await run("UPDATE prospects SET country = 'Germany' WHERE id = ?", abroad.id);
  await run('UPDATE prospects SET country = NULL WHERE id = ?', unknown.id);
  const apollo = fakeApollo({
    emailFor: (r) => (r.id === free.source_id ? { email: 'someone@gmail.com' } : r.id === noEmail.source_id ? { email: null, emailStatus: 'unavailable' } : {}),
  });
  const res = await makeOutreach({ apollo, generateJson: drafts().fn, settings: { ...SETTINGS, batchSize: 5 } })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');
  assert.deepEqual((await held(t.id)).map((m) => m.prospect_id).sort(), ok.map((p) => p.id).sort());
  for (const p of [free, noEmail, abroad, unknown]) assert.equal((await prospectRow(p.id)).status, 'dropped');
  assert.equal((await prospectRow(gone.id)).status, 'suppressed', 'asked not to be contacted: a different thing from a guard refusal');
  for (const p of ok) assert.equal((await prospectRow(p.id)).status, 'queued', 'someone chosen in an early round is not dropped by a later one');
  // Nobody outside the United States cost a credit.
  const revealed = apollo.reveals.flat().map((r) => r.id);
  assert.ok(!revealed.includes(abroad.source_id!) && !revealed.includes(unknown.source_id!));
});

test('when no prospect survives it pauses with the reason and asks for nothing', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 3);
  const apollo = fakeApollo({ emailFor: () => ({ email: 'x@yahoo.com' }) });
  const res = await makeOutreach({ apollo, generateJson: drafts().fn, settings: SETTINGS })(await ctxFor(t));
  assert.equal(res.next, 'prospects');
  assert.match(res.pause ?? '', /nobody to write to/);
  assert.match(res.pause ?? '', /free or personal mailbox/);
  assert.equal((await pendingApprovals(t.id)).length, 0);
  assert.equal((await held(t.id)).length, 0);
});

test('a rejected batch is redrafted using the note, and the old drafts are retired', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedPage(t, hypothesis);
  await seedProspects(t, hypothesis, 4);
  const apollo = fakeApollo();
  const gen = fakeGenerate(({ input }, nth) => goodDrafts(input.angles, input.has_page, nth === 1 ? '' : ' in plainer words'));
  const stage = makeOutreach({ apollo, generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 4 } });

  await stage(await ctxFor(t));
  const first = await variantsOf(t.id);
  const firstMsgs = await held(t.id);
  const [approval] = await pendingApprovals(t.id);

  // While it waits, running outreach again changes nothing.
  assert.equal((await stage(await ctxFor(t))).next, 'awaiting_approval');
  assert.equal(gen.calls.length, 1);
  assert.equal((await pendingApprovals(t.id)).length, 1);

  await decide(approval.id, 'rejected', 'Too salesy. Lead with the question.');
  const res = await stage(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');

  assert.equal(gen.calls.length, 2);
  const input = gen.calls[1].input;
  assert.equal(input.rejected.owner_note, 'Too salesy. Lead with the question.');
  assert.deepEqual(input.rejected.previous_drafts.map((d: { subject: string }) => d.subject), first.map((v) => v.subject));

  const vs = await variantsOf(t.id);
  assert.deepEqual(vs.map((v) => [v.label, v.status]), [['A', 'retired'], ['B', 'retired'], ['C', 'draft'], ['D', 'draft']]);
  for (const m of firstMsgs) assert.equal((await one<Message>('SELECT * FROM messages WHERE id = ?', m.id))!.status, 'cancelled');

  const again = await held(t.id);
  assert.equal(again.length, 4);
  assert.ok(again.every((m) => m.variant_id === vs[2].id || m.variant_id === vs[3].id));
  assert.ok(again.every((m) => m.body.includes('in plainer words')));
  assert.deepEqual(again.map((m) => m.prospect_id).sort(), firstMsgs.map((m) => m.prospect_id).sort(), 'the same people, written to anew');
  assert.equal(apollo.reveals.flat().length, 4, 'emails already revealed are not paid for twice');

  const [next] = await pendingApprovals(t.id);
  assert.match(next.summary, /Redrafted after your rejection \("Too salesy/);
  assert.deepEqual((JSON.parse(next.payload_json) as BatchPayload).variantIds, [vs[2].id, vs[3].id]);
});

test('a draft that breaks the rules is sent back once with the problems, then refused', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 2);
  const bad = (angles: { name: string }[]) => ({
    variants: angles.map((a) => ({ angle: a.name, subject: 'hello', body: 'Hi {{first_name}}, see https://our-product.example.com and <b>buy</b> now?' })),
  });
  const gen = fakeGenerate(({ input }, nth) => (nth === 1 ? bad(input.angles) : goodDrafts(input.angles, false)));
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: SETTINGS })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');
  assert.equal(gen.calls.length, 2);
  const problems: string[] = gen.calls[1].input.problems_with_your_last_attempt;
  assert.ok(problems.some((p) => /not a Pivot link/.test(p)));
  assert.ok(problems.some((p) => /HTML/.test(p)));

  const { test: t2, hypothesis: h2 } = await seedTest(2);
  await seedProspects(t2, h2, 2);
  const always = fakeGenerate(({ input }) => bad(input.angles));
  await assert.rejects(makeOutreach({ apollo: fakeApollo(), generateJson: always.fn, settings: SETTINGS })(await ctxFor(t2)), /did not pass the checks/);
  assert.equal((await variantsOf(t2.id)).length, 0);
  assert.equal((await pendingApprovals(t2.id)).length, 0);
});

test('with nothing configured (the default dry run) it still drafts, and the approval says nothing will be sent', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 2);
  // No settings: straight from config, which in test mode has no address, no sender and dry_run.
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: drafts().fn })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval', 'and with the policy at its default, every batch waits for a person');
  const msgs = await held(t.id);
  assert.equal(msgs.length, 2);
  assert.ok(msgs.every((m) => m.body.includes(OPT_OUT) && m.body.includes('postal address not set')));
  assert.match((await pendingApprovals(t.id))[0].summary, /dry run\. Approving records the batch and sends nothing/);
});

// ---------------------------------------------------------------------------
// Running again after a failure or a crash

/** What must hold however often the stage ran: one set of variants, one held email per person, one approval for them. */
async function assertOneBatch(testId: string, angles: number, size: number) {
  const vs = (await variantsOf(testId)).filter((v) => v.status !== 'retired');
  assert.equal(vs.length, angles, 'one set of variants');
  const msgs = await held(testId);
  assert.equal(msgs.length, size);
  assert.equal(new Set(msgs.map((m) => m.prospect_id)).size, size, 'one held email per prospect');
  const approvals = await approvalsOf(testId);
  assert.equal(approvals.length, 1, 'one approval');
  assert.deepEqual([...(JSON.parse(approvals[0].payload_json) as BatchPayload).messageIds].sort(), msgs.map((m) => m.id).sort(), 'for exactly the held emails');
}

test('a failure at any reveal: the next run finishes the batch, and nobody is revealed or paid for twice', async () => {
  const size = 5;
  for (let dieAt = 1; dieAt <= size; dieAt++) {
    const { test: t, hypothesis } = await seedTest(2);
    await seedProspects(t, hypothesis, size);
    let armed = true;
    // Apollo refuses the nth reveal outright (a definite failure: nothing was spent).
    const apollo = fakeApollo({ fail: (m, nth) => (armed && m === 'reveal' && nth === dieAt ? httpLike('apollo POST /people/bulk_match: 422 refused', true) : null) });
    const gen = drafts();
    const stage = makeOutreach({ apollo, generateJson: gen.fn, settings: { ...SETTINGS, batchSize: size }, autoApprove: never });

    await assert.rejects(stage(await ctxFor(t)), /422 refused/);
    assert.equal((await approvalsOf(t.id)).length, 0, 'nothing is filed by a run that did not finish');
    assert.equal((await held(t.id)).length, 0);
    armed = false;
    const res = await stage(await ctxFor(t));
    assert.equal(res.next, 'awaiting_approval');

    await assertOneBatch(t.id, 2, size);
    assert.equal(gen.calls.length, 1, 'the variants written by the first run are used, not drafted again');
    const perPerson = new Map<string, number>();
    for (const r of apollo.reveals.flat()) perPerson.set(r.id, (perPerson.get(r.id) ?? 0) + 1);
    // Only the one refused call was made twice; every reveal that answered was made once.
    assert.equal([...perPerson.values()].filter((n) => n > 1).length, 1);
    assert.equal(apollo.reveals.length, size + 1);
    // A third run, with everything in place, changes nothing.
    assert.equal((await stage(await ctxFor(t))).next, 'awaiting_approval');
    await assertOneBatch(t.id, 2, size);
    assert.equal(apollo.reveals.length, size + 1);
  }
});

test('a reveal whose outcome is unknown stops the stage untouched: it may have spent a credit, so it is never repeated blindly', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  const people = await seedProspects(t, hypothesis, 3);
  let armed = true;
  const apollo = fakeApollo({ fail: (m, nth) => (armed && m === 'reveal' && nth === 2 ? httpLike('apollo POST /people/bulk_match: timed out', false) : null) });
  const stage = makeOutreach({ apollo, generateJson: drafts().fn, settings: { ...SETTINGS, batchSize: 3 }, autoApprove: never });

  await assert.rejects(stage(await ctxFor(t)), UncertainEffectError);
  armed = false;
  await assert.rejects(stage(await ctxFor(t)), UncertainEffectError, 'still stopped on the next attempt');
  assert.equal(apollo.reveals.length, 2, 'the uncertain reveal was not sent again');
  assert.equal((await approvalsOf(t.id)).length, 0);

  // A person looks in Apollo, sees no credit was spent, and says so. The stage then finishes.
  await resolveEffect(`apollo.reveal:${people[1].source_id}`, 'failed');
  assert.equal((await stage(await ctxFor(t))).next, 'awaiting_approval');
  await assertOneBatch(t.id, 2, 3);
});

test('a worker that died during a reveal leaves it uncertain; one that died between steps is simply continued', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  const people = await seedProspects(t, hypothesis, 3);
  const apollo = fakeApollo();
  const stage = makeOutreach({ apollo, generateJson: drafts().fn, settings: { ...SETTINGS, batchSize: 3 }, autoApprove: never });
  // As a crash mid-call leaves it: the ledger row written, no result, the worker long gone.
  const long = new Date(Date.now() - 3_600_000).toISOString();
  const ctx = await ctxFor(t);
  await run(
    "INSERT INTO effects (id, idempotency_key, kind, provider, test_id, run_id, status, cost_usd, created_at) VALUES (?, ?, 'apollo.reveal', 'apollo', ?, ?, 'pending', 0, ?)",
    'e_crashed',
    `apollo.reveal:${people[0].source_id}`,
    t.id,
    ctx.runId,
    long,
  );
  await assert.rejects(stage(await ctxFor(t)), UncertainEffectError);
  assert.equal(apollo.reveals.length, 0);
  // The person found the email was revealed; they record the result and the stage uses it without paying again.
  await resolveEffect(`apollo.reveal:${people[0].source_id}`, 'done', {
    person: { id: people[0].source_id, firstName: 'Dana', lastName: 'Lee', name: 'Dana Lee', title: null, company: null, domain: null, linkedinUrl: null, country: 'United States', raw: null, email: 'dana@resolved-co.test', emailStatus: 'verified' },
    creditsUsed: 1,
  });
  assert.equal((await stage(await ctxFor(t))).next, 'awaiting_approval');
  assert.equal(apollo.reveals.flat().some((r) => r.id === people[0].source_id), false);
  assert.equal((await prospectRow(people[0].id)).email, 'dana@resolved-co.test');
  await assertOneBatch(t.id, 2, 3);
});

test('the same person found by two tests is revealed, and paid for, once', async () => {
  const a = await seedTest(1);
  const b = await seedTest(1);
  const [pa] = await seedProspects(a.test, a.hypothesis, 1, { source_id: 'ap_shared_person', domain: 'shared-co.test' });
  await seedProspects(b.test, b.hypothesis, 1, { source_id: 'ap_shared_person', domain: 'shared-co.test' });
  const apollo = fakeApollo();
  const ctxA = await ctxFor(a.test);
  await makeOutreach({ apollo, generateJson: drafts().fn, settings: SETTINGS, autoApprove: never })(ctxA);
  const ctxB = await ctxFor(b.test);
  await makeOutreach({ apollo, generateJson: drafts().fn, settings: SETTINGS, autoApprove: never })(ctxB);
  assert.equal(apollo.reveals.length, 1);
  assert.equal((await prospectRow(pa.id)).email, 'ap_shared_person@shared-co.test');
  assert.equal((await held(b.test.id)).length, 1, 'the second test still got the address, from the ledger');
});

test('credits are logged, and charged to the test when the owner has priced a credit', async () => {
  const { test: t, hypothesis } = await seedTest(1);
  await seedProspects(t, hypothesis, 3);
  process.env.PIVOT_APOLLO_CREDIT_USD = '0.05';
  try {
    const ctx = await ctxFor(t);
    const stage = makeOutreach({ apollo: fakeApollo(), generateJson: drafts().fn, settings: { ...SETTINGS, batchSize: 3 }, autoApprove: never });
    const res = await stage(ctx);
    assert.match(res.summary, /3 work emails revealed/);
    assert.ok(ctx.logs.some((l) => /Work emails revealed for this batch: 3/.test(l)));
    assert.deepEqual(ctx.costs, [0.05, 0.05, 0.05]);
    assert.equal(await count("SELECT (SUM(cost_usd) * 100)::int AS n FROM effects WHERE test_id = ? AND kind = 'apollo.reveal'", t.id), 15);
    // Running again charges nothing more.
    const again = await ctxFor(t);
    await stage(again);
    assert.deepEqual(again.costs, []);
  } finally {
    delete process.env.PIVOT_APOLLO_CREDIT_USD;
  }
});

test('a key Apollo refuses pauses with what to fix; nothing is drafted for approval', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 2);
  const apollo = fakeApollo({ fail: (m) => (m === 'reveal' ? new ApolloAuthError(401, 'Apollo refused the API key (401). APOLLO_API_KEY in .env is wrong, expired or a placeholder.') : null) });
  const res = await makeOutreach({ apollo, generateJson: drafts().fn, settings: SETTINGS, autoApprove: never })(await ctxFor(t));
  assert.equal(res.next, 'outreach');
  assert.match(res.pause ?? '', /APOLLO_API_KEY in \.env is wrong/);
  assert.equal(apollo.reveals.length, 1, 'one call, not one per person and not three tries');
  assert.equal((await approvalsOf(t.id)).length, 0);

  const none = await seedTest(2);
  await seedProspects(none.test, none.hypothesis, 2);
  const res2 = await makeOutreach({ apollo: fakeApollo({ configured: false }), generateJson: drafts().fn, settings: SETTINGS, autoApprove: never })(await ctxFor(none.test));
  assert.match(res2.pause ?? '', /APOLLO_API_KEY is not set/);
});

test('two attempts at the same step at once leave one set of variants, one held email per person and one approval', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 4);
  const apollo = fakeApollo();
  const gen = drafts();
  const stage = makeOutreach({ apollo, generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 4 }, autoApprove: never });
  const results = await Promise.allSettled([stage(await ctxFor(t)), stage(await ctxFor(t))]);
  // The loser either finds the winner's batch or backs off because a reveal is in flight; it never writes a second batch.
  for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof EffectInFlightError, String(r.reason));
  if (!(await approvalsOf(t.id)).length) await stage(await ctxFor(t));
  await assertOneBatch(t.id, 2, 4);
  const perPerson = new Map<string, number>();
  for (const r of apollo.reveals.flat()) perPerson.set(r.id, (perPerson.get(r.id) ?? 0) + 1);
  assert.ok([...perPerson.values()].every((n) => n === 1), 'nobody was revealed twice');
});

test('the database itself refuses a second waiting email to the same person', async () => {
  const { test: t, hypothesis } = await seedTest(1);
  await seedProspects(t, hypothesis, 1);
  await makeOutreach({ apollo: fakeApollo(), generateJson: drafts().fn, settings: SETTINGS, autoApprove: never })(await ctxFor(t));
  const [m] = await held(t.id);
  await assert.rejects(
    run("INSERT INTO messages (id, test_id, prospect_id, direction, body, status, created_at) VALUES ('m_second', ?, ?, 'out', 'again', 'held', ?)", t.id, m.prospect_id, new Date().toISOString()),
    /unique|duplicate/i,
  );
});

test('a batch approved before the stage handed over goes to sending, not to a second draft', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 6);
  const gen = drafts();
  const stage = makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 3 }, autoApprove: never });
  await stage(await ctxFor(t));
  // The process died after filing; a person approved while the test still stood at "outreach".
  const [approval] = await pendingApprovals(t.id);
  await decide(approval.id, 'approved');
  const res = await stage(await ctxFor(t));
  assert.equal(res.next, 'send');
  assert.equal((await approvalsOf(t.id)).length, 1);
  assert.equal((await held(t.id)).length, 3, 'no second batch was drafted for the three people still free');
});

test('the policy is asked once a batch is filed, and again on a rerun; its yes sends the test on, its failure holds', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 2);
  const asked: string[] = [];
  let answer: 'no' | 'yes' | 'throw' = 'throw';
  const stage = makeOutreach({
    apollo: fakeApollo(),
    generateJson: drafts().fn,
    settings: SETTINGS,
    autoApprove: async (id) => {
      asked.push(id);
      if (answer === 'throw') throw new Error('policy is broken');
      if (answer === 'yes') await decide(id, 'approved', 'earned', 'policy:test');
      return { approved: answer === 'yes', reason: 'ten clean batches' };
    },
  });
  const ctx = await ctxFor(t);
  const first = await stage(ctx);
  assert.equal(first.next, 'awaiting_approval', 'a policy that cannot decide never lets a batch through');
  assert.ok(ctx.logs.some((l) => /policy is broken/.test(l)));

  answer = 'no';
  assert.equal((await stage(await ctxFor(t))).next, 'awaiting_approval');
  answer = 'yes';
  const res = await stage(await ctxFor(t));
  assert.equal(res.next, 'send');
  assert.match(res.summary, /approved by policy, not by a person/);
  const [approval] = await approvalsOf(t.id);
  assert.deepEqual(asked, [approval.id, approval.id, approval.id]);
  assert.equal(approval.decided_by, 'policy:test');
  // Dying right after the policy's decision: the next run goes to sending.
  assert.equal((await stage(await ctxFor(t))).next, 'send');
  assert.equal((await approvalsOf(t.id)).length, 1);
});

// ---------------------------------------------------------------------------
// Who is writing: the sender profile, discovery emails, and the people source

const PROFILE: SenderProfile = {
  name: 'Sam Rivera',
  role: 'Founder',
  company: '',
  facts: ['I ran dispatch at a regional freight broker for six years.', 'I have personally booked more than 4,000 loads.'],
};
const withProfile = async (): Promise<SenderProfile | null> => PROFILE;

/** An honest discovery note: one fact word for word, nothing built, one question. */
const discoveryBody = (question: string, about = PROFILE.facts[0]) =>
  `Hi {{first_name}},\n\nI'm Sam, a founder. ${about} I'm starting a company to solve problems for people who run operations at brokers like {{company}}, and I haven't built anything yet.\n\n${question}`;
const discoveryDrafts = (questions: { name: string; question: string }[], about?: string) => ({
  variants: questions.map((q) => ({ angle: q.name, subject: `a question about ${q.name}`, body: discoveryBody(q.question, about) })),
});
const cleanCheck = (emails: { variant: number }[]) => ({ results: emails.map((e) => ({ variant: e.variant, unsupported_claims: [] as string[] })) });

/** A discovery test whose hypothesis asks questions, as the segment stage leaves it. */
async function seedDiscovery(prospects: number) {
  const { test: t, hypothesis } = await seedTest(2, { kind: 'discovery', idea: 'heads of operations at US freight brokers' });
  await run('UPDATE hypotheses SET angles_json = ?, offer = ? WHERE id = ?', JSON.stringify([
    { name: 'time sink', pitch: 'Which recurring task eats the most of your week?' },
    { name: 'gave up on', pitch: 'What have you tried to fix in your operation and given up on?' },
  ]), 'Nothing to sell yet.', hypothesis.id);
  const people = await seedProspects(t, hypothesis, prospects);
  return { t, hypothesis, people };
}

test('a discovery test with no sender profile is paused with how to set one; nothing is drafted and no credit is spent', async () => {
  for (const profile of [null, { ...PROFILE, facts: [] }]) {
    const { t } = await seedDiscovery(2);
    const apollo = fakeApollo();
    const gen = drafts();
    const res = await makeOutreach({ apollo, generateJson: gen.fn, settings: SETTINGS, senderProfile: async () => profile })(await ctxFor(t));
    assert.equal(res.next, 'outreach');
    assert.match(res.pause ?? '', /pivot sender set/);
    assert.equal(gen.calls.length, 0);
    assert.equal(apollo.reveals.length, 0);
    assert.equal((await variantsOf(t.id)).length, 0);
    assert.equal((await approvalsOf(t.id)).length, 0);
  }
});

test('a discovery batch asks a question from the profile\'s facts only: no link, no page, a fact word for word, held for a person', async () => {
  const { t, hypothesis } = await seedDiscovery(3);
  await seedPage(t, hypothesis); // even if a page somehow exists, a discovery email never links to it
  const gen = fakeGenerate(({ playbook, input }) => (playbook === 'sender-check' ? cleanCheck(input.emails) : discoveryDrafts(input.questions)));
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 3 }, senderProfile: withProfile })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval', 'a discovery batch waits for a person like any other');

  assert.deepEqual(gen.calls.map((c) => [c.playbook, c.model]), [['discovery-outreach', undefined], ['sender-check', 'fast']]);
  const input = gen.calls[0].input;
  // Everything the writer is told about the sender is the profile. There is nothing else to draw on.
  assert.deepEqual(input.sender, { name: 'Sam Rivera', role: 'Founder', company: null, facts: PROFILE.facts });
  assert.deepEqual(Object.keys(input).sort(), ['questions', 'segment_in_the_owners_words', 'sender', 'what_we_have', 'who_we_are_asking', 'word_limit']);
  assert.deepEqual(input.questions.map((q: { name: string }) => q.name), ['time sink', 'gave up on']);
  // The second reader gets the facts and the drafts.
  assert.deepEqual(gen.calls[1].input.sender_facts, PROFILE.facts);
  assert.equal(gen.calls[1].input.emails.length, 2);

  const msgs = await held(t.id);
  assert.equal(msgs.length, 3);
  for (const m of msgs) {
    assert.ok(m.body.includes(PROFILE.facts[0]), 'the fact, as the owner wrote it');
    assert.doesNotMatch(m.body, /https?:\/\/|\{\{/);
    assert.equal((m.body.match(/\?/g) ?? []).length, 1, 'one question');
    assert.ok(m.body.includes(OPT_OUT) && m.body.trimEnd().endsWith(ADDRESS));
  }
  const [approval] = await pendingApprovals(t.id);
  const payload = JSON.parse(approval.payload_json) as BatchPayload;
  assert.equal(payload.pageId, null);
  assert.equal(payload.policyClass, await batchClass('discovery-outreach'), 'its own class: approval earned by idea tests does not carry over');
  assert.notEqual(payload.policyClass, await batchClass('outreach'));
  assert.match(approval.summary, /Discovery: each asks one question and offers nothing/);
});

test('discovery keeps every limit: the daily cap, work addresses, the United States, suppression, one email per person', async () => {
  const { t, people } = await seedDiscovery(7);
  const [free, gone, abroad, ...ok] = people;
  await suppress(`${gone.source_id}@${gone.domain}`, 'unsubscribe', t.workspace_id);
  await run("UPDATE prospects SET country = 'Canada' WHERE id = ?", abroad.id);
  const apollo = fakeApollo({ emailFor: (r) => (r.id === free.source_id ? { email: 'someone@gmail.com' } : {}) });
  const gen = fakeGenerate(({ playbook, input }) => (playbook === 'sender-check' ? cleanCheck(input.emails) : discoveryDrafts(input.questions)));
  const res = await makeOutreach({ apollo, generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 50, dailySendCap: 3 }, senderProfile: withProfile })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');
  const msgs = await held(t.id);
  assert.equal(msgs.length, 3, 'never more than the daily cap, whatever batch size is asked for');
  assert.ok(msgs.every((m) => ok.some((p) => p.id === m.prospect_id)));
  assert.equal((await prospectRow(free.id)).status, 'dropped');
  assert.equal((await prospectRow(abroad.id)).status, 'dropped');
  assert.equal((await prospectRow(gone.id)).status, 'suppressed');
  assert.equal((await pendingApprovals(t.id)).length, 1);
});

test('a credential that is not in the profile is caught in code, the draft is sent back once, and the honest redraft is held', async () => {
  const { t } = await seedDiscovery(2);
  const invented = 'I spent ten years at Google building logistics software.';
  let drafts = 0;
  const gen = fakeGenerate(({ playbook, input }) => {
    if (playbook === 'sender-check') return cleanCheck(input.emails);
    return ++drafts === 1 ? discoveryDrafts(input.questions, `${PROFILE.facts[0]} ${invented}`) : discoveryDrafts(input.questions);
  });
  const ctx = await ctxFor(t);
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: SETTINGS, senderProfile: withProfile })(ctx);
  assert.equal(res.next, 'awaiting_approval');
  assert.deepEqual(gen.calls.map((c) => c.playbook), ['discovery-outreach', 'discovery-outreach', 'sender-check'], 'the cheap check refused the first draft before the second reader was paid');
  const problems: string[] = gen.calls[1].input.problems_with_your_last_attempt;
  assert.ok(problems.some((p) => /not one of the sender's facts as written/.test(p) && /ten years at google/i.test(p)));
  for (const m of await held(t.id)) assert.doesNotMatch(m.body, /Google/);
});

test('a claim only a reader would catch: the second model reading refuses it, and after a second failure the test is paused with nothing held', async () => {
  const { t } = await seedDiscovery(2);
  const subtle = 'Freight is an industry I know inside out.';
  const gen = fakeGenerate(({ playbook, input }) =>
    playbook === 'sender-check'
      ? { results: input.emails.map((e: { variant: number }) => ({ variant: e.variant, unsupported_claims: e.variant === 2 ? [subtle] : [] })) }
      : discoveryDrafts(input.questions, `${PROFILE.facts[0]} ${subtle}`),
  );
  const apollo = fakeApollo();
  const ctx = await ctxFor(t);
  const stage = makeOutreach({ apollo, generateJson: gen.fn, settings: SETTINGS, senderProfile: withProfile });
  const res = await stage(ctx);
  assert.equal(res.next, 'outreach');
  assert.match(res.pause ?? '', /not one of the facts in the sender profile/);
  assert.match(res.pause ?? '', /know inside out/);
  assert.match(res.pause ?? '', /Nothing was written to anyone/);
  assert.deepEqual(gen.calls.map((c) => c.playbook), ['discovery-outreach', 'sender-check', 'discovery-outreach', 'sender-check'], 'redrafted once, checked again, then stopped');
  assert.ok(gen.calls[2].input.problems_with_your_last_attempt.some((p: string) => /variant 2/.test(p) && /know inside out/.test(p)));
  assert.equal((await variantsOf(t.id)).length, 0, 'no variant was stored');
  assert.equal((await held(t.id)).length, 0);
  assert.equal((await approvalsOf(t.id)).length, 0);
  assert.equal(apollo.reveals.length, 0, 'and no credit was spent on people who would not be written to');
});

test('an email the second reader gave no answer for is not sent: silence is not a pass', async () => {
  const { t } = await seedDiscovery(2);
  const gen = fakeGenerate(({ playbook, input }) => (playbook === 'sender-check' ? { results: [{ variant: 1, unsupported_claims: [] }] } : discoveryDrafts(input.questions)));
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: SETTINGS, senderProfile: withProfile })(await ctxFor(t));
  assert.equal(res.next, 'outreach');
  assert.match(res.pause ?? '', /variant 2.*returned nothing/);
  assert.equal((await held(t.id)).length, 0);
});

test('a discovery email must use a fact as written, and one question: a reworded fact or a second question is sent back', async () => {
  const { t } = await seedDiscovery(2);
  let n = 0;
  const gen = fakeGenerate(({ playbook, input }) => {
    if (playbook === 'sender-check') return cleanCheck(input.emails);
    if (++n === 1) {
      return { variants: input.questions.map((q: { name: string; question: string }) => ({ angle: q.name, subject: 'a question', body: `Hi {{first_name}},\n\nI'm Sam, a founder with a background in freight dispatch, starting a company for people in your role. Nothing is built yet.\n\n${q.question} And what would you pay to fix it?` })) };
    }
    return discoveryDrafts(input.questions);
  });
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: SETTINGS, senderProfile: withProfile })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');
  const problems: string[] = gen.calls[1].input.problems_with_your_last_attempt;
  assert.ok(problems.some((p) => /exactly as written, word for word/.test(p)));
  assert.ok(problems.some((p) => /exactly one question/.test(p)));
});

test('senderProblems: what the code check passes and refuses', () => {
  const ok = { subject: 'a question about your week', body: discoveryBody('Which recurring task eats the most of your week?') };
  assert.deepEqual(senderProblems(ok, PROFILE, 'discovery'), []);
  // The same email with the fact stretched.
  const stretched = { ...ok, body: ok.body.replace('for six years', 'for nearly a decade') };
  assert.ok(senderProblems(stretched, PROFILE, 'discovery').some((p) => /word for word/.test(p)));
  assert.ok(senderProblems(stretched, PROFILE, 'discovery').some((p) => /i ran dispatch/.test(p)), 'and the reworded sentence is itself an unsupported claim');
  // Three facts is a biography.
  const three = { ...PROFILE, facts: [...PROFILE.facts, 'I hold a commercial driving licence.'] };
  const all3 = { ...ok, body: discoveryBody('Which task eats your week?', three.facts.join(' ')) };
  assert.ok(senderProblems(all3, three, 'discovery').some((p) => /uses 3 of the sender's facts/.test(p)));
  // An ordinary idea email need not use a fact, but may not invent one, with or without a profile.
  const idea = goodDrafts([{ name: 'time' }], false).variants[0];
  assert.deepEqual(senderProblems(idea, null, 'idea'), []);
  assert.deepEqual(senderProblems(idea, PROFILE, 'idea'), []);
  for (const lie of ['As a former VP at Stripe, I have seen this.', 'Our customers save ten hours a week.', "We're backed by Y Combinator.", 'I have 15 years of experience in support.']) {
    assert.equal(senderProblems({ ...idea, body: `${idea.body}\n\n${lie}` }, null, 'idea').length, 1, lie);
    assert.equal(senderProblems({ ...idea, body: `${idea.body}\n\n${lie}` }, PROFILE, 'idea').length, 1, lie);
  }
});

test('an ordinary idea test is given the profile when there is one and held to the same rule; without one nothing changes', async () => {
  const { test: t, hypothesis } = await seedTest(2);
  await seedProspects(t, hypothesis, 2);
  const gen = fakeGenerate(({ playbook, input }) => (playbook === 'sender-check' ? cleanCheck(input.emails) : goodDrafts(input.angles, input.has_page)));
  const res = await makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: SETTINGS, senderProfile: withProfile })(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');
  assert.deepEqual(gen.calls.map((c) => c.playbook), ['outreach', 'sender-check']);
  assert.deepEqual(gen.calls[0].input.sender.facts, PROFILE.facts);
  assert.equal((await pendingApprovals(t.id)).length, 1);
  assert.equal(JSON.parse((await pendingApprovals(t.id))[0].payload_json).policyClass, await batchClass('outreach'));

  // An invented credential in an idea email: sent back, then the test is paused.
  const b = await seedTest(2);
  await seedProspects(b.test, b.hypothesis, 2);
  const lying = fakeGenerate(({ playbook, input }) => {
    if (playbook === 'sender-check') return cleanCheck(input.emails);
    const d = goodDrafts(input.angles, false);
    d.variants[0].body += '\n\nI previously led support at Zendesk.';
    return d;
  });
  const res2 = await makeOutreach({ apollo: fakeApollo(), generateJson: lying.fn, settings: SETTINGS, senderProfile: withProfile })(await ctxFor(b.test));
  assert.equal(res2.next, 'outreach');
  assert.match(res2.pause ?? '', /led support at zendesk/i);
  assert.equal((await held(b.test.id)).length, 0);

  // No profile: one call, as before, and no `sender` in the input.
  const c = await seedTest(2);
  await seedProspects(c.test, c.hypothesis, 2);
  const plain = drafts();
  await makeOutreach({ apollo: fakeApollo(), generateJson: plain.fn, settings: SETTINGS })(await ctxFor(c.test));
  assert.equal(plain.calls.length, 1);
  assert.ok(!('sender' in plain.calls[0].input));
});

test('variants written under a fact the owner has since withdrawn are retired and written again', async () => {
  const { t, people } = await seedDiscovery(4);
  let profile: SenderProfile = PROFILE;
  const gen = fakeGenerate(({ playbook, input }) => (playbook === 'sender-check' ? cleanCheck(input.emails) : discoveryDrafts(input.questions, input.sender.facts[0])));
  const stage = makeOutreach({ apollo: fakeApollo(), generateJson: gen.fn, settings: { ...SETTINGS, batchSize: 2 }, senderProfile: async () => profile });
  await stage(await ctxFor(t));
  const [approval] = await pendingApprovals(t.id);
  await decide(approval.id, 'approved');
  // The batch went (as a dry run would leave it); the next batch is drafted after the owner changed the profile.
  await run("UPDATE messages SET status = 'dry_run' WHERE test_id = ? AND status = 'held'", t.id);
  profile = { ...PROFILE, facts: ['I have personally booked more than 4,000 loads.'] };
  const res = await stage(await ctxFor(t));
  assert.equal(res.next, 'awaiting_approval');
  const vs = await variantsOf(t.id);
  assert.deepEqual(vs.map((v) => v.status), ['retired', 'retired', 'draft', 'draft']);
  for (const m of await held(t.id)) {
    assert.ok(m.body.includes('booked more than 4,000 loads'));
    assert.doesNotMatch(m.body, /ran dispatch/);
  }
  assert.equal(people.length, 4);
});

test('work emails come from the people source: one reveal per person, no address means dropped, not ready means paused', async () => {
  const { test: t, hypothesis } = await seedTest(1);
  const [a, b, c] = await seedProspects(t, hypothesis, 3, { source: 'crustdata' });
  const asked: string[] = [];
  const people = {
    notReady: () => null,
    revealEmail: async (_ctx: unknown, p: { id: string; source_id: string | null; domain: string | null }) => {
      asked.push(p.id);
      return p.id === b.id ? { email: null, country: null } : { email: `${p.source_id}@${p.domain}`, country: 'United States' };
    },
  };
  const ctx = await ctxFor(t);
  const res = await makeOutreach({ people, generateJson: drafts().fn, settings: SETTINGS, autoApprove: never })(ctx);
  assert.equal(res.next, 'awaiting_approval');
  assert.deepEqual(asked, [a.id, b.id, c.id]);
  assert.deepEqual((await held(t.id)).map((m) => m.prospect_id).sort(), [a.id, c.id].sort());
  assert.equal((await prospectRow(b.id)).status, 'dropped', 'no verified work email');
  assert.equal((await prospectRow(a.id)).email, `${a.source_id}@${a.domain}`);
  assert.match(res.summary, /2 work emails revealed/);

  const down = await seedTest(1);
  await seedProspects(down.test, down.hypothesis, 2);
  const res2 = await makeOutreach({ people: { notReady: () => 'No people source is configured: set APOLLO_API_KEY.', revealEmail: async () => assert.fail('must not be asked') }, generateJson: drafts().fn, settings: SETTINGS })(await ctxFor(down.test));
  assert.equal(res2.next, 'outreach');
  assert.match(res2.pause ?? '', /No people source is configured/);
  assert.equal((await approvalsOf(down.test.id)).length, 0);
});
