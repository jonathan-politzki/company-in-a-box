// Turning what a research agent wrote into research_notes rows.
//
// A note is "sourced" only when its URL is in the read log of the agent that
// wrote it: a page whose text a tool returned to that agent in this run.
// Everything else is stored as a guess. A claim already held for the test is
// not stored again.

import { newId } from '../db';
import { classifyLicense } from '../repos/license';
import { normalizeUrl, type ReadLog } from '../tools/exa';
import type { GithubRepo } from '../tools/github';
import type { Hypothesis, NoteKind, ResearchNote, Test } from '../types';
import type { ResearchLine } from './lines';

export interface DraftNote {
  kind: string;
  claim: string;
  source_url: string | null;
  source_title: string | null;
}

/** A project the product could be built on, with the facts GitHub gave for it in this run. */
export interface Foundation {
  repo: GithubRepo;
  reason: string;
}

export type NoteRow = ResearchNote & { line?: ResearchLine | null };

const KINDS = new Set<NoteKind>(['competitor', 'trend', 'pain', 'technology', 'buyer', 'other']);

export const claimKey = (claim: string): string => claim.trim().toLowerCase();

/** The note Pivot writes for a foundation. The facts are GitHub's, as the tool returned them; only the reason is the model's. */
export function foundationClaim(f: Foundation): string {
  const r = f.repo;
  const licence = r.licenseSpdx ? `${r.licenseSpdx} licence, class ${classifyLicense(r.licenseSpdx)}` : "no licence, class none: it may not be used without the owner's permission";
  return `Could be built on the open-source project ${r.fullName} (${r.stars} GitHub stars; ${licence}). ${f.reason.trim()}`;
}

export function buildNoteRows(opts: {
  test: Pick<Test, 'id'>;
  hypothesis: Pick<Hypothesis, 'id'> | null;
  notes: DraftNote[];
  /** Claims the test already holds (lower case, trimmed), and those written by other lines in this run. */
  seen: Set<string>;
  log: ReadLog;
  maxNotes: number;
  foundations?: Foundation[];
  /** The research line, when the notes come from a team line. Left out for a single pass. */
  line?: ResearchLine;
  /** Base time for created_at; notes are one millisecond apart so they keep the model's order. */
  at?: number;
}): NoteRow[] {
  const { log } = opts;
  const foundations = opts.foundations ?? [];
  const rows: NoteRow[] = [];
  const at = opts.at ?? Date.now();
  const add = (kind: NoteKind, text: string, sourceUrl: string | null, title: string | null) => {
    const claim = text.trim();
    const key = claimKey(claim);
    if (!claim || opts.seen.has(key) || rows.length >= opts.maxNotes + foundations.length) return;
    opts.seen.add(key);
    const url = sourceUrl?.trim() || null;
    const read = url ? log.get(normalizeUrl(url)) : undefined;
    rows.push({
      id: newId('n'),
      test_id: opts.test.id,
      hypothesis_id: opts.hypothesis?.id ?? null,
      kind,
      claim,
      source_url: url,
      source_title: title?.trim() || read?.title || null,
      confidence: read ? 'sourced' : 'guess',
      created_at: new Date(at + rows.length).toISOString(),
      ...(opts.line ? { line: opts.line } : {}),
    });
  };
  for (const note of opts.notes.slice(0, opts.maxNotes * 2)) {
    if (rows.length >= opts.maxNotes) break;
    add(KINDS.has(note.kind as NoteKind) ? (note.kind as NoteKind) : 'other', note.claim, note.source_url, note.source_title);
  }
  for (const f of foundations) add('technology', foundationClaim(f), f.repo.url, `${f.repo.fullName} on GitHub`);
  return rows;
}
