// Learn: read the evidence of one cycle and decide what happens to the
// hypothesis: keep, sharpen, pivot or conclude.
//
// The model proposes; the rules below are enforced in code:
//   - With no email actually sent there is no market signal. The stage does not
//     ask the model anything, does not conclude, and pauses the test.
//   - A verdict always carries the counted numbers it rests on.
//   - "pull" needs at least one positive reply or sign-up; "no_pull" needs a
//     readable sample. Otherwise the decision is downgraded to keep.
//   - A global learning needs evidence with a number in it; otherwise it is
//     stored for this test only.
//   - Playbooks are never edited here. At most one change is filed for approval.
//   - Circling is stopped: when two cycles in a row keep the hypothesis and no
//     new email was sent between them, the test is paused for a person.
//
// Safe to repeat: everything a cycle decides (the learnings, the verdict, the
// retired and the new hypothesis, a playbook proposal) is written in one
// transaction after the model work, together with a marker learning whose id
// names the test and the cycle. A later attempt at the same cycle finds the
// marker and returns what was decided, without asking the model or writing a
// second hypothesis version or verdict.

import { readdirSync } from 'node:fs';
import { z } from 'zod';
import { config } from '../config';
import { all, count, getActiveHypothesis, insertIfAbsent, now, tx, update } from '../db';
import { requestApproval } from '../gate';
import { generateJson } from '../llm';
import { insightsForTest } from '../research/insights';
import { currentPlaybook, listPlaybooks } from '../playbooks';
import { addLearning, getLearning } from '../memory';
import { testMetrics, type TestMetrics } from '../metrics';
import type { EventRow, Hypothesis, HypothesisRow, Icp, Learning, Message, PlaybookChangePayload, ReplyClass, Stage, StageFn, StageResult } from '../types';
import { hypothesisDraftSchema, insertHypothesis, type HypothesisDraft } from './hypothesize';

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
  /** The current text of a playbook file. */
  readPlaybook(name: string): string | Promise<string>;
  /** Names of the playbooks that exist (without .md). */
  listPlaybooks(): string[];
  /** Fewest emails sent before a test may be concluded as no_pull. */
  minSentToKill: number;
  /** Fewest emails sent before a change to a playbook may be proposed. */
  minSentForPlaybookChange: number;
}

const defaults: LearnDeps = {
  generateJson,
  insightsForTest,
  testMetrics,
  requestApproval,
  readPlaybook: currentPlaybook,
  listPlaybooks,
  minSentToKill: 20,
  minSentForPlaybookChange: 20,
};

/** The counted numbers of a test, as one line. Every verdict and every stored evidence string ends with it. */
export function numbersLine(m: TestMetrics): string {
  return (
    `${m.sent} sent, ${m.replies} replies (${m.positive} positive, ${m.neutral} neutral, ${m.negative} negative), ` +
    `${m.unsubscribes} unsubscribes, ${m.bounces} bounces, ${m.linkClicks} link clicks, ${m.pageViews} page views, ${m.signups} sign-ups`
  );
}

/** Wrap text a stranger wrote, so it cannot be mistaken for anything else or close its own wrapper. */
const untrusted = (tag: string, text: string): string => `<${tag}>\n${text.replace(new RegExp(`</?${tag}`, 'gi'), `<${tag}-`)}\n</${tag}>`;

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)} [cut]` : s);

/** Sign-up data without the address: the model reads what people said, not who they are. */
function signupData(json: string | null): unknown {
  if (!json) return null;
  try {
    const data = JSON.parse(json);
    if (!data || typeof data !== 'object') return null;
    const kept = Object.entries(data as Record<string, unknown>).filter(([k]) => !/mail|phone|name|ip/i.test(k));
    return kept.length ? untrusted('signup_answer', clip(JSON.stringify(Object.fromEntries(kept)), 600)) : null;
  } catch {
    return null;
  }
}

type Action = 'keep' | 'sharpen' | 'pivot' | 'conclude';

/** Apply the rules a decision must pass. Returns the action to take and why it was changed, if it was. */
export function enforce(d: Decision, m: TestMetrics, minSentToKill: number): { action: Action; override: string | null } {
  if (d.decision === 'conclude') {
    if (!d.verdict) return { action: 'keep', override: 'The model concluded without a verdict; continuing instead.' };
    if (d.verdict === 'pull' && m.positive === 0 && m.signups === 0) {
      return { action: 'keep', override: 'A "pull" verdict needs at least one positive reply or sign-up, and there are none; continuing instead.' };
    }
    if (d.verdict === 'no_pull' && m.sent < minSentToKill) {
      return { action: 'keep', override: `A "no pull" verdict needs at least ${minSentToKill} emails sent, and only ${m.sent} were; continuing instead.` };
    }
    return { action: 'conclude', override: null };
  }
  if ((d.decision === 'sharpen' || d.decision === 'pivot') && !d.new_hypothesis) {
    return { action: 'keep', override: `The model chose to ${d.decision} without writing a new hypothesis; continuing instead.` };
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

export interface ReplyForModel {
  classification: ReplyClass | string | null;
  variant: string | null;
  body: string;
}
export interface SignupForModel {
  at: string;
  variant: string | null;
  data_json: string | null;
}

/** What the learn playbook is given for a decision. Also used by the evals, so they judge what production sends. */
export function learnInput(opts: {
  idea: string;
  cycle: number;
  maxCycles: number;
  hypothesis: Pick<Hypothesis, 'version' | 'icp' | 'pain' | 'offer' | 'angles' | 'success_criteria' | 'kill_criteria' | 'rationale'>;
  earlier: Pick<HypothesisRow, 'version' | 'status' | 'icp_json' | 'pain' | 'offer'>[];
  metrics: TestMetrics;
  replies: ReplyForModel[];
  signups: SignupForModel[];
  playbooks: string[];
  minSentToKill: number;
  minSentForPlaybookChange: number;
}) {
  const h = opts.hypothesis;
  return {
    task: 'decide',
    idea: opts.idea,
    cycle: opts.cycle,
    max_cycles: opts.maxCycles,
    hypothesis: { version: h.version, icp: h.icp, pain: h.pain, offer: h.offer, angles: h.angles, success_criteria: h.success_criteria, kill_criteria: h.kill_criteria, rationale: h.rationale },
    earlier_hypotheses: opts.earlier.map((e) => ({ version: e.version, status: e.status, icp: (JSON.parse(e.icp_json) as Icp).summary, pain: e.pain, offer: e.offer })),
    metrics: opts.metrics,
    numbers: numbersLine(opts.metrics),
    replies: opts.replies.slice(0, MAX_REPLIES).map((r) => ({
      classification: r.classification,
      variant: r.variant,
      text: untrusted('prospect_reply', clip(r.body, MAX_REPLY_CHARS)),
    })),
    replies_not_shown: Math.max(0, opts.replies.length - MAX_REPLIES),
    signups: opts.signups.slice(0, MAX_SIGNUPS).map((s) => ({ at: s.at, variant: s.variant, answers: signupData(s.data_json) })),
    rules: {
      min_sent_for_no_pull: opts.minSentToKill,
      min_sent_for_playbook_proposal: opts.minSentForPlaybookChange,
      pull_needs: 'at least one positive reply or sign-up',
    },
    playbooks_that_exist: opts.playbooks,
  };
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
    if (!hypothesis) {
      return { next: 'hypothesize', summary: 'There is no active hypothesis to judge; writing one first.' };
    }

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

    // A proposed change to a playbook: checked here, written in full by a second call, decided by a person.
    let proposal: { payload: PlaybookChangePayload; summary: string } | null = null;
    const asked = decision.playbook_proposal;
    if (asked) {
      const name = asked.playbook.trim().replace(/\.md$/, '');
      const refuse =
        !playbooks.includes(name) || !/^[a-z0-9-]+$/.test(name)
          ? `there is no playbook "${name}"`
          : m.sent < deps.minSentForPlaybookChange
            ? `only ${m.sent} emails were sent (${deps.minSentForPlaybookChange} needed)`
            : !/\d/.test(asked.reason)
              ? 'its reason quotes no numbers'
              : (await count("SELECT COUNT(*)::int AS n FROM approvals WHERE workspace_id = ? AND kind = 'playbook_change' AND status = 'pending'", ws)) > 0
                ? 'a playbook change is already waiting for a decision'
                : null;
      if (refuse) {
        ctx.log(`playbook proposal not filed: ${refuse}`);
      } else {
        try {
          const current = await deps.readPlaybook(name);
          const rewrite = await deps.generateJson({
            ctx,
            playbook: 'learn',
            input: { task: 'rewrite_playbook', playbook: name, reason: asked.reason, numbers, current_content: untrusted('playbook', current) },
            schema: rewriteSchema,
          });
          const next = rewrite.new_content.trim();
          if (next === current.trim()) ctx.log('playbook proposal not filed: the new text is the same as the current text');
          else if (next.length > current.length * 3 + 2000) ctx.log('playbook proposal not filed: the new text is far longer than the playbook it replaces');
          else {
            const reason = `${asked.reason.trim()} [Test ${test.slug}: ${numbers}]`;
            proposal = {
              payload: { playbook: name, reason, newContent: `${next}\n` },
              summary: `Change the ${name} playbook: ${rewrite.change_summary.trim()} Why: ${reason}`,
            };
          }
        } catch (err) {
          // The decision stands without the proposal.
          ctx.log(`playbook proposal not filed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const reasoning = decision.reasoning.trim();
    // One transaction, after all model work. The marker goes in first: if it is already there, another attempt decided this cycle.
    const result = await tx(async (): Promise<StageResult | null> => {
      const first = await insertIfAbsent('learnings', {
        id: markerId,
        workspace_id: ws,
        scope: 'test',
        test_id: test.id,
        topic: 'process',
        text: `Cycle ${cycle}, hypothesis v${hypothesis.version}: decided to ${action}. ${reasoning}${override ? ` (${override})` : ''}`.replace(/\s+/g, ' ').slice(0, 2000),
        evidence: numbers,
        created_at: now(),
      });
      if (!first) return null;

      let globals = 0;
      for (const l of decision.learnings.slice(0, MAX_LEARNINGS)) {
        if (!l.text.trim()) continue;
        const evidence = l.evidence?.trim() || null;
        const global = l.scope === 'global' && !!evidence && /\d/.test(evidence);
        if (l.scope === 'global' && !global) ctx.log(`learning kept to this test (no numbers behind it): ${l.text.slice(0, 120)}`);
        await addLearning({
          workspaceId: ws,
          scope: global ? 'global' : 'test',
          testId: test.id,
          topic: l.topic,
          text: l.text,
          evidence: global ? `${evidence} [Test ${test.slug}: ${numbers}]` : evidence,
        });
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
        const icp = (JSON.parse(row.icp_json) as Icp).summary;
        return {
          next: NEXT[action],
          summary:
            action === 'sharpen'
              ? `Sharpened to hypothesis v${row.version} (same customer, new offer or angles). ${reasoning} [Numbers: ${numbers}]${tail}`
              : `Pivoted to hypothesis v${row.version}: ${icp}. ${reasoning} [Numbers: ${numbers}]${tail}`,
        };
      }

      const kept: StageResult = {
        next: 'prospects',
        summary: `Keeping hypothesis v${hypothesis.version} and reaching more people. ${override ?? reasoning} [Numbers: ${numbers}]${tail}`,
      };
      if (stalled) {
        kept.summary = `Kept hypothesis v${hypothesis.version} for the second cycle in a row with no new email sent in between. ${override ?? reasoning} [Numbers: ${numbers}]${tail}`;
        kept.pause = `Two cycles in a row kept hypothesis v${hypothesis.version} and no new email was sent between them (${m.sent} sent both times), so another cycle would only repeat the last one. Check why nothing is going out (prospects, approvals, the daily cap), then resume.`;
      }
      return kept;
    });
    if (result) return result;
    return repeatOf((await getLearning(markerId))!);
  };
}

export const learn = makeLearn();
