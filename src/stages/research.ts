// Research: know the world before choosing the customer.
//
// A pass of research is a team (src/research/team.ts): four focused lines run
// at the same time, each its own agent with its own question, playbook and
// share of the budget (who sells what at what price; who has the pain, in
// their words; what changed; what it could be built on), then one synthesis
// call that writes the research brief: the facts, the gaps, the contradictions
// between lines, and two or three candidate customer segments with the
// evidence for each. The hypothesis stage chooses the customer from that brief.
//
// A note counts as "sourced" only when its URL is one the line's own tools
// actually returned text from in this run. Everything else is stored as a guess.
//
// Safe to repeat: a line that finished is not run again for the same pass, and
// the brief is written once per pass. A pass belongs to one hypothesis, or to
// none for the first pass.
//
// writePass and the schemas below are also used by the study of a repo test
// (src/repos/study.ts), which is a single agent.

import { config } from '../config';
import { insert, tx } from '../db';
import { generateJson, runAgent, type AgentTool } from '../llm';
import { attachRepo, upsertRepo } from '../repos/store';
import { capabilityTool } from '../research/capability';
import { LINE_LABEL } from '../research/lines';
import { buildNoteRows, claimKey, type Foundation } from '../research/notes';
import { MAX_FOUNDATIONS, passNoteCount, runTeam, type TeamDeps } from '../research/team';
import { classifyLicense } from '../repos/license';
import { readLog, readPageTool, webSearchTool, type ReadLog } from '../tools/exa';
import { findOpenSourceTool } from '../tools/github';
import type { ResearchNote, StageContext, StageFn } from '../types';

export { earlierNotes, MAX_FOUNDATIONS, notesOnlySchema, passNoteCount, researchSchema, type NotesOutput, type ResearchOutput } from '../research/team';
export type { Foundation } from '../research/notes';

const MAX_NOTES = 40;

/** The Exa tools for one run. Without a key there are none, and the run says so. */
export function defaultTools(ctx: StageContext, apiKey: string = config.exaApiKey): { tools: AgentTool[]; log: ReadLog } {
  const log = readLog(ctx);
  if (!apiKey) {
    ctx.log('EXA_API_KEY is not set: researching without the web, so every note will be a guess');
    return { tools: [], log };
  }
  return { tools: [webSearchTool(ctx, { log }), readPageTool(ctx, { log })], log };
}

/** The Exa tools for one research line, writing to that line's own read log. */
export function webToolsFor(ctx: StageContext, log: ReadLog, apiKey: string = config.exaApiKey): AgentTool[] {
  if (!apiKey) return [];
  return [webSearchTool(ctx, { log }), readPageTool(ctx, { log })];
}

/**
 * Write the notes of one single-agent pass (a repo study) in one transaction,
 * after the model work. A note is "sourced" only when its URL is in the run's
 * read log. Returns null when another attempt of this pass committed its notes
 * first; then nothing is written.
 */
export async function writePass(opts: {
  ctx: StageContext;
  notes: { kind: string; claim: string; source_url: string | null; source_title: string | null }[];
  earlier: Pick<ResearchNote, 'claim'>[];
  log: ReadLog;
  foundations?: Foundation[];
}): Promise<{ rows: ResearchNote[]; sourced: number; foundations: number } | null> {
  const { ctx, log } = opts;
  const { test, hypothesis } = ctx;
  const foundations = (opts.foundations ?? []).slice(0, MAX_FOUNDATIONS);
  const rows = buildNoteRows({ test, hypothesis, notes: opts.notes, seen: new Set(opts.earlier.map((n) => claimKey(n.claim))), log, maxNotes: MAX_NOTES, foundations });

  // If another attempt of this pass committed meanwhile, write nothing.
  const wrote = await tx(async () => {
    if ((await passNoteCount(test, hypothesis)) > 0) return false;
    for (const row of rows) await insert('research_notes', row);
    for (const f of foundations) {
      const repo = await upsertRepo(f.repo);
      await attachRepo(test.id, repo.id, 'foundation', f.reason);
    }
    return true;
  });
  if (!wrote) return null;
  const unread = rows.filter((r) => r.confidence === 'guess' && r.source_url).length;
  if (unread) ctx.log(`${unread} notes cite a page that was not read in this run; stored as guesses`);
  return { rows, sourced: rows.filter((r) => r.confidence === 'sourced').length, foundations: foundations.length };
}

export interface ResearchDeps extends TeamDeps {
  /** The Exa key. Empty: no web tools, and the run says so. */
  exaApiKey: string;
}

const defaults: ResearchDeps = {
  runAgent,
  generateJson,
  exaApiKey: config.exaApiKey,
  webTools: (ctx, log) => webToolsFor(ctx, log),
  openSource: (ctx, log) => findOpenSourceTool(ctx, { log, classify: classifyLicense }),
  capability: (ctx, log) => capabilityTool(ctx, log),
};

const money = (n: number) => `$${n.toFixed(2)}`;

export function makeResearch(overrides: Partial<ResearchDeps> = {}): StageFn {
  const deps: ResearchDeps = { ...defaults, ...overrides };
  if (!overrides.webTools) deps.webTools = (ctx, log) => webToolsFor(ctx, log, deps.exaApiKey);

  return async (ctx) => {
    const { hypothesis } = ctx;
    const next = hypothesis ? 'page' : 'hypothesize';
    const pass = hypothesis ? `hypothesis v${hypothesis.version}` : 'this idea';
    if (!overrides.webTools && !deps.exaApiKey) ctx.log('EXA_API_KEY is not set: researching without the web, so every note will be a guess');

    const r = await runTeam(ctx, deps);
    const brief = r.brief;

    if (!r.ran.length && r.briefExisted) {
      ctx.log('every line and the brief of this pass were already written; not researching again');
      return { next, summary: `Research for ${pass} was already written (${r.lines.length} lines and the brief); nothing was repeated.` };
    }

    const lineParts = r.lines.map((l) => `${LINE_LABEL[l.line]} ${l.status === 'skipped' ? 'skipped (no budget)' : `${l.notes_written} notes, ${l.sourced} sourced`}`);
    const total = r.lines.reduce((s, l) => s + l.notes_written, 0);
    const sourced = r.lines.reduce((s, l) => s + l.sourced, 0);
    const segments = brief?.segments.map((s) => `${s.name} (${s.strength}, ${s.sourced_evidence} sourced)`).join('; ');
    const facts = brief ? `${brief.facts.filter((f) => f.confidence === 'sourced').length} of ${brief.facts.length} facts sourced, ${brief.gaps.length} gaps, ${brief.contradictions.length} contradictions` : '';
    const built = r.foundations.length ? ` Open-source projects it could be built on: ${r.foundations.join(', ')}.` : '';
    const how = r.mode === 'legacy' ? 'Notes were already written; wrote the brief from them.' : `Research ${r.mode === 'team' ? 'team' : 'in one pass'}: ${lineParts.join('; ')} (${total} notes, ${sourced} sourced).`;
    return {
      next,
      summary: `${how} Brief: ${facts}. Candidate segments: ${segments}. Spent ${money(r.costUsd)} in this attempt.${built}`,
    };
  };
}

export const research = makeResearch();

