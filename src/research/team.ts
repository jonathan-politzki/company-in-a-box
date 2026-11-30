// The research team: several focused lines of research for one pass of a
// test, run at the same time, then one synthesis call that writes the brief.
//
//   market map       every company offering a solution: what, to whom, at what price, how they sell
//   buyers and pain  who has the problem, in their own words, and how acute it is
//   what changed     technology, regulation, funding and launches that make it newly possible or needed
//   building blocks  open-source projects and tools to build on (find_capability, find_open_source)
//   -> brief         facts, gaps, contradictions, two or three candidate customer segments
//
// Money: the pass may spend a share of the test's budget (src/research/lines.ts).
// Each line gets its own part of that and its own cost sink; its tools refuse
// to spend past the part, and the agent is told to write up once the part is
// nearly used. When the budget cannot pay for a team, one general agent does
// the pass, and the brief is still written.
//
// Safe to repeat. Each line writes its notes and its research_lines row in one
// transaction, after its model work; a rerun skips every line with a row. A
// line that fails writes nothing, the others keep what they wrote, and the
// stage fails so the job's retry runs only the missing lines. The brief is
// stored once per pass. Lines never see each other's read logs: a note is
// sourced only by a page its own agent read.

import { z } from 'zod';
import { all, count, insert, insertIfAbsent, newId, now, tx } from '../db';
import type { AgentTool, generateJson, runAgent } from '../llm';
import { attachRepo, upsertRepo } from '../repos/store';
import { classifyLicense } from '../repos/license';
import type { ReadLog } from '../tools/exa';
import type { FindOpenSourceTool } from '../tools/github';
import type { Hypothesis, ResearchNote, StageContext, Test } from '../types';
import { briefInput, briefSchema, cleanBrief, getBrief, notesForPass, passKeyOf, storeBrief, type BriefLine, type ResearchBrief } from './brief';
import { LINE_LABEL, TEAM, GENERAL, defaultPolicy, planTeam, type BudgetPolicy, type LinePlan, type ResearchLine } from './lines';
import { buildNoteRows, claimKey, type Foundation } from './notes';

export const MAX_FOUNDATIONS = 3;
const MAX_EARLIER_NOTES = 30;

const noteSchema = z.object({
  kind: z.enum(['competitor', 'trend', 'pain', 'technology', 'buyer', 'other']),
  claim: z.string().min(1).describe('One specific, checkable statement.'),
  source_url: z.string().nullable().describe('The page this claim was read on, exactly as the tool gave it. null for a guess.'),
  source_title: z.string().nullable(),
});

const notesShape = {
  notes: z.array(noteSchema).min(1),
  summary: z.string().min(1).describe('Two or three sentences on what the research found and what it could not find.'),
};

/** What a research agent returns when it does not look for projects. */
export const notesOnlySchema = z.object({ ...notesShape });
export type NotesOutput = z.infer<typeof notesOnlySchema>;

/** What a research agent returns when it may name projects to build on. */
export const researchSchema = z.object({
  ...notesShape,
  foundations: z
    .array(
      z.object({
        full_name: z.string().min(1).describe('owner/name exactly as find_open_source gave it.'),
        reason: z.string().min(1).describe('One or two sentences: what the product would take from this project and what it would still have to build.'),
      }),
    )
    .describe('Up to three open-source projects the product could be built on, best first. Empty when find_open_source returned nothing suitable or was not available.'),
});
export type ResearchOutput = z.infer<typeof researchSchema>;

export interface TeamDeps {
  runAgent: typeof runAgent;
  generateJson: typeof generateJson;
  /** The web tools for one line, writing what they read to the line's log. Empty when there is no web access. */
  webTools(ctx: StageContext, log: ReadLog): AgentTool[];
  /** The GitHub search for one line. null: not available. */
  openSource(ctx: StageContext, log: ReadLog): FindOpenSourceTool | null;
  /** The capability index search for one line. null: not available. */
  capability(ctx: StageContext, log: ReadLog): Promise<AgentTool | null>;
  policy?: BudgetPolicy;
}

export interface LineRow {
  id: string;
  test_id: string;
  pass_key: string;
  line: ResearchLine;
  status: 'done' | 'skipped';
  summary: string | null;
  notes_written: number;
  sourced: number;
  pages_read: number;
  budget_usd: number;
  cost_usd: number;
  stopped_reason: string | null;
  created_at: string;
}

export const linesOfPass = (testId: string, passKey: string): Promise<LineRow[]> =>
  all<LineRow>('SELECT * FROM research_lines WHERE test_id = ? AND pass_key = ? ORDER BY created_at, id', testId, passKey);

/** How many notes a pass has written: those for this hypothesis, or for none on the first pass. */
export const passNoteCount = (test: Pick<Test, 'id'>, hypothesis: Pick<Hypothesis, 'id'> | null): Promise<number> =>
  hypothesis
    ? count('SELECT COUNT(*)::int AS n FROM research_notes WHERE test_id = ? AND hypothesis_id = ?', test.id, hypothesis.id)
    : count('SELECT COUNT(*)::int AS n FROM research_notes WHERE test_id = ? AND hypothesis_id IS NULL', test.id);

export const earlierNotes = (testId: string): Promise<ResearchNote[]> =>
  all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', testId, MAX_EARLIER_NOTES);

/** A context for one line: its own log prefix, its own spend and a remaining budget that is its share. */
function lineContext(ctx: StageContext, plan: LinePlan, keepForLaterUsd: number) {
  let spent = 0;
  const stops: string[] = [];
  const label = LINE_LABEL[plan.spec.line];
  const lineCtx: StageContext = {
    ...ctx,
    log(line) {
      if (/closing tool use|tool use is closed/i.test(line)) stops.push(line.replace(/^[^:]+:\s*/, ''));
      ctx.log(`[${label}] ${line}`);
    },
    async addCost(usd, what) {
      if (usd > 0) spent += usd;
      await ctx.addCost(usd, `${label}: ${what}`);
    },
    async remainingBudgetUsd() {
      return Math.max(0, Math.min(plan.budgetUsd - spent, (await ctx.remainingBudgetUsd()) - keepForLaterUsd));
    },
  };
  return { ctx: lineCtx, spent: () => spent, stops };
}

/** A tool that refuses to run once the line's share is used, so no line spends past it within a turn. */
function guarded(tool: AgentTool, remaining: () => Promise<number>): AgentTool {
  return {
    ...tool,
    async run(input) {
      if ((await remaining()) <= 0) throw new Error("This line's share of the research budget is used. Do not call more tools; write up what you have.");
      return tool.run(input);
    },
  };
}

interface LineOutcome {
  line: ResearchLine;
  written: boolean;
  notes: number;
  sourced: number;
  costUsd: number;
  foundations: string[];
}

async function runLine(opts: {
  ctx: StageContext;
  plan: LinePlan;
  deps: TeamDeps;
  policy: BudgetPolicy;
  passKey: string;
  earlier: ResearchNote[];
}): Promise<LineOutcome> {
  const { plan, deps, passKey } = opts;
  const { test, hypothesis } = opts.ctx;
  const spec = plan.spec;
  const margin = Math.max(0.04, plan.budgetUsd * 0.2);

  if (plan.budgetUsd < margin * 1.5) {
    // Too little money to do anything useful: record the line as skipped, so the brief knows it is missing.
    const row: LineRow = {
      id: newId('rl'), test_id: test.id, pass_key: passKey, line: spec.line, status: 'skipped',
      summary: `Not run: its share of the research budget ($${plan.budgetUsd.toFixed(2)}) was too small.`,
      notes_written: 0, sourced: 0, pages_read: 0, budget_usd: plan.budgetUsd, cost_usd: 0, stopped_reason: 'no budget', created_at: now(),
    };
    await insertIfAbsent('research_lines', row);
    opts.ctx.log(`[${LINE_LABEL[spec.line]}] skipped: share $${plan.budgetUsd.toFixed(2)} is too small`);
    return { line: spec.line, written: false, notes: 0, sourced: 0, costUsd: 0, foundations: [] };
  }

  const lc = lineContext(opts.ctx, plan, opts.policy.keepForLaterUsd);
  const log: ReadLog = new Map();
  const web = deps.webTools(lc.ctx, log);
  const openSource = spec.buildingTools ? deps.openSource(lc.ctx, log) : null;
  const capability = spec.buildingTools ? await deps.capability(lc.ctx, log) : null;
  const remaining = () => lc.ctx.remainingBudgetUsd();
  const tools = [...web, ...(capability ? [capability] : []), ...(openSource ? [openSource.tool] : [])].map((t) => guarded(t, remaining));

  const out = (await deps.runAgent({
    ctx: lc.ctx,
    playbook: spec.playbook,
    input: {
      idea: test.idea,
      your_question: spec.question,
      // Set after a pivot: research this customer and pain, not the idea at large.
      active_hypothesis: hypothesis ? { icp: hypothesis.icp, pain: hypothesis.pain, offer: hypothesis.offer, rationale: hypothesis.rationale } : null,
      notes_already_written: opts.earlier.map((n) => ({ kind: n.kind, claim: n.claim, confidence: n.confidence })),
      web_tools_available: web.length > 0,
      ...(spec.buildingTools ? { open_source_search_available: !!openSource, capability_search_available: !!capability } : {}),
      tool_turns_available: tools.length > 0 ? spec.maxTurns : 0,
      budget_usd_for_this_line: Math.round(plan.budgetUsd * 100) / 100,
    },
    tools,
    schema: spec.buildingTools ? researchSchema : notesOnlySchema,
    maxTurns: spec.maxTurns,
    minBudgetUsd: margin,
  })) as ResearchOutput | NotesOutput;

  // A foundation counts only when find_open_source returned it in this run: its facts are then GitHub's, not the model's.
  const foundations: Foundation[] = [];
  for (const f of ('foundations' in out ? out.foundations : []) ?? []) {
    const key = f.full_name.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').toLowerCase();
    const repo = openSource?.found.get(key);
    if (!repo) {
      lc.ctx.log(`foundation ${f.full_name.slice(0, 100)} was not returned by find_open_source in this run; left out`);
      continue;
    }
    if (foundations.length < MAX_FOUNDATIONS && !foundations.some((x) => x.repo.fullName === repo.fullName)) foundations.push({ repo, reason: f.reason });
  }

  const cost = lc.spent();
  const result = await tx(async () => {
    // Claims the test already holds, including what lines that finished first in this run wrote.
    const held = new Set((await all<{ claim: string }>('SELECT claim FROM research_notes WHERE test_id = ?', test.id)).map((r) => claimKey(r.claim)));
    const rows = buildNoteRows({ test, hypothesis, notes: out.notes, seen: held, log, maxNotes: spec.maxNotes, foundations, line: spec.line === 'general' ? undefined : spec.line });
    const sourced = rows.filter((r) => r.confidence === 'sourced').length;
    const first = await insertIfAbsent('research_lines', {
      id: newId('rl'), test_id: test.id, pass_key: passKey, line: spec.line, status: 'done',
      summary: out.summary.replace(/\s+/g, ' ').trim().slice(0, 1500),
      notes_written: rows.length, sourced, pages_read: log.size, budget_usd: plan.budgetUsd, cost_usd: cost,
      stopped_reason: lc.stops[0]?.slice(0, 300) ?? null, created_at: now(),
    } satisfies LineRow);
    if (!first) return null;
    for (const row of rows) await insert('research_notes', row);
    for (const f of foundations) {
      const repo = await upsertRepo(f.repo);
      await attachRepo(test.id, repo.id, 'foundation', f.reason);
    }
    return { notes: rows.length, sourced, unread: rows.filter((r) => r.confidence === 'guess' && r.source_url).length };
  });
  if (!result) {
    lc.ctx.log('another attempt of this pass wrote this line first; these notes were discarded');
    return { line: spec.line, written: false, notes: 0, sourced: 0, costUsd: cost, foundations: [] };
  }
  if (result.unread) lc.ctx.log(`${result.unread} notes cite a page this line did not read in this run; stored as guesses`);
  lc.ctx.log(`${result.notes} notes, ${result.sourced} sourced from ${log.size} pages; spent $${cost.toFixed(3)} of $${plan.budgetUsd.toFixed(2)}`);
  return {
    line: spec.line,
    written: true,
    notes: result.notes,
    sourced: result.sourced,
    costUsd: cost,
    foundations: foundations.map((f) => `${f.repo.fullName} (${classifyLicense(f.repo.licenseSpdx)})`),
  };
}

export interface TeamResult {
  mode: 'team' | 'single' | 'legacy';
  /** Lines run in this attempt. */
  ran: LineOutcome[];
  lines: LineRow[];
  brief: ResearchBrief | null;
  /** True when the brief was already stored before this attempt. */
  briefExisted: boolean;
  costUsd: number;
  foundations: string[];
}

/** Run what is missing of this pass: the lines not yet done, then the brief. */
export async function runTeam(ctx: StageContext, deps: TeamDeps): Promise<TeamResult> {
  const { test, hypothesis } = ctx;
  const policy = deps.policy ?? defaultPolicy();
  const passKey = passKeyOf(hypothesis);
  const done = await linesOfPass(test.id, passKey);
  // Notes written before research ran as a team (no line rows): keep them, and only write the brief.
  const legacy = !done.length && (await passNoteCount(test, hypothesis)) > 0;

  let ran: LineOutcome[] = [];
  let mode: TeamResult['mode'] = legacy ? 'legacy' : done.some((d) => d.line === 'general') ? 'single' : 'team';
  if (!legacy) {
    const plan = planTeam({
      budgetUsd: test.budget_usd,
      remainingUsd: await ctx.remainingBudgetUsd(),
      policy,
      spentByPassUsd: done.reduce((s, d) => s + Number(d.cost_usd), 0),
      mode: done.length ? (mode as 'team' | 'single') : undefined,
      done: done.map((d) => d.line),
    });
    mode = plan.mode;
    if (plan.lines.length) {
      ctx.log(
        `research ${plan.mode === 'team' ? `team of ${plan.lines.length} line${plan.lines.length > 1 ? 's' : ''}` : 'in one pass (the budget cannot pay for a team)'}: ` +
          plan.lines.map((l) => `${LINE_LABEL[l.spec.line]} $${l.budgetUsd.toFixed(2)}`).join(', ') +
          `; brief $${plan.synthesisUsd.toFixed(2)}`,
      );
    }
    const earlier = await earlierNotes(test.id);
    const settled = await Promise.allSettled(plan.lines.map((p) => runLine({ ctx, plan: p, deps, policy, passKey, earlier })));
    ran = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    const failed = settled.flatMap((s, i) => (s.status === 'rejected' ? [`${LINE_LABEL[plan.lines[i].spec.line]}: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`] : []));
    if (failed.length) {
      throw new Error(`Research line${failed.length > 1 ? 's' : ''} failed (${failed.join('; ').slice(0, 600)}). The lines that finished are kept; a retry runs only the missing ones.`);
    }
  }

  const lines = await linesOfPass(test.id, passKey);
  const existing = await getBrief(test.id, passKey);
  if (existing) {
    return { mode, ran, lines, brief: JSON.parse(existing.brief_json) as ResearchBrief, briefExisted: true, costUsd: ran.reduce((s, r) => s + r.costUsd, 0), foundations: ran.flatMap((r) => r.foundations) };
  }

  // The synthesis: one call over every line's notes.
  let briefSpent = 0;
  const briefCtx: StageContext = {
    ...ctx,
    log: (l) => ctx.log(`[brief] ${l}`),
    async addCost(usd, what) {
      if (usd > 0) briefSpent += usd;
      await ctx.addCost(usd, `brief: ${what}`);
    },
  };
  const notes = await notesForPass(test.id, hypothesis?.id ?? null);
  const specs = new Map([...TEAM, GENERAL].map((s) => [s.line, s]));
  const out = await deps.generateJson({
    ctx: briefCtx,
    playbook: 'research-brief',
    input: briefInput({
      idea: test.idea,
      activeHypothesis: hypothesis,
      notes,
      lines: lines.map((l) => ({ line: l.line, question: specs.get(l.line)?.question ?? '', summary: l.summary, status: l.status, stopped_reason: l.stopped_reason })),
    }),
    schema: briefSchema,
    maxTokens: 10_000,
  });
  const briefLines: BriefLine[] = lines.map((l) => ({ line: l.line, status: l.status, notes: l.notes_written, sourced: l.sourced, cost_usd: Number(l.cost_usd), stopped_reason: l.stopped_reason }));
  const brief = cleanBrief(out, notes, briefLines);
  for (const a of brief.adjustments) briefCtx.log(a);
  const stored = await storeBrief({ testId: test.id, hypothesisId: hypothesis?.id ?? null, passKey, brief, costUsd: briefSpent });
  if (!stored) {
    briefCtx.log('another attempt stored the brief of this pass first; this one was discarded');
    const kept = (await getBrief(test.id, passKey))!;
    return { mode, ran, lines, brief: JSON.parse(kept.brief_json) as ResearchBrief, briefExisted: true, costUsd: ran.reduce((s, r) => s + r.costUsd, 0) + briefSpent, foundations: ran.flatMap((r) => r.foundations) };
  }
  return { mode, ran, lines, brief, briefExisted: false, costUsd: ran.reduce((s, r) => s + r.costUsd, 0) + briefSpent, foundations: ran.flatMap((r) => r.foundations) };
}
