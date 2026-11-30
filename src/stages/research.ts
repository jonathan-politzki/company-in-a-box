// Research: read the space around the idea and write research_notes.
// A note counts as "sourced" only when its URL is one the tools actually
// returned text from in this run. Everything else is stored as a guess.
//
// Safe to repeat: a pass belongs to one hypothesis (or to none, for the first
// pass), and its notes are written in one transaction after the model work. If
// notes for this pass already exist, an earlier attempt committed them and the
// stage does nothing more.
//
// The agent also looks for open-source projects the product could be built on
// (find_open_source, a read-only GitHub search). Up to three are stored in the
// index, attached to the test as 'foundation', and written as technology notes.

import { z } from 'zod';
import { config } from '../config';
import { all, count, insert, newId, tx } from '../db';
import { runAgent, type AgentTool } from '../llm';
import { attachRepo, upsertRepo } from '../repos/store';
import { classifyLicense } from '../repos/license';
import { normalizeUrl, readLog, readPageTool, webSearchTool, type ReadLog } from '../tools/exa';
import { findOpenSourceTool, type FindOpenSourceTool, type GithubRepo } from '../tools/github';
import type { Hypothesis, NoteKind, ResearchNote, StageContext, StageFn, Test } from '../types';

const MAX_NOTES = 40;
const MAX_EARLIER_NOTES = 30;
export const MAX_FOUNDATIONS = 3;

const notesSchema = {
  notes: z
    .array(
      z.object({
        kind: z.enum(['competitor', 'trend', 'pain', 'technology', 'buyer', 'other']),
        claim: z.string().min(1).describe('One specific, checkable statement.'),
        source_url: z.string().nullable().describe('The page this claim was read on, exactly as the tool gave it. null for a guess.'),
        source_title: z.string().nullable(),
      }),
    )
    .min(1),
  summary: z.string().min(1).describe('Two or three sentences on what the research found and what it could not find.'),
};

/** What a research pass returns when there is no project to look for (a repo test's study). */
export const notesOnlySchema = z.object({ ...notesSchema });
export type NotesOutput = z.infer<typeof notesOnlySchema>;

export const researchSchema = z.object({
  ...notesSchema,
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

export interface ResearchDeps {
  runAgent: typeof runAgent;
  /** The tools for one run, and the log they write the URLs they read to. */
  tools(ctx: StageContext): { tools: AgentTool[]; log: ReadLog };
  /** The GitHub search tool for one run, writing to the same log. null: the run does not look for projects. */
  openSource(ctx: StageContext, log: ReadLog): FindOpenSourceTool | null;
  maxTurns: number;
  /** Stop searching once the test has less than this left, so later stages can still run. */
  minBudgetUsd: number;
}

/** The Exa tools for one run. Without a key there are none, and the run says so. */
export function defaultTools(ctx: StageContext, apiKey: string = config.exaApiKey): { tools: AgentTool[]; log: ReadLog } {
  const log = readLog(ctx);
  if (!apiKey) {
    ctx.log('EXA_API_KEY is not set: researching without the web, so every note will be a guess');
    return { tools: [], log };
  }
  return { tools: [webSearchTool(ctx, { log }), readPageTool(ctx, { log })], log };
}

const defaults: ResearchDeps = {
  runAgent,
  tools: (ctx) => defaultTools(ctx),
  openSource: (ctx, log) => findOpenSourceTool(ctx, { log, classify: classifyLicense }),
  maxTurns: 10,
  minBudgetUsd: 1,
};

/** How many notes this pass has written: those for this hypothesis, or for none on the first pass. */
export const passNoteCount = (test: Pick<Test, 'id'>, hypothesis: Pick<Hypothesis, 'id'> | null): Promise<number> =>
  hypothesis
    ? count('SELECT COUNT(*)::int AS n FROM research_notes WHERE test_id = ? AND hypothesis_id = ?', test.id, hypothesis.id)
    : count('SELECT COUNT(*)::int AS n FROM research_notes WHERE test_id = ? AND hypothesis_id IS NULL', test.id);

export const earlierNotes = (testId: string): Promise<ResearchNote[]> =>
  all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', testId, MAX_EARLIER_NOTES);

/** A project the product could be built on, with the facts GitHub gave for it in this run. */
export interface Foundation {
  repo: GithubRepo;
  reason: string;
}

/**
 * Write the notes of one pass in one transaction, after the model work.
 * A note is "sourced" only when its URL is in the run's read log. Returns null
 * when another attempt of this pass committed its notes first; then nothing is written.
 */
export async function writePass(opts: {
  ctx: StageContext;
  notes: NotesOutput['notes'];
  earlier: Pick<ResearchNote, 'claim'>[];
  log: ReadLog;
  foundations?: Foundation[];
}): Promise<{ rows: ResearchNote[]; sourced: number; foundations: number } | null> {
  const { ctx, log } = opts;
  const { test, hypothesis } = ctx;
  const foundations = (opts.foundations ?? []).slice(0, MAX_FOUNDATIONS);
  const seen = new Set(opts.earlier.map((n) => n.claim.trim().toLowerCase()));
  const rows: ResearchNote[] = [];
  const at = Date.now();
  const add = (kind: NoteKind, text: string, sourceUrl: string | null, title: string | null) => {
    const claim = text.trim();
    const key = claim.toLowerCase();
    if (!claim || seen.has(key) || rows.length >= MAX_NOTES + foundations.length) return;
    seen.add(key);
    const url = sourceUrl?.trim() || null;
    const read = url ? log.get(normalizeUrl(url)) : undefined;
    rows.push({
      id: newId('n'),
      test_id: test.id,
      hypothesis_id: hypothesis?.id ?? null,
      kind,
      claim,
      source_url: url,
      source_title: title?.trim() || read?.title || null,
      confidence: read ? 'sourced' : 'guess',
      // One millisecond apart, so the notes keep the order the model gave them.
      created_at: new Date(at + rows.length).toISOString(),
    });
  };
  for (const note of opts.notes.slice(0, MAX_NOTES * 2)) {
    if (rows.length >= MAX_NOTES) break;
    add(note.kind as NoteKind, note.claim, note.source_url, note.source_title);
  }
  // The facts in a foundation note are GitHub's, as the tool returned them; only the reason is the model's.
  for (const f of foundations) {
    const r = f.repo;
    const licence = r.licenseSpdx ? `${r.licenseSpdx} licence, class ${classifyLicense(r.licenseSpdx)}` : 'no licence, class none: it may not be used without the owner\'s permission';
    add('technology', `Could be built on the open-source project ${r.fullName} (${r.stars} GitHub stars; ${licence}). ${f.reason.trim()}`, r.url, `${r.fullName} on GitHub`);
  }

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

export function makeResearch(overrides: Partial<ResearchDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx) => {
    const { test, hypothesis } = ctx;
    const next = hypothesis ? 'page' : 'hypothesize';

    const already = await passNoteCount(test, hypothesis);
    if (already > 0) {
      ctx.log(`this pass already wrote ${already} notes; not researching again`);
      return { next, summary: `Research for ${hypothesis ? `hypothesis v${hypothesis.version}` : 'this idea'} was already written (${already} notes); nothing was repeated.` };
    }

    const earlier = await earlierNotes(test.id);
    const { tools: webTools, log } = deps.tools(ctx);
    const openSource = deps.openSource(ctx, log);
    const tools = openSource ? [...webTools, openSource.tool] : webTools;

    const out = await deps.runAgent({
      ctx,
      playbook: 'research',
      input: {
        idea: test.idea,
        // Set after a pivot: the research is then about this customer and pain, not the idea at large.
        active_hypothesis: hypothesis
          ? { icp: hypothesis.icp, pain: hypothesis.pain, offer: hypothesis.offer, rationale: hypothesis.rationale }
          : null,
        notes_already_written: earlier.map((n) => ({ kind: n.kind, claim: n.claim, confidence: n.confidence })),
        web_tools_available: webTools.length > 0,
        open_source_search_available: !!openSource,
        tool_turns_available: tools.length > 0 ? deps.maxTurns : 0,
      },
      tools,
      schema: researchSchema,
      maxTurns: deps.maxTurns,
      minBudgetUsd: deps.minBudgetUsd,
    });

    // A foundation counts only when find_open_source returned it in this run: its facts are then GitHub's, not the model's.
    const foundations: Foundation[] = [];
    for (const f of out.foundations ?? []) {
      const key = f.full_name.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').toLowerCase();
      const repo = openSource?.found.get(key);
      if (!repo) {
        ctx.log(`foundation ${f.full_name.slice(0, 100)} was not returned by find_open_source in this run; left out`);
        continue;
      }
      if (foundations.length < MAX_FOUNDATIONS && !foundations.some((x) => x.repo.fullName === repo.fullName)) foundations.push({ repo, reason: f.reason });
    }

    const written = await writePass({ ctx, notes: out.notes, earlier, log, foundations });
    if (!written) {
      ctx.log('another attempt of this pass wrote its notes first; these were discarded');
      return { next, summary: 'Research for this step was already written by an earlier attempt; nothing was repeated.' };
    }

    const { rows, sourced } = written;
    const built = foundations.length
      ? ` Open-source projects it could be built on: ${foundations.map((f) => `${f.repo.fullName} (${classifyLicense(f.repo.licenseSpdx)})`).join(', ')}.`
      : '';
    return {
      next,
      summary: `Wrote ${rows.length} research notes: ${sourced} sourced from ${log.size} pages read, ${rows.length - sourced} guesses. ${out.summary}${built}`,
    };
  };
}

export const research = makeResearch();
