// The engine: what happens when a stage job runs. A test is a state machine (docs/ARCHITECTURE.md);
// each transition is one job. The engine owns budget, pausing, failures and the hand-off; stages own
// their work and say what comes next. A stage's outcome, its job's completion and the next job commit
// in one transaction, so a test is never left between stages and a worker that lost its lease commits nothing.

import { config } from './config';
import { all, count, getActiveHypothesis, getTest, insert, newId, now, one, run, tx, update } from './db';
import { sendingStopped } from './control';
import { EffectInFlightError, UncertainEffectError } from './effects';
import { cancelQueued, complete, enqueue, enqueueStage, fail, LeaseLostError, onDead, type Job } from './jobs';
import { log } from './log';
import { testMetrics } from '../market/metrics';
import { allocate, priorityOf, recordSignal } from '../portfolio/portfolio';
import { releaseSender } from '../sending/senders';
import type { JobHandler } from './worker';
import type { RunnableStage, Stage, StageContext, StageFn, Test, TestKind, Verdict } from './types';
import { research } from '../stages/research';
import { hypothesize } from '../stages/hypothesize';
import { alertsEnabled, companyAlerts } from '../company/runs/company-alerts';
import { runDueCompanyHeartbeats } from '../company/dispatcher';
import { runQueuedComputerUseTasks } from '../house/computer-seat';
import { explorationJob } from '../company/runs/explorations';
import { expired } from '../company/runs/company-runtime';
import { decide, pendingApprovals, gateHooks } from './gate';
import { MAX_DROP_CHARS, MAX_IDEA_CHARS, needsIntake, withoutLinks } from '../market/intake';
import { deskMemoStep, getMemo } from '../market/memo';
import { runBrainJob } from '../portfolio/portfolio-brain';
import { designStudy, requestStudySpend, launchApprovedStudy, markSpendRejected, pullStudyResults } from '../market/studies';
import { panel } from '../stages/panel';
import { makeScreen } from '../stages/screen';
import { segment } from '../discovery/segment';
import { harvest } from '../discovery/harvest';
import { studyRepo } from '../repos/study';
import { runRepoIndexJob } from '../repos/index-job';
import { page } from '../stages/page';
import { prospects } from '../stages/prospects';
import { outreach } from '../stages/outreach';
import { send } from '../stages/send';
import { signal } from '../stages/signal';
import { learn } from '../stages/learn';

/** The stage implementations. Tests replace entries to drive the engine without outside calls. */
const screen = makeScreen({ memo: deskMemoStep });
export const STAGES: Record<RunnableStage, StageFn> = { research, hypothesize, panel, screen, page, prospects, outreach, send, signal, learn };

/**
 * Where a kind of test does a stage differently; everything else runs the ordinary stage, so every
 * path shares the queue, the gate, the guards, the send machinery and the portfolio.
 *   discovery: research = segment (who to ask, and what); page is skipped; learn = harvest (named problems become candidates)
 *   repo:      research = studyRepo (the project, its users, who would pay)
 */
const skipPage: StageFn = async () => ({ next: 'prospects', summary: 'A discovery test has no page: it asks, it does not offer.' });
export const KIND_STAGES: Record<TestKind, Partial<Record<RunnableStage, StageFn>>> = {
  population: {},
  idea: {},
  discovery: { research: segment, page: skipPage, learn: harvest },
  repo: { research: studyRepo },
};
const stageFn = (test: Test, stage: RunnableStage): StageFn => KIND_STAGES[test.kind]?.[stage] ?? STAGES[stage];

const isRunnable = (s: Stage): s is RunnableStage => s in STAGES;
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 6).join('-') || 'idea';
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const words = (stage: Stage) => stage.replace(/_/g, ' ');

async function mustGet(testId: string): Promise<Test> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  return test;
}

export interface CreateOptions {
  budgetUsd?: number;
  workspaceId?: string;
  kind?: TestKind;
  /** Stop after the desk check (research, hypothesis, synthetic panel, score). */
  deskOnly?: boolean;
  parentTestId?: string;
  candidateId?: string;
  repoId?: string;
}

/**
 * Start a test. For 'discovery', `idea` is who to ask; for 'repo', a line on the project (repoId required).
 * An idea may be dropped in as more than a sentence (a long note, links): it is kept as given in
 * `dropped`, and the first stage reads it and restates the idea before researching (src/market/intake.ts).
 */
export async function createTest(idea: string, opts: CreateOptions = {}): Promise<Test> {
  const text = idea.trim();
  if (!text) throw new Error('An idea is required');
  const workspaceId = opts.workspaceId ?? 'ws_default';
  const kind = opts.kind ?? 'idea';
  const dropped = kind === 'idea' && needsIntake(text) ? text : null;
  const limit = kind === 'idea' ? MAX_DROP_CHARS : MAX_IDEA_CHARS;
  if (text.length > limit) throw new Error(`An idea is at most ${limit} characters`);
  if (kind === 'repo' && !opts.repoId) throw new Error('A repo test needs a repo');
  return tx(async () => {
    const base = slugify(dropped ? withoutLinks(text) : text);
    let slug = base;
    for (let i = 2; await one('SELECT 1 AS x FROM tests WHERE workspace_id = ? AND slug = ?', workspaceId, slug); i++) slug = `${base}-${i}`;
    const t = now();
    const id = newId('t');
    await insert('tests', {
      id,
      workspace_id: workspaceId,
      kind,
      desk_only: opts.deskOnly ? 1 : 0,
      parent_test_id: opts.parentTestId ?? null,
      candidate_id: opts.candidateId ?? null,
      repo_id: opts.repoId ?? null,
      slug,
      idea: text.slice(0, MAX_IDEA_CHARS),
      dropped,
      status: 'active',
      stage: 'research',
      budget_usd: opts.budgetUsd ?? config.testBudgetUsd,
      created_at: t,
      updated_at: t,
    });
    await enqueueStage(id, { priority: 50 });
    return (await getTest(id))!;
  });
}

/** Drop in many ideas at once. Blank lines and duplicates (ignoring case) are skipped. */
export async function createTests(ideas: string[], opts: CreateOptions = {}): Promise<Test[]> {
  const seen = new Set<string>();
  const out: Test[] = [];
  for (const idea of ideas.map((i) => i.trim())) {
    if (!idea || seen.has(idea.toLowerCase())) continue;
    seen.add(idea.toLowerCase());
    out.push(await createTest(idea, opts));
  }
  return out;
}

export async function pauseTest(testId: string, reason: string): Promise<void> {
  await tx(async () => {
    await update('tests', testId, { status: 'paused', pause_reason: reason, updated_at: now() });
    await cancelQueued(testId);
  });
}

/** A person resumes a paused test, optionally with more budget. */
export async function resumeTest(testId: string, opts: { addBudgetUsd?: number } = {}): Promise<Test> {
  return tx(async () => {
    const test = await mustGet(testId);
    if (test.status === 'concluded') throw new Error('This test is concluded');
    const budget_usd = test.budget_usd + Math.max(0, opts.addBudgetUsd ?? 0);
    await update('tests', test.id, { status: 'active', pause_reason: null, budget_usd, updated_at: now() });
    if (isRunnable(test.stage)) await enqueueStage(test.id, { priority: priorityOf(test) });
    return (await getTest(test.id))!;
  });
}

/** A test is waiting for a place: run the allocator now, not at its next scheduled time. */
async function allocateSoon(): Promise<void> {
  if (await enqueue({ kind: 'system.allocate' })) return;
  await run("UPDATE jobs SET run_at = ? WHERE kind = 'system.allocate' AND status = 'queued' AND run_at > ?", now(), now());
}

/** A person sends a finished desk check on to the market: it joins the queue for a place. */
export async function promoteTest(testId: string): Promise<Test> {
  return tx(async () => {
    const test = await mustGet(testId);
    if (test.stage !== 'desk_done') throw new Error(`Only a finished desk check can be promoted; this test is ${words(test.stage)}`);
    await update('tests', test.id, { stage: 'awaiting_capacity', desk_only: 0, status: 'active', pause_reason: null, updated_at: now() });
    await allocateSoon();
    return (await getTest(test.id))!;
  });
}

/**
 * A person takes the memo's advice to reshape. The hypothesis in force is retired and the hypothesis stage
 * writes the one the memo describes (it is shown that memo), which is then put to the panel, scored and
 * given a memo of its own. Before the market only: once people have been written to, the learn stage decides.
 */
export async function reshapeTest(testId: string): Promise<Test> {
  return tx(async () => {
    const test = await mustGet(testId);
    if (test.status !== 'active' || (test.stage !== 'desk_done' && test.stage !== 'awaiting_capacity')) {
      throw new Error(`A test can be reshaped once it is scored and before it reaches the market; this test is ${test.status === 'active' ? words(test.stage) : test.status}`);
    }
    const hypothesis = await getActiveHypothesis(test.id);
    const memo = hypothesis ? await getMemo(test.id, hypothesis.id) : null;
    if (!hypothesis || !memo) throw new Error('There is no memo for the hypothesis in force, so there is nothing to reshape it to');
    if (memo.recommendation !== 'reshape') throw new Error(`The memo's recommendation is "${memo.recommendation}", not reshape`);
    await update('hypotheses', hypothesis.id, { status: 'pivoted' });
    await update('tests', test.id, { stage: 'hypothesize', pause_reason: null, updated_at: now() });
    await enqueueStage(test.id, { priority: priorityOf(test) });
    return (await getTest(test.id))!;
  });
}

/** A person ends a test. */
export async function concludeTest(testId: string, verdict: Verdict, reason: string): Promise<void> {
  await tx(async () => {
    await update('tests', testId, { status: 'concluded', stage: 'concluded', verdict, verdict_reason: reason, updated_at: now() });
    await cancelQueued(testId);
    // In the same transaction, so a concluded test can never keep a mailbox.
    await releaseSender(testId, `the test was concluded by a person (${verdict.replace('_', ' ')})`);
  });
}

/** Run the test's next stage as soon as a worker is free, ignoring any wait. */
export async function runNow(testId: string): Promise<void> {
  const test = await mustGet(testId);
  if (test.status !== 'active') throw new Error(`This test is ${test.status}`);
  if (!isRunnable(test.stage)) throw new Error(`Nothing to run: the test is ${words(test.stage)}`);
  await enqueueStage(test.id, { priority: priorityOf(test) + 1000 });
}

/** Things the owner should hear about. Replace to send alerts. None may throw into the engine. */
export const hooks = {
  /** A test stopped and needs a person (not called when a person paused it). */
  onPaused: async (_test: Test, _reason: string): Promise<void> => {},
  /** An outside action's outcome is unknown; the test is stopped until a person resolves it. */
  onUncertain: async (_test: Test, _detail: string): Promise<void> => {},
  /** Real signal crossed the takeoff bar. Called once per test. */
  onTakeoff: async (test: Test): Promise<void> => {
    log.info('TAKEOFF', { test: test.id, slug: test.slug, idea: test.idea });
  },
};

/** The handler for "stage" jobs. */
export const runStageJob: JobHandler = async (job, workerId) => {
  const test = job.test_id ? await getTest(job.test_id) : undefined;
  // Nothing to do: the test was paused, concluded, or is waiting on a person or the allocator.
  if (!test || test.status !== 'active' || !isRunnable(test.stage)) return complete(job, workerId);

  const pauseInstead = (reason: string) =>
    tx(async () => {
      await update('tests', test.id, { status: 'paused', pause_reason: reason, updated_at: now() });
      await complete(job, workerId);
    });
  if (await expired(test.id)) return pauseInstead('Company run ended. Review calls or fork a new run.');
  if (test.spent_usd >= test.budget_usd) return pauseInstead(`Budget of $${test.budget_usd.toFixed(2)} is spent. Resume with more budget to continue.`);
  const stage = test.stage;
  // The stop switch: no send stage runs while a person has stopped sending.
  const stopped = stage === 'send' ? await sendingStopped() : null;
  if (stopped) return pauseInstead(`All sending is stopped: ${stopped}. Resume this test once sending is allowed again.`);

  const runId = newId('r');
  await insert('runs', { id: runId, test_id: test.id, job_id: job.id, stage, attempt: job.attempts, status: 'running', started_at: now() });

  const ctx: StageContext = {
    test,
    hypothesis: await getActiveHypothesis(test.id),
    runId,
    log(line) {
      // Fire and forget, in order: a log line must never fail a stage.
      void run('UPDATE runs SET log = log || ? WHERE id = ?', `[${now().slice(11, 19)}] ${line}\n`, runId).catch(() => {});
    },
    async addCost(usd, label) {
      if (!(usd > 0)) return;
      await run('UPDATE runs SET cost_usd = cost_usd + ? WHERE id = ?', usd, runId);
      await run('UPDATE tests SET spent_usd = spent_usd + ? WHERE id = ?', usd, test.id);
      this.log(`cost $${usd.toFixed(4)} (${label})`);
    },
    async remainingBudgetUsd() {
      const t = (await getTest(test.id))!;
      return Math.max(0, t.budget_usd - t.spent_usd);
    },
  };

  let result;
  try {
    result = await log.with({ run: runId, stage }, () => stageFn(test, stage)(ctx));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const endRun = (status: 'abandoned' | 'failed') => update('runs', runId, { status, error: message, ended_at: now() });
    if (err instanceof LeaseLostError) return endRun('abandoned');
    await endRun('failed');
    if (err instanceof UncertainEffectError) {
      // Never retry past an action whose outcome is unknown. A person looks first.
      await update('tests', test.id, { status: 'paused', pause_reason: message, updated_at: now() });
      await fail(job, workerId, message, { retry: false });
      await hooks.onUncertain(test, message).catch(() => {});
      return;
    }
    if (err instanceof EffectInFlightError) return void (await fail(job, workerId, message));
    throw err; // the worker records the failure; the job retries with backoff or dies (see onDead below)
  }

  // After signal is collected, score it. Takeoff is recorded exactly once.
  const tookOff = stage === 'signal' && (await recordSignal(test.id, await testMetrics(test.id)));

  await tx(async () => {
    const fresh = (await getTest(test.id))!;
    let next = result.next;
    let cycle = fresh.cycle;
    const patch: Record<string, unknown> = {};
    if (stage === 'learn') {
      cycle += 1;
      if (next !== 'concluded' && cycle >= config.maxCycles) {
        next = 'concluded';
        if (!fresh.verdict) {
          patch.verdict = 'inconclusive';
          patch.verdict_reason = `Reached the limit of ${config.maxCycles} cycles without a clear result.`;
        }
      }
    }
    // A desk-only check stops here, before it could use anything scarce.
    if (next === 'awaiting_capacity' && fresh.desk_only) next = 'desk_done';
    const pausing = !!result.pause && next !== 'concluded';
    await update('runs', runId, { status: 'ok', summary: result.summary, ended_at: now() });
    await update('tests', test.id, {
      ...patch,
      stage: next,
      cycle,
      status: next === 'concluded' ? 'concluded' : pausing ? 'paused' : 'active',
      pause_reason: pausing ? result.pause : null,
      updated_at: now(),
    });
    if (next === 'concluded') await releaseSender(test.id, `the test concluded (${(patch.verdict as string | undefined) ?? fresh.verdict ?? 'no verdict'})`);
    await complete(job, workerId);
    if (!pausing && isRunnable(next)) await enqueue({ kind: 'stage', testId: test.id, runAt: result.waitUntil ?? now(), priority: priorityOf(fresh) });
    if (next === 'awaiting_capacity') await allocateSoon();
  });

  if (result.pause && result.next !== 'concluded') await hooks.onPaused(test, result.pause).catch(() => {});
  if (tookOff) await hooks.onTakeoff((await getTest(test.id))!).catch((e) => log.error('takeoff hook failed', { error: e.message }));
};

/** Complete a system job and, in the same transaction, queue its next run. */
const completeThen = (job: Job, workerId: string, next?: Parameters<typeof enqueue>[0]) =>
  tx(async () => {
    await complete(job, workerId);
    if (next) await enqueue(next);
  });

/** Admit waiting tests into the market, then come back in a minute. */
export const runAllocateJob: JobHandler = async (job, workerId) => {
  const promoted = await allocate();
  if (promoted.length) log.info('promoted into the market', { tests: promoted });
  await completeThen(job, workerId, { kind: 'system.allocate', runAt: later(60_000) });
};

/** Recruit real people for a study a person approved the spend for. Runs once per approval. */
const runStudyLaunchJob: JobHandler = async (job, workerId) => {
  const { approvalId } = JSON.parse(job.payload_json) as { approvalId: string };
  const outcome = await launchApprovedStudy(approvalId);
  log.info('study launch', { approvalId, outcome });
  await completeThen(job, workerId, { kind: 'system.studies_pull', runAt: later(15 * 60_000) });
};

/** Pull results for studies that are recruiting; come back while any is still open. */
const runStudiesPullJob: JobHandler = async (job, workerId) => {
  const OPEN = "status IN ('launched', 'recruiting')";
  for (const s of await all<{ id: string }>(`SELECT id FROM studies WHERE ${OPEN} ORDER BY updated_at`)) {
    await pullStudyResults(s.id).catch((e) => log.warn('study pull failed', { study: s.id, error: (e as Error).message }));
  }
  const still = await count(`SELECT COUNT(*)::int AS n FROM studies WHERE ${OPEN}`);
  await completeThen(job, workerId, still > 0 ? { kind: 'system.studies_pull', runAt: later(30 * 60_000) } : undefined);
};

// Close even when waiting for approval, budget, a desk review or a mailbox.
export const closeCompany: JobHandler = async (job, workerId) => {
  const id = job.test_id!;
  await tx(async () => {
    const test = await one<Test>('SELECT * FROM tests WHERE id=? FOR UPDATE', id);
    await complete(job, workerId);
    if (!test || test.status === 'concluded' || !await expired(id)) return;
    // A stage already running owns its transition. Let it commit first.
    if (await one("SELECT 1 FROM jobs WHERE test_id=? AND kind='stage' AND status='running'", id)) {
      await enqueue({ kind: 'company.close', testId: id, runAt: later(30000), priority: 1000 });
      return;
    }
    for (const a of await pendingApprovals(id)) await decide(a.id, 'rejected', 'Company run ended.');
    const calls = await count("SELECT COUNT(*)::int AS n FROM company_calls WHERE test_id=? AND state='booked'", id);
    await concludeTest(id, 'inconclusive', `Run ended with ${calls} confirmed booking(s). Review the conversations before deciding.`);
  });
};

// Explicitly requested by the operator. Send the draft to Jean, then file
// a separate, priced decision. No interview recruitment in this job.
export const draftCompanyStudy: JobHandler = async (job, workerId) => {
  const test = await mustGet(job.test_id!);
  const hypothesis = await getActiveHypothesis(test.id);
  if (test.status !== 'active' || test.spent_usd >= test.budget_usd || await expired(test.id)
      || !hypothesis || hypothesis.id !== JSON.parse(job.payload_json).hypothesisId) return complete(job, workerId);
  const study = await designStudy(test.id, {
    log() {},
    async addCost(usd) {
      if (usd > 0) await run('UPDATE tests SET spent_usd=spent_usd+? WHERE id=?', usd, test.id);
    },
  });
  if (['draft','failed'].includes(study.status) && !await expired(test.id)) await requestStudySpend(study.id);
  await complete(job, workerId);
};

export const HANDLERS: Record<string, JobHandler> = {
  explore: explorationJob,
  stage: runStageJob,
  'company.close': closeCompany,
  'company.study': draftCompanyStudy,
  'system.company_alerts': async (job,workerId)=>{
    if(!alertsEnabled())return complete(job,workerId);
    await companyAlerts();
    await completeThen(job,workerId,{kind:'system.company_alerts',runAt:later(60000)});
  },
  'system.company_heartbeats': async (job, workerId) => {
    if (process.env.PIVOT_COMPANY_HEARTBEATS === 'off') return complete(job, workerId);
    await runDueCompanyHeartbeats({ limit: 5 });
    if (process.env.COMPANYOS_COMPUTER_USE === '1') {
      await runQueuedComputerUseTasks({ limit: 3 });
    }
    await completeThen(job, workerId, { kind: 'system.company_heartbeats', runAt: later(60_000) });
  },
  'system.allocate': runAllocateJob,
  'system.repo_index': runRepoIndexJob,
  'system.study_launch': runStudyLaunchJob,
  'system.studies_pull': runStudiesPullJob,
  'system.brain': runBrainJob,
};

// The spend decision and the job it authorizes must commit together.
gateHooks.inDecision = async (approval, decision) => {
  if (approval.kind === 'spend' && decision === 'rejected') await markSpendRejected(approval.id);
  if (approval.kind !== 'spend' || decision !== 'approved') return;
  // Tied to the test, so launches for different tests never collide on the one-open-system-job rule.
  // One attempt: launching spends money, and its effect key makes a repeat harmless anyway.
  await enqueue({ kind: 'system.study_launch', testId: approval.test_id, payload: { approvalId: approval.id }, maxAttempts: 1 });
};

/** Queue the recurring system jobs. Call when a worker starts. */
export async function ensureSystemJobs(): Promise<void> {
  if(alertsEnabled())await enqueue({kind:'system.company_alerts'});
  await enqueue({ kind: 'system.allocate' });
  // The open-source index refreshes itself only when the owner switched it on.
  if (process.env.PIVOT_REPO_INDEX === 'on') await enqueue({ kind: 'system.repo_index' });
  // The portfolio brain reads across every test; it skips itself when nothing changed.
  if (process.env.PIVOT_BRAIN !== 'off') await enqueue({ kind: 'system.brain' });
  // Autonomous specialist heartbeats and approved swipe-item dispatch.
  if (process.env.PIVOT_ENV !== 'test' && process.env.PIVOT_COMPANY_HEARTBEATS !== 'off') {
    await enqueue({ kind: 'system.company_heartbeats' });
  }
}

// A stage job that used all its attempts: stop the test and say why.
onDead(async (job: Job) => {
  if (job.kind !== 'stage' || !job.test_id) return;
  const test = await getTest(job.test_id);
  if (!test || test.status !== 'active') return;
  const reason = `The ${test.stage} stage failed ${job.attempts} times. Last error: ${job.last_error ?? 'unknown'}`;
  await update('tests', test.id, { status: 'paused', pause_reason: reason, updated_at: now() });
  await hooks.onPaused(test, reason).catch(() => {});
});
