import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { HANDLERS, KIND_STAGES, STAGES, createTest, createTests, concludeTest, hooks, pauseTest, promoteTest, resumeTest, runNow } from './engine';
import { fileCandidate, startFromCandidate } from './ideas';
import { allowSending, stopSending } from './control';
import { UncertainEffectError } from './effects';
import { decide, requestApproval } from './gate';
import { closeDb, count, getTest, insert, newId, now, one, run, update } from './db';
import { startWorker } from './worker';
import { config } from './config';
import type { RunnableStage, StageFn, Test } from './types';

const order: RunnableStage[] = ['research', 'hypothesize', 'panel', 'screen', 'page', 'prospects', 'outreach', 'send', 'signal', 'learn'];
let ran: string[] = [];

/** Replace every stage with a scripted one that records what ran. */
function script(overrides: Partial<Record<RunnableStage, StageFn>> = {}) {
  ran = [];
  for (const [i, name] of order.entries()) {
    const fallback: StageFn = async () => ({ next: order[i + 1] ?? 'concluded', summary: `${name} done` });
    STAGES[name] = async (ctx) => {
      ran.push(`${ctx.test.slug}:${name}`);
      return (overrides[name] ?? fallback)(ctx);
    };
  }
}
const stagesOf = (t: Test) => ran.filter((r) => r.startsWith(`${t.slug}:`)).map((r) => r.split(':')[1]);

const worker = startWorker({ handlers: HANDLERS, pollMs: 10, concurrency: 4 });
after(async () => {
  await worker.stop(1000);
  await closeDb();
});
/** Make queued retries due now, so tests do not wait out the backoff. */
const skipBackoff = () => run("UPDATE jobs SET run_at = ? WHERE status = 'queued'", now());

const askToSend: StageFn = async (ctx) => {
  const id = newId('m');
  await insert('messages', { id, test_id: ctx.test.id, direction: 'out', channel: 'email', body: 'hi', status: 'held', created_at: now() });
  await requestApproval({ testId: ctx.test.id, kind: 'send_batch', summary: '1 email', payload: { messageIds: [id], variantIds: [], pageId: null } });
  return { next: 'awaiting_approval', summary: 'drafted' };
};
/** Skip the allocator: screen goes straight to page. */
const straightToMarket: StageFn = async () => ({ next: 'page', summary: 'scored' });

test('a test runs stage by stage on its own and stops at the approval gate', async () => {
  script({ screen: straightToMarket, outreach: askToSend });
  const t = await createTest('Invoices for dog walkers');
  await worker.idle();
  assert.deepEqual(stagesOf(t), ['research', 'hypothesize', 'panel', 'screen', 'page', 'prospects', 'outreach']);
  assert.equal((await getTest(t.id))!.stage, 'awaiting_approval');
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status IN ('queued','running')", t.id), 0, 'nothing is queued while it waits for a person');
});

test('approval releases the send; nothing sends before it', async () => {
  script({ screen: straightToMarket, outreach: askToSend, signal: async () => ({ next: 'signal', summary: 'waiting', waitUntil: new Date(Date.now() + 3600_000).toISOString() }) });
  const t = await createTest('Approval idea');
  await worker.idle();
  assert.ok(!stagesOf(t).includes('send'));
  const a = (await one<{ id: string }>("SELECT id FROM approvals WHERE test_id = ? AND status = 'pending'", t.id))!;
  await decide(a.id, 'approved');
  await worker.idle();
  assert.deepEqual(stagesOf(t).slice(-2), ['send', 'signal']);
  assert.equal((await getTest(t.id))!.stage, 'signal');
  // The signal stage asked to wait an hour: its next job exists but is not due.
  const job = (await one<{ run_at: string }>("SELECT run_at FROM jobs WHERE test_id = ? AND status = 'queued'", t.id))!;
  assert.ok(job.run_at > now());
  await runNow(t.id);
  await worker.idle();
  assert.equal(stagesOf(t).filter((s) => s === 'signal').length, 2, 'run now ignores the wait');
});

test('rejection cancels the held messages, pauses, and resumes into a redraft', async () => {
  script({ screen: straightToMarket, outreach: askToSend });
  const t = await createTest('Rejected idea');
  await worker.idle();
  const a = (await one<{ id: string }>("SELECT id FROM approvals WHERE test_id = ? AND status = 'pending'", t.id))!;
  await decide(a.id, 'rejected', 'too salesy');
  await worker.idle();
  const paused = (await getTest(t.id))!;
  assert.equal(paused.status, 'paused');
  assert.match(paused.pause_reason!, /too salesy/);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND status = 'held'", t.id), 0);
  assert.ok(!stagesOf(t).includes('send'));
  await assert.rejects(decide(a.id, 'approved'), /already/);
  await resumeTest(t.id);
  await worker.idle();
  assert.equal(stagesOf(t).filter((s) => s === 'outreach').length, 2);
});

test('spending the budget pauses the test; more budget resumes it', async () => {
  script({ research: async (ctx) => (await ctx.addCost(3, 'model'), { next: 'hypothesize', summary: 'x' }), hypothesize: async () => ({ next: 'concluded', summary: 'end' }) });
  const t = await createTest('Costly idea', { budgetUsd: 2 });
  await worker.idle();
  const after = (await getTest(t.id))!;
  assert.equal(after.spent_usd, 3);
  assert.equal(after.status, 'paused');
  assert.match(after.pause_reason!, /Budget/);
  assert.deepEqual(stagesOf(t), ['research']);
  await resumeTest(t.id, { addBudgetUsd: 5 });
  await worker.idle();
  assert.deepEqual(stagesOf(t), ['research', 'hypothesize']);
});

test('a failing stage is retried with backoff, then the test is paused with the error', async () => {
  script({ research: async () => { throw new Error('search is down'); } });
  const t = await createTest('Failing idea');
  for (let i = 0; i < config.jobMaxAttempts; i++) {
    await worker.idle();
    await skipBackoff();
  }
  await worker.idle();
  const after = (await getTest(t.id))!;
  assert.equal(stagesOf(t).length, config.jobMaxAttempts);
  assert.equal(after.status, 'paused');
  assert.match(after.pause_reason!, /search is down/);
  assert.equal(after.stage, 'research');
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM runs WHERE test_id = ? AND status = 'failed'", t.id), config.jobMaxAttempts);
});

test('an outside action with an unknown outcome stops the test at once, with no retry', async () => {
  script({ screen: straightToMarket, outreach: async () => ({ next: 'send', summary: 'x' }), send: async () => { throw new UncertainEffectError('k', 'instantly.campaign.create', 'timed out'); } });
  const t = await createTest('Uncertain idea');
  await worker.idle();
  await skipBackoff();
  await worker.idle();
  const after = (await getTest(t.id))!;
  assert.equal(stagesOf(t).filter((s) => s === 'send').length, 1, 'send ran exactly once');
  assert.equal(after.status, 'paused');
  assert.match(after.pause_reason!, /not known whether/);
});

test('the stop switch keeps every send stage from running', async () => {
  script({ screen: straightToMarket, outreach: async () => ({ next: 'send', summary: 'x' }) });
  await stopSending('wrong copy went out');
  try {
    const t = await createTest('Stopped idea');
    await worker.idle();
    const after = (await getTest(t.id))!;
    assert.ok(!stagesOf(t).includes('send'));
    assert.equal(after.status, 'paused');
    assert.equal(after.stage, 'send', 'it keeps its place');
    assert.match(after.pause_reason!, /wrong copy went out/);
    await allowSending();
    await resumeTest(t.id);
    await worker.idle();
    assert.ok(stagesOf(t).includes('send'));
  } finally {
    await allowSending();
  }
});

test('a stage can pause the test with a reason', async () => {
  script({ research: async () => ({ next: 'learn', summary: 'dry run', pause: 'Dry run: nothing was sent.' }) });
  const t = await createTest('Dry idea');
  await worker.idle();
  const after = (await getTest(t.id))!;
  assert.equal(after.status, 'paused');
  assert.equal(after.stage, 'learn');
  assert.deepEqual(stagesOf(t), ['research']);
});

test('the cycle limit concludes a test as inconclusive', async () => {
  script({ research: async () => ({ next: 'learn', summary: 'x' }), learn: async () => ({ next: 'learn', summary: 'keep going' }) });
  const t = await createTest('Endless idea');
  await worker.idle();
  const after = (await getTest(t.id))!;
  assert.equal(after.status, 'concluded');
  assert.equal(after.verdict, 'inconclusive');
  assert.equal(after.cycle, config.maxCycles);
});

test('pausing and concluding cancel the queued job', async () => {
  script({ research: async () => ({ next: 'research', summary: 'wait', waitUntil: new Date(Date.now() + 3600_000).toISOString() }) });
  const a = await createTest('Pause me');
  const b = await createTest('Conclude me');
  await worker.idle();
  await pauseTest(a.id, 'by hand');
  await concludeTest(b.id, 'no_pull', 'changed my mind');
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id IN (?, ?) AND status = 'queued'", a.id, b.id), 0);
  await assert.rejects(runNow(a.id), /paused/);
  await assert.rejects(resumeTest(b.id), /concluded/);
});

test('the portfolio admits the best-scoring tests first, up to the market limit', async () => {
  // Fill the market to one free place, then offer two candidates.
  await run("UPDATE tests SET status = 'concluded', stage = 'concluded'");
  const old = config.maxInMarket;
  config.maxInMarket = 0; // nothing is admitted while both are being scored
  try {
    const scores: Record<string, number> = { 'weak-idea': 20, 'strong-idea': 90 };
    script({
      research: async () => ({ next: 'screen', summary: 'x' }),
      screen: async (ctx) => (await update('tests', ctx.test.id, { desk_score: scores[ctx.test.slug] }), { next: 'awaiting_capacity', summary: 'scored' }),
      page: async () => ({ next: 'page', summary: 'in market', waitUntil: new Date(Date.now() + 3600_000).toISOString() }),
    });
    const [weak, strong] = await createTests(['Weak idea', 'Strong idea', 'weak idea', '  ']);
    await worker.idle();
    assert.equal((await getTest(strong.id))!.stage, 'awaiting_capacity');
    config.maxInMarket = 1;
    await run("UPDATE jobs SET run_at = ? WHERE kind = 'system.allocate' AND status = 'queued'", now());
    await worker.idle();
    assert.equal((await getTest(strong.id))!.stage, 'page');
    assert.ok((await getTest(strong.id))!.promoted_at);
    assert.equal((await getTest(weak.id))!.stage, 'awaiting_capacity');
  } finally {
    config.maxInMarket = old;
  }
});

test('takeoff is detected from real signal and announced once', async () => {
  const announced: string[] = [];
  const original = hooks.onTakeoff;
  hooks.onTakeoff = async (t) => void announced.push(t.id);
  try {
    script({
      research: async () => ({ next: 'signal', summary: 'x' }),
      signal: async (ctx) => {
        // 25 sent, 6 positive replies.
        for (let i = 0; i < 25; i++) {
          const p = newId('pr');
          await insert('prospects', { id: p, test_id: ctx.test.id, source: 'manual', source_id: p, created_at: now() });
          await insert('messages', { id: newId('m'), test_id: ctx.test.id, prospect_id: p, direction: 'out', body: 'x', status: 'sent', sent_at: now(), created_at: now() });
          if (i < 6) await insert('messages', { id: newId('m'), test_id: ctx.test.id, prospect_id: p, direction: 'in', body: 'yes', status: 'received', classification: 'positive', created_at: now() });
        }
        return { next: 'learn', summary: 'collected' };
      },
      learn: async () => ({ next: 'signal', summary: 'again' }),
    });
    const t = await createTest('Rocket idea');
    await worker.idle();
    const after = (await getTest(t.id))!;
    assert.ok(after.takeoff_at);
    assert.ok(after.signal_score! > 0.05);
    assert.deepEqual(announced, [t.id], 'announced exactly once, though signal ran more than once');
  } finally {
    hooks.onTakeoff = original;
  }
});

test('a desk-only check stops before the market, and a person can promote it', async () => {
  script({ screen: async () => ({ next: 'awaiting_capacity', summary: 'scored' }), page: async () => ({ next: 'page', summary: 'in', waitUntil: new Date(Date.now() + 3600_000).toISOString() }) });
  const t = await createTest('Desk only idea', { deskOnly: true });
  await worker.idle();
  assert.deepEqual(stagesOf(t), ['research', 'hypothesize', 'panel', 'screen']);
  assert.equal((await getTest(t.id))!.stage, 'desk_done');
  await assert.rejects(runNow(t.id), /Nothing to run/);
  await promoteTest(t.id);
  // It joins the queue for a place; the allocator may already have admitted it.
  assert.ok(['awaiting_capacity', 'page'].includes((await getTest(t.id))!.stage));
  assert.equal((await getTest(t.id))!.desk_only, 0);
  await assert.rejects(promoteTest(t.id), /Only a finished desk check/);
});

test('a kind of test runs its own stages where it differs and the ordinary ones elsewhere', async () => {
  script({ prospects: async () => ({ next: 'concluded', summary: 'end' }) });
  const mine: string[] = [];
  const saved = { ...KIND_STAGES.discovery };
  KIND_STAGES.discovery.research = async () => (mine.push('segment'), { next: 'page', summary: 'who to ask' });
  try {
    const t = await createTest('Heads of operations at US freight brokers', { kind: 'discovery' });
    await worker.idle();
    assert.deepEqual(mine, ['segment']);
    assert.deepEqual(stagesOf(t), ['prospects'], 'research was replaced, page was skipped, prospects is the ordinary stage');
  } finally {
    Object.assign(KIND_STAGES.discovery, saved);
  }
  await assert.rejects(createTest('x', { kind: 'repo' }), /needs a repo/);
});

test('an idea candidate gathers evidence and starts exactly one test', async () => {
  script({ research: async () => ({ next: 'concluded', summary: 'end' }) });
  const source = await createTest('Dentists', { kind: 'idea' });
  const key = { source: 'discovery' as const, sourceTestId: source.id, dedupeKey: 'Insurance-Claims', title: 'Claims rework', idea: 'Catch dental insurance claim errors before submission' };
  await fileCandidate({ ...key, evidence: [{ kind: 'reply', text: 'We redo a third of claims' }], score: 40 });
  const c = await fileCandidate({ ...key, evidence: [{ kind: 'reply', text: 'We redo a third of claims' }, { kind: 'reply', text: 'Claims eat my Fridays' }], score: 30 });
  assert.equal(JSON.parse(c.evidence_json).length, 2, 'evidence is merged, not duplicated');
  assert.equal(c.score, 40, 'the score is never lowered');
  const [a, b] = await Promise.all([startFromCandidate(c.id), startFromCandidate(c.id)]);
  assert.equal(a.id, b.id);
  assert.equal(a.parent_test_id, source.id);
  assert.equal(a.candidate_id, c.id);
  await worker.idle();
});
