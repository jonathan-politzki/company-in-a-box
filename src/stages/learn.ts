// Learn: read the evidence of one cycle and decide what happens to the hypothesis: keep,
// sharpen, pivot or conclude. The model proposes; enforced in code:
//   - with no email actually sent there is no market signal: no model call, no verdict, a pause;
//   - a verdict always carries the counted numbers it rests on;
//   - "pull" needs a positive reply or sign-up, "no_pull" a readable sample, else it is a keep;
//   - a global learning needs evidence with a number in it, else it stays with this test;
//   - playbooks are never edited here; at most one change is filed for approval;
//   - two keeps in a row with no new email sent between them pause the test for a person.
//
// Safe to repeat: everything a cycle decides is written in one transaction after the model
// work, with a marker learning whose id names the test and the cycle. A later attempt at the
// same cycle finds the marker and returns what was decided, writing nothing twice.

import { z } from 'zod';
import { config } from '../core/config';
import { all, count, getActiveHypothesis, insertIfAbsent, now, tx, update } from '../core/db';
import { requestApproval } from '../core/gate';
import { generateJson } from '../model/llm';
import { insightsForTest } from '../research/insights';
import { currentPlaybook, listPlaybooks } from '../model/playbooks';
import { addLearning, getLearning } from '../model/memory';
import { testMetrics, type TestMetrics } from '../market/metrics';
import type { EventRow, HypothesisRow, Icp, Learning, Message, PlaybookChangePayload, ReplyClass, Stage, StageContext, StageFn, StageResult } from '../core/types';
import { hypothesisDraftSchema, hypothesisForModel, insertHypothesis, triedForModel, type HypothesisDraft } from './hypothesize';

const MAX_REPLIES = 40;
const MAX_REPLY_CHARS = 1500;
const MAX_SIGNUPS = 40;
const MAX_LEARNINGS = 8;

const TOPICS = ['icp', 'sourcing', 'messaging', 'page', 'process', 'market'] as const;

export const decisionSchema = z.object({
  decision: z.enum(['keep', 'sharpen', 'pivot', 'conclude']),
  reasoning: z.string().min(1).describe('Why, in two to four sentences, quoting the counts it rests on.'),
  verdict: z.enum(['pull', 'no_pull']).nullable().describe('Only when decision is "conclude"; otherwise null.'),
  verdict_reason: z.string().nullable().describe('Only when decision is "conclude": the reason, quoting the numbers.'),
  new_hypothesis: hypothesisDraftSchema.nullable().describe('Only when decision is "sharpen" or "pivot"; otherwise null.'),
  learnings: z.array(
    z.object({
      scope: z.enum(['test', 'global']),
      topic: z.enum(TOPICS),
      text: z.string().min(1),
      evidence: z.string().nullable().describe('The numbers or quotes behind it. Required for scope "global".'),
    }),
  ),
  playbook_proposal: z
    .object({ playbook: z.string(), reason: z.string().describe('What to change and the numbers that support it.') })
    .nullable()
    .describe('Usually null.'),
});
export type Decision = z.infer<typeof decisionSchema>;

export const rewriteSchema = z.object({
  new_content: z.string().min(200).describe('The complete new text of the playbook file.'),
  change_summary: z.string().min(1).describe('One or two sentences on what changed.'),
});

export interface LearnDeps {
  generateJson: typeof generateJson;
  insightsForTest: typeof insightsForTest;
  testMetrics: typeof testMetrics;
  requestApproval: typeof requestApproval;
  readPlaybook(name: string): string | Promise<string>;
  /** Names of the playbooks that exist, without .md. */
  listPlaybooks(): string[];
  /** Fewest emails sent before a test may be concluded as no_pull. */
  minSentToKill: number;
  /** Fewest emails sent before a change to a playbook may be proposed. */
  minSentForPlaybookChange: number;
}

const defaults: LearnDeps = { generateJson, insightsForTest, testMetrics, requestApproval, readPlaybook: currentPlaybook, listPlaybooks, minSentToKill: 20, minSentForPlaybookChange: 20 };

/** The counted numbers of a test, as one line. Every verdict and every stored evidence string ends with it. */
export function numbersLine(m: TestMetrics): string {
  const paid = m.paidSessions ?? m.company?.paidSessions ?? 0;
  return (
    `${m.sent} sent, ${m.replies} replies (${m.positive} positive, ${m.neutral} neutral, ${m.negative} negative), ` +
    `${m.unsubscribes} unsubscribes, ${m.bounces} bounces, ${m.linkClicks} link clicks, ${m.pageViews} page views, ${m.signups} sign-ups` +
    (m.company
      ? `, ${m.calls}/${m.company.targetCalls} booked calls (${m.company.bookedProspects} matched leads), ${paid} paid sessions`
      : paid > 0
        ? `, ${paid} paid sessions`
        : '')
  );
}

/** Wrap text a stranger wrote, so it cannot be mistaken for anything else or close its own wrapper. */
const untrusted = (tag: string, text: string): string => `<${tag}>\n${text.replace(new RegExp(`</?${tag}`, 'gi'), `<${tag}-`)}\n</${tag}>`;

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)} [cut]` : s);

/** Sign-up data without the address: the model reads what people said, not who they are. */
function signupData(json: string | null): unknown {
  try {
    const data = JSON.parse(json ?? 'null');
    const kept = data && typeof data === 'object' ? Object.entries(data as Record<string, unknown>).filter(([k]) => !/mail|phone|name|ip/i.test(k)) : [];
    return kept.length ? untrusted('signup_answer', clip(JSON.stringify(Object.fromEntries(kept)), 600)) : null;
  } catch {
    return null;
  }
}

type Action = 'keep' | 'sharpen' | 'pivot' | 'conclude';

/** Apply the rules a decision must pass. Returns the action to take and why it was changed, if it was. */
export function enforce(d: Decision, m: TestMetrics, minSentToKill: number): { action: Action; override: string | null } {
  const keep = (why: string) => ({ action: 'keep' as const, override: `${why}; continuing instead.` });
  const paidSessions = m.paidSessions ?? m.company?.paidSessions ?? 0;
  if (d.decision === 'conclude') {
    if (!d.verdict) return keep('The model concluded without a verdict');
    if (m.company && d.verdict === 'pull' && m.calls < m.company.targetCalls && paidSessions === 0) return keep('The company has not reached its booked-call target');
    if (d.verdict === 'no_pull' && (paidSessions > 0 || (m.company && m.calls >= m.company.targetCalls))) {
      return keep('Review confirmed demand before ruling out this offer');
    }
    if (!m.company && d.verdict === 'pull' && m.positive === 0 && m.signups === 0 && paidSessions === 0) {
      return keep('A "pull" verdict needs at least one positive reply or sign-up (or verified payment), and there are none');
    }
    if (d.verdict === 'no_pull' && m.sent < minSentToKill) return keep(`A "no pull" verdict needs at least ${minSentToKill} emails sent, and only ${m.sent} were`);
  } else if ((d.decision === 'sharpen' || d.decision === 'pivot') && !d.new_hypothesis) {
    return keep(`The model chose to ${d.decision} without writing a new hypothesis`);
  }
  return { action: d.decision, override: null };
}

/** The learning that marks one cycle of one test as decided. Its id is the idempotency key of the learn step. */
export const cycleMarkerId = (testId: string, cycle: number): string => `l_${testId}_c${cycle}`;

const NEXT: Record<Action, Stage> = { keep: 'prospects', sharpen: 'page', pivot: 'research', conclude: 'concluded' };

/** The action a marker records, read back from the text this stage wrote. */
export function actionOfMarker(marker: Pick<Learning, 'text'>): Action | null {
  return (/: decided to (keep|sharpen|pivot|conclude)\b/.exec(marker.text)?.[1] as Action | undefined) ?? null;
}

/** Emails sent, as recorded in the numbers line a marker carries as its evidence. */
const sentOfMarker = (marker: Pick<Learning, 'evidence'>): number | null => {
  const n = /^(\d+) sent\b/.exec(marker.evidence ?? '')?.[1];
  return n === undefined ? null : Number(n);
};

/** What the learn playbook is given for a decision. Also used by the evals, so they judge what production sends. */
export function learnInput(opts: {
  idea: string;
  cycle: number;
  maxCycles: number;
  hypothesis: Parameters<typeof hypothesisForModel>[0];
  earlier: Parameters<typeof triedForModel>[0];
  metrics: TestMetrics;
  replies: { classification: ReplyClass | string | null; variant: string | null; body: string }[];
  signups: { at: string; variant: string | null; data_json: string | null }[];
  playbooks: string[];
  minSentToKill: number;
  minSentForPlaybookChange: number;
}) {
  return {
    task: 'decide',
    idea: opts.idea,
    cycle: opts.cycle,
    max_cycles: opts.maxCycles,
    hypothesis: hypothesisForModel(opts.hypothesis),
    earlier_hypotheses: triedForModel(opts.earlier),
    metrics: opts.metrics,
    numbers: numbersLine(opts.metrics),
    replies: opts.replies.slice(0, MAX_REPLIES).map((r) => ({ classification: r.classification, variant: r.variant, text: untrusted('prospect_reply', clip(r.body, MAX_REPLY_CHARS)) })),
    replies_not_shown: Math.max(0, opts.replies.length - MAX_REPLIES),
    signups: opts.signups.slice(0, MAX_SIGNUPS).map((s) => ({ at: s.at, variant: s.variant, answers: signupData(s.data_json) })),
    rules: { min_sent_for_no_pull: opts.minSentToKill, min_sent_for_playbook_proposal: opts.minSentForPlaybookChange, pull_needs: opts.metrics.company ? `${opts.metrics.company.targetCalls} booked calls and evidence of purchase intent. Review paid sessions before concluding.` : 'at least one positive reply or sign-up' },
    playbooks_that_exist: opts.playbooks,
  };
}

/** A proposed change to a playbook: checked here, written in full by a second call, decided by a person. Null when it is not filed. */
async function playbookProposal(
  ctx: StageContext,
  deps: LearnDeps,
  asked: NonNullable<Decision['playbook_proposal']>,
  at: { m: TestMetrics; numbers: string; ws: string; playbooks: string[] },
): Promise<{ payload: PlaybookChangePayload; summary: string } | null> {
  const name = asked.playbook.trim().replace(/\.md$/, '');
  const pending = async () => (await count("SELECT COUNT(*)::int AS n FROM approvals WHERE workspace_id = ? AND kind = 'playbook_change' AND status = 'pending'", at.ws)) > 0;
  const refuse =
    !at.playbooks.includes(name) || !/^[a-z0-9-]+$/.test(name)
      ? `there is no playbook "${name}"`
      : at.m.sent < deps.minSentForPlaybookChange
        ? `only ${at.m.sent} emails were sent (${deps.minSentForPlaybookChange} needed)`
        : !/\d/.test(asked.reason)
          ? 'its reason quotes no numbers'
          : (await pending())
            ? 'a playbook change is already waiting for a decision'
            : null;
  const notFiled = (why: string) => (ctx.log(`playbook proposal not filed: ${why}`), null);
  if (refuse) return notFiled(refuse);
  try {
    const current = await deps.readPlaybook(name);
    const rewrite = await deps.generateJson({
      ctx,
      playbook: 'learn',
      input: { task: 'rewrite_playbook', playbook: name, reason: asked.reason, numbers: at.numbers, current_content: untrusted('playbook', current) },
      schema: rewriteSchema,
    });
    const next = rewrite.new_content.trim();
    if (next === current.trim()) return notFiled('the new text is the same as the current text');
    if (next.length > current.length * 3 + 2000) return notFiled('the new text is far longer than the playbook it replaces');
    const reason = `${asked.reason.trim()} [Test ${ctx.test.slug}: ${at.numbers}]`;
    return { payload: { playbook: name, reason, newContent: `${next}\n` }, summary: `Change the ${name} playbook: ${rewrite.change_summary.trim()} Why: ${reason}` };
  } catch (err) {
    // The decision stands without the proposal.
    return notFiled(err instanceof Error ? err.message : String(err));
  }
}

export function makeLearn(overrides: Partial<LearnDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx): Promise<StageResult> => {
    const { test } = ctx;
    const cycle = test.cycle + 1;
    const markerId = cycleMarkerId(test.id, cycle);

    /** What an earlier attempt at this cycle decided, as the result to return again. */
    const repeatOf = async (marker: Learning): Promise<StageResult> => {
      const action = actionOfMarker(marker);
      ctx.log(`cycle ${cycle} was already decided (${action ?? 'no signal'}); nothing was repeated`);
      if (!action) return noSignal(marker.text.replace(/^Cycle \d+ produced no market signal: /, ''));
      const active = await getActiveHypothesis(test.id);
      return { next: NEXT[action], summary: `Cycle ${cycle} was already decided: ${action}${active && action !== 'conclude' ? `, hypothesis v${active.version} is active` : ''}. ${marker.text}` };
    };
    const noSignal = (what: string): StageResult => ({
      next: 'prospects',
      summary: `No market signal yet: ${what} The hypothesis was not judged.`,
      pause: `No real signal exists yet: ${what} There is nothing to learn from. Set PIVOT_SEND_MODE=instantly and approve a batch to send for real, then resume.`,
    });

    // A decision already committed for this cycle wins over everything below, including the active hypothesis in ctx.
    const committed = await getLearning(markerId);
    if (committed) return repeatOf(committed);

    const hypothesis = await getActiveHypothesis(test.id);
    if (!hypothesis) return { next: 'hypothesize', summary: 'There is no active hypothesis to judge; writing one first.' };

    const m = await deps.testMetrics(test.id);
    const numbers = numbersLine(m);
    const ws = test.workspace_id ?? 'ws_default';

    // No real send, no signal. Nothing below this block runs for a dry run.
    if (m.sent === 0) {
      const what = m.dryRun > 0 ? `${m.dryRun} emails were drafted as a dry run and none was sent.` : 'no email was sent.';
      await addLearning({ id: markerId, workspaceId: ws, scope: 'test', testId: test.id, topic: 'process', text: `Cycle ${cycle} produced no market signal: ${what}`, evidence: numbers });
      ctx.log(`no real sends (${numbers}); not judging the hypothesis`);
      return noSignal(what);
    }

    const replies = await all<Message & { variant_label: string | null }>(
      `SELECT m.*, (
         SELECT v.label FROM messages o JOIN variants v ON v.id = o.variant_id
         WHERE o.test_id = m.test_id AND o.direction = 'out' AND o.prospect_id = m.prospect_id
         ORDER BY o.created_at DESC LIMIT 1
       ) AS variant_label
       FROM messages m WHERE m.test_id = ? AND m.direction = 'in' ORDER BY m.created_at DESC, m.id DESC`,
      test.id,
    );
    const signups = await all<EventRow & { variant_label: string | null }>(
      `SELECT e.*, (SELECT label FROM variants v WHERE v.id = e.variant_id) AS variant_label
       FROM events e WHERE e.test_id = ? AND e.kind = 'signup' ORDER BY e.created_at DESC, e.id DESC`,
      test.id,
    );
    const earlier = await all<HypothesisRow>("SELECT * FROM hypotheses WHERE test_id = ? AND status != 'active' ORDER BY version", test.id);
    const playbooks = deps.listPlaybooks();

    const decision = await deps.generateJson({
      ctx,
      playbook: 'learn',
      input: {
        ...learnInput({
          idea: test.idea,
          cycle,
          maxCycles: config.maxCycles,
          hypothesis,
          earlier,
          metrics: m,
          replies: replies.map((r) => ({ classification: r.classification, variant: r.variant_label, body: r.body })),
          signups: signups.map((s) => ({ at: s.created_at, variant: s.variant_label, data_json: s.data_json })),
          playbooks,
          minSentToKill: deps.minSentToKill,
          minSentForPlaybookChange: deps.minSentForPlaybookChange,
        }),
        // What other tests found, each labelled with its basis (real, desk, synthetic) and its source test.
        portfolio_insights: await deps.insightsForTest(test).catch(() => []),
      },
      schema: decisionSchema,
      effort: 'high',
    });

    const { action, override } = enforce(decision, m, deps.minSentToKill);
    if (override) ctx.log(override);
    ctx.log(`decision: ${action}${override ? ` (model said ${decision.decision})` : ''}. ${decision.reasoning}`);

    // Circling: the cycle before this one also kept the hypothesis, and nothing was sent since.
    const previous = cycle > 1 ? await getLearning(cycleMarkerId(test.id, cycle - 1)) : undefined;
    const stalled = action === 'keep' && !!previous && actionOfMarker(previous) === 'keep' && sentOfMarker(previous) === m.sent;

    const proposal = decision.playbook_proposal ? await playbookProposal(ctx, deps, decision.playbook_proposal, { m, numbers, ws, playbooks }) : null;

    const reasoning = decision.reasoning.trim();
    // One transaction, after all model work. The marker goes in first: if it is already there, another attempt decided this cycle.
    const result = await tx(async (): Promise<StageResult | null> => {
      const text = `Cycle ${cycle}, hypothesis v${hypothesis.version}: decided to ${action}. ${reasoning}${override ? ` (${override})` : ''}`.replace(/\s+/g, ' ').slice(0, 2000);
      if (!(await insertIfAbsent('learnings', { id: markerId, workspace_id: ws, scope: 'test', test_id: test.id, topic: 'process', text, evidence: numbers, created_at: now() }))) return null;

      let globals = 0;
      for (const l of decision.learnings.slice(0, MAX_LEARNINGS)) {
        if (!l.text.trim()) continue;
        const evidence = l.evidence?.trim() || null;
        const global = l.scope === 'global' && !!evidence && /\d/.test(evidence);
        if (l.scope === 'global' && !global) ctx.log(`learning kept to this test (no numbers behind it): ${l.text.slice(0, 120)}`);
        const stored = global ? `${evidence} [Test ${test.slug}: ${numbers}]` : evidence;
        await addLearning({ workspaceId: ws, scope: global ? 'global' : 'test', testId: test.id, topic: l.topic, text: l.text, evidence: stored });
        if (global) globals++;
      }
      if (proposal) await deps.requestApproval({ testId: null, workspaceId: ws, kind: 'playbook_change', summary: proposal.summary, payload: proposal.payload });
      const tail = `${globals ? ` ${globals} shared learning${globals > 1 ? 's' : ''} written.` : ''}${proposal ? ` Proposed a change to the ${proposal.payload.playbook} playbook for your approval.` : ''}`;

      if (action === 'conclude') {
        const verdict = decision.verdict!;
        const reason = `${(decision.verdict_reason ?? reasoning).trim()} [Numbers: ${numbers}]`;
        await update('hypotheses', hypothesis.id, { status: verdict === 'pull' ? 'kept' : 'killed' });
        await update('tests', test.id, { verdict, verdict_reason: reason });
        return { next: 'concluded', summary: `Concluded: ${verdict === 'pull' ? 'pull' : 'no pull'}. ${reason}${tail}` };
      }

      if (action === 'sharpen' || action === 'pivot') {
        const draft: HypothesisDraft = { ...decision.new_hypothesis! };
        // Sharpening keeps the customer and changes the offer or the angles.
        if (action === 'sharpen') draft.icp = hypothesis.icp;
        await update('hypotheses', hypothesis.id, { status: action === 'sharpen' ? 'kept' : 'pivoted' });
        const row = await insertHypothesis({ testId: test.id, parentId: hypothesis.id, draft });
        const what = action === 'sharpen' ? `Sharpened to hypothesis v${row.version} (same customer, new offer or angles).` : `Pivoted to hypothesis v${row.version}: ${(JSON.parse(row.icp_json) as Icp).summary}.`;
        return { next: NEXT[action], summary: `${what} ${reasoning} [Numbers: ${numbers}]${tail}` };
      }

      const why = `${override ?? reasoning} [Numbers: ${numbers}]${tail}`;
      const v = hypothesis.version;
      if (!stalled) return { next: 'prospects', summary: `Keeping hypothesis v${v} and reaching more people. ${why}` };
      return {
        next: 'prospects',
        summary: `Kept hypothesis v${v} for the second cycle in a row with no new email sent in between. ${why}`,
        pause: `Two cycles in a row kept hypothesis v${v} and no new email was sent between them (${m.sent} sent both times), so another cycle would only repeat the last one. Check why nothing is going out (prospects, approvals, the daily cap), then resume.`,
      };
    });
    if (result) return result;
    return repeatOf((await getLearning(markerId))!);
  };
}

export const learn = makeLearn();
