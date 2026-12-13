// The research team: the lines of one pass (lines.ts) run at the same time, then one
// synthesis call writes the brief (brief.ts).
//
// Money: each line gets its share of the pass's money and its own cost sink; its tools
// refuse to spend past the share, and the agent is told to write up once it is nearly used.
// When the budget cannot pay for a team, one general agent does the pass and the brief is
// still written.
//
// Safe to repeat: each line writes its notes and its research_lines row in one transaction
// after its model work, and a rerun skips every line with a row. A failed line writes
// nothing, the others keep theirs, and the stage fails so the retry runs only the missing
// lines. The brief is stored once per pass. Lines never see each other's read logs: a note
// is sourced only by a page its own agent read.

import { z } from 'zod';
import { all, count, insertIfAbsent, newId, now, tx } from '../core/db';
import { fromTheOwner } from '../market/intake';
import type { AgentTool, generateJson, runAgent } from '../model/llm';
import { classifyLicense } from '../repos/license';
import type { ReadLog } from '../tools/exa';
import type { FindOpenSourceTool } from '../tools/github';
import type { Hypothesis, ResearchNote, StageContext, Test } from '../core/types';
import { briefInput, briefSchema, cleanBrief, getBrief, notesForPass, passKeyOf, storeBrief, type ResearchBrief } from './brief';
import { LINE_LABEL, TEAM, GENERAL, defaultPolicy, planTeam, type BudgetPolicy, type LinePlan, type ResearchLine } from './lines';
import { buildNoteRows, claimKey, countRows, storeNotes, type Foundation } from './notes';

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
  /** The web tools for one line, writing what they read to the line's log. Empty without web access. */
  webTools(ctx: StageContext, log: ReadLog): AgentTool[];
  /** The GitHub search for one line, or null. */
  openSource(ctx: StageContext, log: ReadLog): FindOpenSourceTool | null;
  /** The capability index search for one line, or null. */
  capability(ctx: StageContext, log: ReadLog): Promise<AgentTool | null>;
  policy?: BudgetPolicy;
}

interface LineRow {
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

const linesOfPass = (testId: string, passKey: string): Promise<LineRow[]> =>
  all<LineRow>('SELECT * FROM research_lines WHERE test_id = ? AND pass_key = ? ORDER BY created_at, id', testId, passKey);

/** How many notes a pass has written: those for this hypothesis, or for none on the first pass. */
export const passNoteCount = (test: Pick<Test, 'id'>, hypothesis: Pick<Hypothesis, 'id'> | null): Promise<number> =>
  count(`SELECT COUNT(*)::int AS n FROM research_notes WHERE test_id = ? AND hypothesis_id ${hypothesis ? '= ?' : 'IS NULL'}`, test.id, ...(hypothesis ? [hypothesis.id] : []));

export const earlierNotes = (testId: string): Promise<ResearchNote[]> =>
  all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', testId, MAX_EARLIER_NOTES);

/** A context for one part of a pass: its own log prefix and spend, and with `cap`, a remaining budget that is its share. */
function scoped(ctx: StageContext, label: string, cap?: { budgetUsd: number; keepUsd: number }) {
  let spent = 0;
  const stops: string[] = [];
  const sub: StageContext = {
    ...ctx,
    log(line) {
      if (/closing tool use|tool use is closed/i.test(line)) stops.push(line.replace(/^[^:]+:\s*/, ''));
      ctx.log(`[${label}] ${line}`);
    },
    async addCost(usd, what) {
      if (usd > 0) spent += usd;
      await ctx.addCost(usd, `${label}: ${what}`);
    },
  };
  if (cap) sub.remainingBudgetUsd = async () => Math.max(0, Math.min(cap.budgetUsd - spent, (await ctx.remainingBudgetUsd()) - cap.keepUsd));
  return { ctx: sub, spent: () => spent, stops };
}

/** A tool that refuses to run once the line's share is used, so no line spends past it within a turn. */
const guarded = (tool: AgentTool, remaining: () => Promise<number>): AgentTool => ({
  ...tool,
  async run(input) {
    if ((await remaining()) <= 0) throw new Error("This line's share of the research budget is used. Do not call more tools; write up what you have.");
    return tool.run(input);
  },
});

interface LineOutcome {
  costUsd: number;
  /** "owner/name (licence class)" of each foundation stored. */
  foundations: string[];
}

async function runLine(ctx: StageContext, plan: LinePlan, deps: TeamDeps, policy: BudgetPolicy, passKey: string, earlier: ResearchNote[]): Promise<LineOutcome> {
  const { test, hypothesis } = ctx;
  const { spec, budgetUsd } = plan;
  const label = LINE_LABEL[spec.line];
  const margin = Math.max(0.04, budgetUsd * 0.2);
  const lineRow = (r: Omit<LineRow, 'id' | 'test_id' | 'pass_key' | 'line' | 'budget_usd' | 'created_at'>): LineRow =>
    ({ id: newId('rl'), test_id: test.id, pass_key: passKey, line: spec.line, budget_usd: budgetUsd, created_at: now(), ...r });

  if (budgetUsd < margin * 1.5) {
    // Too little money to do anything useful: recorded as skipped, so the brief knows the line is missing.
    const summary = `Not run: its share of the research budget ($${budgetUsd.toFixed(2)}) was too small.`;
    await insertIfAbsent('research_lines', lineRow({ status: 'skipped', summary, notes_written: 0, sourced: 0, pages_read: 0, cost_usd: 0, stopped_reason: 'no budget' }));
    ctx.log(`[${label}] skipped: share $${budgetUsd.toFixed(2)} is too small`);
    return { costUsd: 0, foundations: [] };
  }

  const lc = scoped(ctx, label, { budgetUsd, keepUsd: policy.keepForLaterUsd });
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
      // Set when the idea came with a long note or links: the owner's claims to check and the pages they pointed at.
      ...(fromTheOwner(test) ? { from_the_owner: fromTheOwner(test) } : {}),
      your_question: spec.question,
      // Set after a pivot: research this customer and pain, not the idea at large.
      active_hypothesis: hypothesis ? { icp: hypothesis.icp, pain: hypothesis.pain, offer: hypothesis.offer, rationale: hypothesis.rationale } : null,
      notes_already_written: earlier.map((n) => ({ kind: n.kind, claim: n.claim, confidence: n.confidence })),
      web_tools_available: web.length > 0,
      ...(spec.buildingTools ? { open_source_search_available: !!openSource, capability_search_available: !!capability } : {}),
      tool_turns_available: tools.length > 0 ? spec.maxTurns : 0,
      budget_usd_for_this_line: Math.round(budgetUsd * 100) / 100,
    },
    tools,
    schema: spec.buildingTools ? researchSchema : notesOnlySchema,
    maxTurns: spec.maxTurns,
    minBudgetUsd: margin,
  })) as ResearchOutput | NotesOutput;

  // A foundation counts only when find_open_source returned it in this run: its facts are then GitHub's, not the model's.
  const foundations: Foundation[] = [];
  for (const f of 'foundations' in out ? out.foundations : []) {
    const key = f.full_name.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').toLowerCase();
    const repo = openSource?.found.get(key);
    if (!repo) lc.ctx.log(`foundation ${f.full_name.slice(0, 100)} was not returned by find_open_source in this run; left out`);
    else if (foundations.length < MAX_FOUNDATIONS && !foundations.some((x) => x.repo.fullName === repo.fullName)) foundations.push({ repo, reason: f.reason });
  }

  const cost = lc.spent();
  const result = await tx(async () => {
    // Claims the test already holds, including what lines that finished first in this run wrote.
    const held = new Set((await all<{ claim: string }>('SELECT claim FROM research_notes WHERE test_id = ?', test.id)).map((r) => claimKey(r.claim)));
    const line = spec.line === 'general' ? undefined : spec.line;
    const rows = buildNoteRows({ test, hypothesis, notes: out.notes, seen: held, log, maxNotes: spec.maxNotes, foundations, line });
    const counts = countRows(rows);
    const first = await insertIfAbsent('research_lines', lineRow({
      status: 'done', summary: out.summary.replace(/\s+/g, ' ').trim().slice(0, 1500), notes_written: rows.length, sourced: counts.sourced,
      pages_read: log.size, cost_usd: cost, stopped_reason: lc.stops[0]?.slice(0, 300) ?? null,
    }));
    if (!first) return null;
    await storeNotes(test.id, rows, foundations);
    return { notes: rows.length, ...counts };
  });
  if (!result) {
    lc.ctx.log('another attempt of this pass wrote this line first; these notes were discarded');
    return { costUsd: cost, foundations: [] };
  }
  if (result.unread) lc.ctx.log(`${result.unread} notes cite a page this line did not read in this run; stored as guesses`);
  lc.ctx.log(`${result.notes} notes, ${result.sourced} sourced from ${log.size} pages; spent $${cost.toFixed(3)} of $${budgetUsd.toFixed(2)}`);
  return { costUsd: cost, foundations: foundations.map((f) => `${f.repo.fullName} (${classifyLicense(f.repo.licenseSpdx)})`) };
}

export interface TeamResult {
  mode: 'team' | 'single' | 'legacy';
  /** Lines run in this attempt. */
  ran: LineOutcome[];
  lines: LineRow[];
  brief: ResearchBrief;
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
      const n = plan.lines.length;
      const who = plan.mode === 'team' ? `team of ${n} line${n > 1 ? 's' : ''}` : 'in one pass (the budget cannot pay for a team)';
      const shares = plan.lines.map((l) => `${LINE_LABEL[l.spec.line]} $${l.budgetUsd.toFixed(2)}`).join(', ');
      ctx.log(`research ${who}: ${shares}; brief $${plan.synthesisUsd.toFixed(2)}`);
    }
    const earlier = await earlierNotes(test.id);
    const settled = await Promise.allSettled(plan.lines.map((p) => runLine(ctx, p, deps, policy, passKey, earlier)));
    ran = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    const failed = settled.flatMap((s, i) =>
      s.status === 'rejected' ? [`${LINE_LABEL[plan.lines[i].spec.line]}: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`] : [],
    );
    if (failed.length) {
      throw new Error(`Research line${failed.length > 1 ? 's' : ''} failed (${failed.join('; ').slice(0, 600)}). The lines that finished are kept; a retry runs only the missing ones.`);
    }
  }

  const lines = await linesOfPass(test.id, passKey);
  const result = (brief: ResearchBrief, briefExisted: boolean, briefCostUsd = 0): TeamResult => ({
    mode, ran, lines, brief, briefExisted,
    costUsd: ran.reduce((s, r) => s + r.costUsd, 0) + briefCostUsd,
    foundations: ran.flatMap((r) => r.foundations),
  });
  const existing = await getBrief(test.id, passKey);
  if (existing) return result(existing, true);

  // The synthesis: one call over every line's notes.
  const bc = scoped(ctx, 'brief');
  const notes = await notesForPass(test.id, hypothesis?.id ?? null);
  const specs = new Map([...TEAM, GENERAL].map((s) => [s.line, s]));
  const out = await deps.generateJson({
    ctx: bc.ctx,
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
  const briefLines = lines.map((l) => ({ line: l.line, status: l.status, notes: l.notes_written, sourced: l.sourced, cost_usd: Number(l.cost_usd), stopped_reason: l.stopped_reason }));
  const brief = cleanBrief(out, notes, briefLines);
  for (const a of brief.adjustments) bc.ctx.log(a);
  if (await storeBrief({ testId: test.id, hypothesisId: hypothesis?.id ?? null, passKey, brief, costUsd: bc.spent() })) return result(brief, false, bc.spent());
  bc.ctx.log('another attempt stored the brief of this pass first; this one was discarded');
  return result((await getBrief(test.id, passKey))!, true, bc.spent());
}
