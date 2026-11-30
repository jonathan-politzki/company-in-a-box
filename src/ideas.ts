// Idea candidates: ideas that came from the market instead of from a person.
// A discovery test files the problems people described; the repo index files
// projects worth taking to market. A person starts a test from one.

import { all, getTest, insertIfAbsent, newId, now, one, run, tx, update } from './db';
import { createTest } from './engine';
import type { CandidateEvidence, IdeaCandidate, Test } from './types';

export interface NewCandidate {
  workspaceId?: string;
  source: 'discovery' | 'repo';
  sourceTestId?: string;
  repoId?: string;
  /** Names the candidate within its source: a problem slug within a discovery test, or the repo's full name. */
  dedupeKey: string;
  title: string;
  idea: string;
  evidence: CandidateEvidence[];
  /** 0-100: how strong the evidence is. */
  score?: number;
}

/**
 * File a candidate, or add to the one already filed under the same key:
 * new evidence is appended (by text) and the score is raised, never lowered.
 * Safe to call again with the same input.
 */
export async function fileCandidate(c: NewCandidate): Promise<IdeaCandidate> {
  const workspaceId = c.workspaceId ?? 'ws_default';
  const key = c.dedupeKey.trim().toLowerCase();
  if (!key) throw new Error('A candidate needs a dedupe key');
  return tx(async () => {
    const t = now();
    await insertIfAbsent('idea_candidates', {
      id: newId('c'),
      workspace_id: workspaceId,
      source: c.source,
      source_test_id: c.sourceTestId ?? null,
      repo_id: c.repoId ?? null,
      dedupe_key: key,
      title: c.title.slice(0, 200),
      idea: c.idea.slice(0, 4000),
      evidence_json: '[]',
      score: null,
      status: 'new',
      created_at: t,
      updated_at: t,
    });
    const row = (await one<IdeaCandidate>('SELECT * FROM idea_candidates WHERE workspace_id = ? AND source = ? AND dedupe_key = ? FOR UPDATE', workspaceId, c.source, key))!;
    const have = JSON.parse(row.evidence_json) as CandidateEvidence[];
    const seen = new Set(have.map((e) => e.text));
    const merged = [...have, ...c.evidence.filter((e) => e.text && !seen.has(e.text) && seen.add(e.text))].slice(0, 50);
    const score = c.score == null ? row.score : Math.max(row.score ?? 0, Math.min(100, Math.max(0, c.score)));
    await update('idea_candidates', row.id, { evidence_json: JSON.stringify(merged), score, updated_at: t });
    return (await one<IdeaCandidate>('SELECT * FROM idea_candidates WHERE id = ?', row.id))!;
  });
}

export const getCandidate = (id: string, workspaceId = 'ws_default') =>
  one<IdeaCandidate>('SELECT * FROM idea_candidates WHERE id = ? AND workspace_id = ?', id, workspaceId);

export function listCandidates(opts: { workspaceId?: string; status?: IdeaCandidate['status']; source?: IdeaCandidate['source']; limit?: number; offset?: number } = {}): Promise<IdeaCandidate[]> {
  return all<IdeaCandidate>(
    `SELECT * FROM idea_candidates WHERE workspace_id = ? AND (?::text IS NULL OR status = ?) AND (?::text IS NULL OR source = ?)
     ORDER BY score DESC NULLS LAST, created_at DESC LIMIT ? OFFSET ?`,
    opts.workspaceId ?? 'ws_default',
    opts.status ?? null,
    opts.status ?? null,
    opts.source ?? null,
    opts.source ?? null,
    Math.min(500, opts.limit ?? 100),
    opts.offset ?? 0,
  );
}

/**
 * Start a test from a candidate. A candidate starts one test; calling again
 * returns that test. A repo candidate becomes a 'repo' test for its project;
 * a discovery candidate becomes an ordinary idea test linked to its source.
 */
export async function startFromCandidate(id: string, opts: { workspaceId?: string; budgetUsd?: number; deskOnly?: boolean } = {}): Promise<Test> {
  const workspaceId = opts.workspaceId ?? 'ws_default';
  return tx(async () => {
    const c = await one<IdeaCandidate>('SELECT * FROM idea_candidates WHERE id = ? AND workspace_id = ? FOR UPDATE', id, workspaceId);
    if (!c) throw new Error(`No idea candidate ${id}`);
    if (c.test_id) return (await getTest(c.test_id))!;
    const test = await createTest(c.idea, {
      workspaceId,
      budgetUsd: opts.budgetUsd,
      deskOnly: opts.deskOnly,
      kind: c.source === 'repo' ? 'repo' : 'idea',
      repoId: c.repo_id ?? undefined,
      parentTestId: c.source_test_id ?? undefined,
      candidateId: c.id,
    });
    await update('idea_candidates', c.id, { status: 'started', test_id: test.id, updated_at: now() });
    if (c.repo_id) await run("UPDATE repos SET status = 'candidate' WHERE id = ? AND status != 'dismissed'", c.repo_id);
    return test;
  });
}

export async function dismissCandidate(id: string, workspaceId = 'ws_default'): Promise<void> {
  const n = await run("UPDATE idea_candidates SET status = 'dismissed', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'new'", now(), id, workspaceId);
  if (!n) throw new Error(`No new idea candidate ${id}`);
}
