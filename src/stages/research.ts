// Research: know the world before choosing the customer. A pass is a team of focused lines
// (src/research/team.ts) and a brief with candidate customer segments, from which the
// hypothesis stage chooses. A note is "sourced" only when its URL is one the line's own tools
// returned text from in this run; everything else is stored as a guess.
//
// Safe to repeat: a finished line is not run again for the same pass, and the brief is
// written once per pass. A pass belongs to one hypothesis, or to none for the first pass.
// writePass and the schemas are also used by the repo study (src/repos/study.ts), a single agent.

import { config } from '../core/config';
import { tx } from '../core/db';
import { makeIntake, type IntakeFn } from '../market/intake';
import { generateJson, runAgent, type AgentTool } from '../model/llm';
import { classifyLicense } from '../repos/license';
import { capabilityTool } from '../research/capability';
import { LINE_LABEL } from '../research/lines';
import { buildNoteRows, claimKey, countRows, storeNotes, type Foundation } from '../research/notes';
import { MAX_FOUNDATIONS, passNoteCount, runTeam, type TeamDeps } from '../research/team';
import { readLog, readPageTool, webSearchTool, type ReadLog } from '../tools/exa';
import { findOpenSourceTool } from '../tools/github';
import type { ResearchNote, StageContext, StageFn } from '../core/types';

export { earlierNotes, notesOnlySchema, passNoteCount } from '../research/team';

const MAX_NOTES = 40;
const NO_EXA = 'EXA_API_KEY is not set: researching without the web, so every note will be a guess';

/** The Exa tools for one research line, writing to that line's own read log. */
const webToolsFor = (ctx: StageContext, log: ReadLog, apiKey: string): AgentTool[] =>
  apiKey ? [webSearchTool(ctx, { log }), readPageTool(ctx, { log })] : [];

/** The Exa tools for one run. Without a key there are none, and the run says so. */
export function defaultTools(ctx: StageContext, apiKey: string = config.exaApiKey): { tools: AgentTool[]; log: ReadLog } {
  const log = readLog(ctx);
  if (!apiKey) ctx.log(NO_EXA);
  return { tools: webToolsFor(ctx, log, apiKey), log };
}

/**
 * Write the notes of one single-agent pass (a repo study) in one transaction, after the
 * model work. Returns null, writing nothing, when another attempt of this pass committed first.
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
  const seen = new Set(opts.earlier.map((n) => claimKey(n.claim)));
  const rows = buildNoteRows({ test, hypothesis, notes: opts.notes, seen, log, maxNotes: MAX_NOTES, foundations });
  const wrote = await tx(async () => {
    if ((await passNoteCount(test, hypothesis)) > 0) return false;
    await storeNotes(test.id, rows, foundations);
    return true;
  });
  if (!wrote) return null;
  const { sourced, unread } = countRows(rows);
  if (unread) ctx.log(`${unread} notes cite a page that was not read in this run; stored as guesses`);
  return { rows, sourced, foundations: foundations.length };
}

export interface ResearchDeps extends TeamDeps {
  /** The Exa key. Empty: no web tools, and the run says so. */
  exaApiKey: string;
  /** Reads what a person dropped in (a long note, links) before the first pass. */
  intake: IntakeFn;
}

export function makeResearch(overrides: Partial<ResearchDeps> = {}): StageFn {
  const deps: ResearchDeps = {
    runAgent,
    generateJson,
    exaApiKey: config.exaApiKey,
    openSource: (ctx, log) => findOpenSourceTool(ctx, { log, classify: classifyLicense }),
    capability: capabilityTool,
    ...overrides,
    webTools: overrides.webTools ?? ((ctx, log) => webToolsFor(ctx, log, deps.exaApiKey)),
    intake: overrides.intake ?? ((ctx) => makeIntake({ generateJson: deps.generateJson, exaApiKey: deps.exaApiKey })(ctx)),
  };

  return async (ctx) => {
    const { hypothesis } = ctx;
    const next = hypothesis ? 'page' : 'hypothesize';
    const pass = hypothesis ? `hypothesis v${hypothesis.version}` : 'this idea';
    if (!overrides.webTools && !deps.exaApiKey) ctx.log(NO_EXA);

    // Before the first pass: read what was dropped in, so the team researches the idea and not a note.
    const read = hypothesis ? null : await deps.intake(ctx);
    if (read?.pause) return { next: 'research', summary: read.summary, pause: read.pause };
    const intro = read ? `${read.summary} ` : '';

    const r = await runTeam(ctx, deps);
    if (!r.ran.length && r.briefExisted) {
      ctx.log('every line and the brief of this pass were already written; not researching again');
      return { next, summary: `${intro}Research for ${pass} was already written (${r.lines.length} lines and the brief); nothing was repeated.` };
    }

    const { brief } = r;
    const lineParts = r.lines.map((l) => `${LINE_LABEL[l.line]} ${l.status === 'skipped' ? 'skipped (no budget)' : `${l.notes_written} notes, ${l.sourced} sourced`}`);
    const total = r.lines.reduce((s, l) => s + l.notes_written, 0);
    const sourced = r.lines.reduce((s, l) => s + l.sourced, 0);
    const segments = brief.segments.map((s) => `${s.name} (${s.strength}, ${s.sourced_evidence} sourced)`).join('; ');
    const facts = `${brief.facts.filter((f) => f.confidence === 'sourced').length} of ${brief.facts.length} facts sourced, ${brief.gaps.length} gaps, ${brief.contradictions.length} contradictions`;
    const built = r.foundations.length ? ` Open-source projects it could be built on: ${r.foundations.join(', ')}.` : '';
    const how =
      r.mode === 'legacy'
        ? 'Notes were already written; wrote the brief from them.'
        : `Research ${r.mode === 'team' ? 'team' : 'in one pass'}: ${lineParts.join('; ')} (${total} notes, ${sourced} sourced).`;
    return { next, summary: `${intro}${how} Brief: ${facts}. Candidate segments: ${segments}. Spent $${r.costUsd.toFixed(2)} in this attempt.${built}` };
  };
}

export const research = makeResearch();
