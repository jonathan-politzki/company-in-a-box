// The research brief: one model call over every line's notes for a pass, stating the facts,
// the gaps, the contradictions and two or three candidate customer segments, from which the
// hypothesis chooses its customer. Enforced in code after the model:
//   - every citation is a note id it was given; any other id is dropped;
//   - a fact is "sourced" only when a note it cites was read on a page, else it is a guess;
//   - a segment with no sourced note for it cannot be rated "strong".
// Stored once per pass (research_briefs is unique per test and pass).

import { z } from 'zod';
import { all, insertIfAbsent, newId, now, one } from '../core/db';
import type { ResearchNote } from '../core/types';
import { LINE_LABEL, type ResearchLine } from './lines';

const MAX_FACTS = 24;
const MAX_GAPS = 10;
const MAX_CONTRADICTIONS = 8;

const ids = z.array(z.string()).describe('Ids of the notes this rests on, e.g. ["n3","n7"].');

export const briefSchema = z.object({
  facts: z
    .array(z.object({ statement: z.string().min(1).describe('One checkable statement, drawn only from the notes it cites.'), notes: ids }))
    .describe('The facts of the world the notes establish, most important first: who sells what at what price, who has the pain, what changed, what exists to build on.'),
  gaps: z.array(z.string().min(1)).describe('What the lines looked for and could not establish, each one sentence.'),
  contradictions: z
    .array(z.object({ statement: z.string().min(1).describe('What disagrees with what, and which line said each.'), notes: ids }))
    .describe('Where lines or notes disagree. Empty when none do.'),
  segments: z
    .array(
      z.object({
        name: z.string().min(1).describe('A short name for the group, e.g. "Ops managers at 50-200 person logistics firms".'),
        who: z.string().min(1).describe('Job titles, kind and size of company.'),
        pain: z.string().min(1).describe('What hurts them, in their own words where the notes have them.'),
        evidence_for: ids.describe('Notes that show this group has the problem or pays for a fix.'),
        evidence_against: ids.describe('Notes that cut against this group: a crowded market for them, no sign of pain, hard to reach.'),
        how_to_reach: z.string().min(1).describe('How a cold email would find them: titles on profiles, company types. Say when it is unclear.'),
        alternatives_today: z.string().min(1).describe('What they use now, from the market-map notes.'),
        strength: z.enum(['strong', 'moderate', 'weak']).describe('How well the evidence supports this group.'),
      }),
    )
    .min(2, 'Give two or three candidate segments')
    .max(3, 'Give two or three candidate segments'),
  summary: z.string().min(1).describe('Three or four sentences: what the research establishes and what it does not.'),
});
export type BriefOutput = z.infer<typeof briefSchema>;

export interface BriefFact {
  statement: string;
  /** research_notes ids. */
  note_ids: string[];
  confidence: 'sourced' | 'guess';
}

/** A segment with its evidence as research_notes ids, and how many notes for it were read on a page (counted in code). */
export type BriefSegment = BriefOutput['segments'][number] & { sourced_evidence: number };

export interface BriefLine {
  line: ResearchLine;
  status: string;
  notes: number;
  sourced: number;
  cost_usd: number;
  stopped_reason: string | null;
}

/** brief_json of research_briefs. */
export interface ResearchBrief {
  summary: string;
  facts: BriefFact[];
  gaps: string[];
  contradictions: { statement: string; note_ids: string[] }[];
  segments: BriefSegment[];
  lines: BriefLine[];
  /** What the code changed in the model's brief, in plain words. */
  adjustments: string[];
}

interface BriefRow {
  id: string;
  pass_key: string;
  brief_json: string;
}

type NoteLike = Pick<ResearchNote, 'id' | 'kind' | 'claim' | 'confidence' | 'source_url'> & { line?: string | null };

/** Notes as the synthesis sees them: a short id to cite, the line that wrote it, the claim and whether it was read. */
export function notesForBrief(notes: NoteLike[]) {
  return notes.map((n, i) => ({
    id: `n${i + 1}`,
    line: n.line ? LINE_LABEL[n.line as ResearchLine] ?? n.line : 'earlier pass',
    kind: n.kind,
    claim: n.claim,
    confidence: n.confidence,
    source_url: n.source_url,
  }));
}

/** What the research-brief playbook is given. Also used by the evals. */
export function briefInput(opts: {
  idea: string;
  activeHypothesis?: { icp: { summary: string }; pain: string; offer: string } | null;
  notes: NoteLike[];
  lines: { line: ResearchLine; question: string; summary: string | null; status: string; stopped_reason?: string | null }[];
}) {
  const shown = notesForBrief(opts.notes);
  const h = opts.activeHypothesis;
  return {
    idea: opts.idea,
    active_hypothesis: h ? { customer: h.icp.summary, pain: h.pain, offer: h.offer } : null,
    lines: opts.lines.map((l) => ({ line: LINE_LABEL[l.line], question: l.question, status: l.status, summary: l.summary, stopped_early: l.stopped_reason ?? null })),
    notes: shown,
    note_counts: {
      total: shown.length,
      sourced: shown.filter((n) => n.confidence === 'sourced').length,
      by_line: Object.fromEntries([...new Set(shown.map((n) => n.line))].map((l) => [l, shown.filter((n) => n.line === l).length])),
    },
  };
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Apply the rules to the model's brief, turning the short ids back into note ids. */
export function cleanBrief(out: BriefOutput, notes: NoteLike[], lines: BriefLine[]): ResearchBrief {
  const byShort = new Map(notes.map((n, i) => [`n${i + 1}`, n]));
  const adjustments: string[] = [];
  let invented = 0;
  /** The notes a list of short ids names, each once. */
  const resolve = (list: string[]): NoteLike[] => {
    const found = new Map<string, NoteLike>();
    for (const raw of list) {
      const n = byShort.get(raw.trim().toLowerCase());
      if (n) found.set(n.id, n);
      else invented++;
    }
    return [...found.values()];
  };
  const idsOf = (list: string[]) => resolve(list).map((n) => n.id);

  const facts: BriefFact[] = out.facts.slice(0, MAX_FACTS).flatMap((f) => {
    const cited = resolve(f.notes);
    const statement = squash(f.statement);
    if (!statement) return [];
    const sourced = cited.some((n) => n.confidence === 'sourced');
    return [{ statement: sourced || /^guess:/i.test(statement) ? statement : `Guess: ${statement}`, note_ids: cited.map((n) => n.id), confidence: sourced ? 'sourced' : 'guess' }];
  });
  const contradictions = out.contradictions
    .slice(0, MAX_CONTRADICTIONS)
    .map((c) => ({ statement: squash(c.statement), note_ids: idsOf(c.notes) }))
    .filter((c) => c.statement);
  const segments = out.segments.slice(0, 3).map((s): BriefSegment => {
    const forNotes = resolve(s.evidence_for);
    const sourced = forNotes.filter((n) => n.confidence === 'sourced').length;
    let strength = s.strength;
    if (strength === 'strong' && sourced === 0) {
      adjustments.push(`segment "${squash(s.name)}" lowered from strong to weak: no sourced note supports it`);
      strength = 'weak';
    }
    return {
      name: squash(s.name),
      who: squash(s.who),
      pain: squash(s.pain),
      evidence_for: forNotes.map((n) => n.id),
      evidence_against: idsOf(s.evidence_against),
      how_to_reach: squash(s.how_to_reach),
      alternatives_today: squash(s.alternatives_today),
      strength,
      sourced_evidence: sourced,
    };
  });
  if (invented) adjustments.unshift(`${invented} cited note id${invented > 1 ? 's were' : ' was'} not among the notes and dropped`);
  return { summary: squash(out.summary), facts, gaps: out.gaps.slice(0, MAX_GAPS).map(squash).filter(Boolean), contradictions, segments, lines, adjustments };
}

export const passKeyOf = (hypothesis: { id: string } | null): string => hypothesis?.id ?? 'first';

/** The stored brief of a pass, parsed. */
export async function getBrief(testId: string, passKey: string): Promise<ResearchBrief | null> {
  const row = await one<BriefRow>('SELECT * FROM research_briefs WHERE test_id = ? AND pass_key = ?', testId, passKey);
  return row ? (JSON.parse(row.brief_json) as ResearchBrief) : null;
}

/** The newest brief of a test, parsed, or null. */
export async function latestBrief(testId: string): Promise<(ResearchBrief & { id: string; pass_key: string }) | null> {
  const row = await one<BriefRow>('SELECT * FROM research_briefs WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', testId);
  if (!row) return null;
  try {
    return { ...(JSON.parse(row.brief_json) as ResearchBrief), id: row.id, pass_key: row.pass_key };
  } catch {
    return null;
  }
}

/** Store the brief of a pass once. Returns false when another attempt stored one first. */
export async function storeBrief(opts: { testId: string; hypothesisId: string | null; passKey: string; brief: ResearchBrief; costUsd: number }): Promise<boolean> {
  return insertIfAbsent('research_briefs', {
    id: newId('rb'),
    test_id: opts.testId,
    hypothesis_id: opts.hypothesisId,
    pass_key: opts.passKey,
    brief_json: JSON.stringify(opts.brief),
    summary: opts.brief.summary.slice(0, 2000),
    cost_usd: opts.costUsd,
    created_at: now(),
  });
}

type PassNote = ResearchNote & { line: string | null };

/** The notes the synthesis of a pass reads: this pass's first (by line), then earlier ones, bounded. */
export async function notesForPass(testId: string, hypothesisId: string | null, limit = 90): Promise<PassNote[]> {
  const pass = await all<PassNote>(
    `SELECT * FROM research_notes WHERE test_id = ? AND hypothesis_id ${hypothesisId ? '= ?' : 'IS NULL'} ORDER BY line NULLS LAST, created_at, id`,
    testId,
    ...(hypothesisId ? [hypothesisId] : []),
  );
  if (pass.length >= limit || !hypothesisId) return pass.slice(0, limit);
  const earlier = await all<PassNote>(
    'SELECT * FROM research_notes WHERE test_id = ? AND (hypothesis_id IS NULL OR hypothesis_id <> ?) ORDER BY created_at DESC, id DESC LIMIT ?',
    testId,
    hypothesisId,
    limit - pass.length,
  );
  return [...pass, ...earlier.reverse()];
}
