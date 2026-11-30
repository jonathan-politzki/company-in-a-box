// The engine: what happens when a stage job runs.
//
// A test is a state machine (see docs/ARCHITECTURE.md). Each transition is one
// job. The engine owns budget, pausing, failure handling and the hand-off to
// the next stage; stages own their work and say what comes next.
//
// The outcome of a stage, the completion of its job and the queueing of the
// next job are committed in one transaction, so a test is never left between
// stages, and a worker that lost its lease commits nothing.

import { config } from './config';
import { all, count, getActiveHypothesis, getTest, insert, newId, now, one, run, tx, update } from './db';
import { sendingStopped } from './control';
import { EffectInFlightError, UncertainEffectError } from './effects';
import { cancelQueued, complete, enqueue, enqueueStage, fail, LeaseLostError, onDead, type Job } from './jobs';
import { log } from './log';
import { testMetrics } from './metrics';
import { allocate, priorityOf, recordSignal } from './portfolio';
import { releaseSender } from './senders';
import type { JobHandler } from './worker';
import type { RunnableStage, Stage, StageContext, StageFn, Test, TestKind, Verdict } from './types';
import { research } from './stages/research';
import { hypothesize } from './stages/hypothesize';
import { gateHooks } from './gate';
import { runBrainJob } from './portfolio-brain';
import { launchApprovedStudy, markSpendRejected, pullStudyResults } from './studies';
import { panel } from './stages/panel';
import { screen } from './stages/screen';
import { segment } from './discovery/segment';
import { harvest } from './discovery/harvest';
import { studyRepo } from './repos/study';
import { runRepoIndexJob } from './repos/index-job';
import { page } from './stages/page';
import { prospects } from './stages/prospects';
import { outreach } from './stages/outreach';
import { send } from './stages/send';
import { signal } from './stages/signal';
import { learn } from './stages/learn';

/** The stage implementations. Tests replace entries to drive the engine without outside calls. */
export const STAGES: Record<RunnableStage, StageFn> = { research, hypothesize, panel, screen, page, prospects, outreach, send, signal, learn };

/**
 * Where a kind of test does a stage differently. Everything not listed runs
 * the ordinary stage, so every path shares the queue, the approval gate, the
 * guards, the send machinery and the portfolio.
 *
 *   discovery: research -> (segment: who to ask, and what) -> awaiting_capacity
 *              -> page (skipped) -> prospects -> outreach -> approval -> send
 *              -> signal -> learn (harvest: problems people named become idea candidates)
 *   repo:      research (studyRepo: the project, its users, who would pay) -> the ordinary path
 */
const skipPage: StageFn = async () => ({ next: 'prospects', summary: 'A discovery test has no page: it asks, it does not offer.' });
export const KIND_STAGES: Record<TestKind, Partial<Record<RunnableStage, StageFn>>> = {
  idea: {},
  discovery: { research: segment, page: skipPage, learn: harvest },
  repo: { research: studyRepo },
};
const stageFn = (test: Test, stage: RunnableStage): StageFn => KIND_STAGES[test.kind]?.[stage] ?? STAGES[stage];

const isRunnable = (s: Stage): s is RunnableStage => s in STAGES;

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 6)
    .join('-') || 'idea';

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
 * Start a test. For kind 'discovery', `idea` is who to ask ("heads of
 * operations at US freight brokers"). For kind 'repo', it is a line on the
 * project and repoId is required.
 */
export async function createTest(idea: string, opts: CreateOptions = {}): Promise<Test> {
  const text = idea.trim();
  if (!text) throw new Error('An idea is required');
  if (text.length > 4000) throw new Error('An idea is at most 4000 characters');
  const workspaceId = opts.workspaceId ?? 'ws_default';
  const kind = opts.kind ?? 'idea';
  if (kind === 'repo' && !opts.repoId) throw new Error('A repo test needs a repo');
  return tx(async () => {
    const base = slugify(text);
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
      idea: text,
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

/** Drop in many ideas at once. Blank lines and duplicates are skipped. */
export async function createTests(ideas: string[], opts: CreateOptions = {}): Promise<Test[]> {
  const seen = new Set<string>();
  const out: Test[] = [];
  for (const raw of ideas) {
    const idea = raw.trim();
    const key = idea.toLowerCase();
    if (!idea || seen.has(key)) continue;
    seen.add(key);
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
    const test = await getTest(testId);
    if (!test) throw new Error(`No test ${testId}`);
    if (test.status === 'concluded') throw new Error('This test is concluded');
    await update('tests', test.id, {
      status: 'active',
      pause_reason: null,
      budget_usd: test.budget_usd + Math.max(0, opts.addBudgetUsd ?? 0),
      updated_at: now(),
    });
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
    const test = await getTest(testId);
    if (!test) throw new Error(`No test ${testId}`);
    if (test.stage !== 'desk_done') throw new Error(`Only a finished desk check can be promoted; this test is ${test.stage.replace(/_/g, ' ')}`);
    await update('tests', test.id, { stage: 'awaiting_capacity', desk_only: 0, status: 'active', pause_reason: null, updated_at: now() });
    await allocateSoon();
    return (await getTest(test.id))!;
  });
}

/** A person ends a test. */
export async function concludeTest(testId: string, verdict: Verdict, reason: string): Promise<void> {
  await tx(async () => {
    await update('tests', testId, { status: 'concluded', stage: 'concluded', verdict, verdict_reason: reason, updated_at: now() });
    await cancelQueued(testId);
    // A concluded test holds no mailbox. In the same transaction, so it can never keep a domain.
    await releaseSender(testId, `the test was concluded by a person (${verdict.replace('_', ' ')})`);
  });
}

/** Run the test's next stage as soon as a worker is free, ignoring any wait. */
export async function runNow(testId: string): Promise<void> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  if (test.status !== 'active') throw new Error(`This test is ${test.status}`);
  if (!isRunnable(test.stage)) throw new Error(`Nothing to run: the test is ${test.stage.replace(/_/g, ' ')}`);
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
  if (!test || test.status !== 'active' || !isRunnable(test.stage)) {
    await complete(job, workerId);
    return;
  }

  if (test.spent_usd >= test.budget_usd) {
    await tx(async () => {
      await update('tests', test.id, {
        status: 'paused',
        pause_reason: `Budget of $${test.budget_usd.toFixed(2)} is spent. Resume with more budget to continue.`,
        updated_at: now(),
      });
      await complete(job, workerId);
    });
    return;
  }

  const stage = test.stage;

  // The stop switch: no send stage runs while a person has stopped sending.
  if (stage === 'send') {
    const stopped = await sendingStopped();
    if (stopped) {
      await tx(async () => {
        await update('tests', test.id, { status: 'paused', pause_reason: `All sending is stopped: ${stopped}. Resume this test once sending is allowed again.`, updated_at: now() });
        await complete(job, workerId);
      });
      return;
    }
  }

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
    if (err instanceof LeaseLostError) {
      await update('runs', runId, { status: 'abandoned', error: message, ended_at: now() });
      return;
    }
    await update('runs', runId, { status: 'failed', error: message, ended_at: now() });
    if (err instanceof UncertainEffectError) {
      // Never retry past an action whose outcome is unknown. A person looks first.
      await update('tests', test.id, { status: 'paused', pause_reason: message, updated_at: now() });
      await fail(job, workerId, message, { retry: false });
      await hooks.onUncertain(test, message).catch(() => {});
      return;
    }
    if (err instanceof EffectInFlightError) {
      await fail(job, workerId, message);
      return;
    }
    throw err; // the worker records the failure; the job retries with backoff or dies (see onDead below)
  }

  // After signal is collected, score it. Takeoff is recorded exactly once.
  let tookOff = false;
  if (stage === 'signal') tookOff = await recordSignal(test.id, await testMetrics(test.id));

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
    if (!pausing && isRunnable(next)) {
      await enqueue({ kind: 'stage', testId: test.id, runAt: result.waitUntil ?? now(), priority: priorityOf(fresh) });
    }
    if (next === 'awaiting_capacity') await allocateSoon();
  });

  if (result.pause && result.next !== 'concluded') await hooks.onPaused(test, result.pause).catch(() => {});
  if (tookOff) await hooks.onTakeoff((await getTest(test.id))!).catch((e) => log.error('takeoff hook failed', { error: e.message }));
};

/** Admit waiting tests into the market, then come back in a minute. */
export const runAllocateJob: JobHandler = async (job, workerId) => {
  const promoted = await allocate();
  if (promoted.length) log.info('promoted into the market', { tests: promoted });
  await tx(async () => {
    await complete(job, workerId);
    await enqueue({ kind: 'system.allocate', runAt: new Date(Date.now() + 60_000).toISOString() });
  });
};

/** Recruit real people for a study a person approved the spend for. Runs once per approval. */
const runStudyLaunchJob: JobHandler = async (job, workerId) => {
  const { approvalId } = JSON.parse(job.payload_json) as { approvalId: string };
  const outcome = await launchApprovedStudy(approvalId);
  log.info('study launch', { approvalId, outcome });
  await tx(async () => {
    await complete(job, workerId);
    await enqueue({ kind: 'system.studies_pull', runAt: new Date(Date.now() + 15 * 60_000).toISOString() });
  });
};

/** Pull results for studies that are recruiting; come back while any is still open. */
const runStudiesPullJob: JobHandler = async (job, workerId) => {
  const open = await all<{ id: string }>("SELECT id FROM studies WHERE status IN ('launched', 'recruiting') ORDER BY updated_at");
  for (const s of open) {
    try {
      await pullStudyResults(s.id);
    } catch (e) {
      log.warn('study pull failed', { study: s.id, error: (e as Error).message });
    }
  }
  const still = await count("SELECT COUNT(*)::int AS n FROM studies WHERE status IN ('launched', 'recruiting')");
  await tx(async () => {
    await complete(job, workerId);
    if (still > 0) await enqueue({ kind: 'system.studies_pull', runAt: new Date(Date.now() + 30 * 60_000).toISOString() });
  });
};

export const HANDLERS: Record<string, JobHandler> = {
  stage: runStageJob,
  'system.allocate': runAllocateJob,
  'system.repo_index': runRepoIndexJob,
  'system.study_launch': runStudyLaunchJob,
  'system.studies_pull': runStudiesPullJob,
  'system.brain': runBrainJob,
};

// A spend approval: a rejection marks the study in the same transaction; an approval queues the launch.
gateHooks.inDecision = async (approval, decision) => {
  if (approval.kind === 'spend' && decision === 'rejected') await markSpendRejected(approval.id);
};
gateHooks.afterDecision = async (approval, decision) => {
  if (approval.kind === 'spend' && decision === 'approved') {
    // Tied to the test, so launches for different tests never collide on the one-open-system-job rule.
    // One attempt: launching spends money, and its effect key makes a repeat harmless anyway.
    await enqueue({ kind: 'system.study_launch', testId: approval.test_id, payload: { approvalId: approval.id }, maxAttempts: 1 }).catch(() => {});
  }
};

/** Queue the recurring system jobs. Call when a worker starts. */
export async function ensureSystemJobs(): Promise<void> {
  await enqueue({ kind: 'system.allocate' });
  // The open-source index refreshes itself only when the owner switched it on.
  if (process.env.PIVOT_REPO_INDEX === 'on') await enqueue({ kind: 'system.repo_index' });
  // The portfolio brain reads across every test; it skips itself when nothing changed.
  if (process.env.PIVOT_BRAIN !== 'off') await enqueue({ kind: 'system.brain' });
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
