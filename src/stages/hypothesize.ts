// Hypothesize: write the first hypothesis of a test. It names who the customer
// is, what hurts, what we would offer, and the numbers that would prove or
// kill it, before any outreach goes out.
//
// Safe to repeat: if the test already has an active hypothesis, an earlier
// attempt committed it and nothing is written. The database allows one active
// hypothesis per test, so two attempts at once cannot both write one.
//
// A 'repo' test sells something built on an open-source project its seller
// does not own. It uses the 'hypothesize-repo' playbook and is given the
// project's facts, so the offer is one that can honestly be made: hosting,
// managed operation, support, integration, or a product built on it.
//
// Either way the synthetic panel comes next.

import { z } from 'zod';
import { all, getActiveHypothesis, getTest, insert, newId, now, one, tx } from '../db';
import { generateJson } from '../llm';
import { learningsOfTest } from '../memory';
import { licenseRequirements } from '../repos/license';
import { repoFacts } from '../repos/store';
import type { HypothesisRow, Icp, Learning, PitchAngle, Repo, ResearchNote, StageFn } from '../types';

const MAX_NOTES = 60;
export const DEFAULT_LOCATIONS = ['United States'];

const list = z.array(z.string());
const criterion = (what: string) =>
  z
    .string()
    .min(10)
    .refine((s) => /\d/.test(s), `The ${what} criterion must state a number (a count or a rate), e.g. "at least 3 positive replies from 40 sent".`);

export const icpSchema = z.object({
  summary: z.string().min(1).describe('One sentence a person would say, e.g. "Heads of support at 50-500 person B2B SaaS companies".'),
  titles: list.min(1).describe('Job titles to search for.'),
  seniorities: list.describe('e.g. "director", "vp", "c_suite", "founder", "manager".'),
  industries: list,
  companySizes: list.describe('Employee ranges as "min,max", e.g. "51,200".'),
  locations: list.describe('Country names. Use ["United States"] unless the idea only works elsewhere.'),
  keywords: list,
});

export const anglesSchema = z
  .array(z.object({ name: z.string().min(1), pitch: z.string().min(1).describe('The claim this angle makes, in one or two sentences.') }))
  .min(2, 'Give 2 or 3 pitch angles')
  .max(3, 'Give 2 or 3 pitch angles')
  .refine(
    (angles) =>
      new Set(angles.map((a) => a.name.trim().toLowerCase())).size === angles.length &&
      new Set(angles.map((a) => a.pitch.trim().toLowerCase())).size === angles.length,
    'Each pitch angle must make a different claim',
  );

/** What the model writes for a hypothesis. Shared with the learn stage. */
export const hypothesisDraftSchema = z.object({
  icp: icpSchema,
  pain: z.string().min(1),
  offer: z.string().min(1),
  angles: anglesSchema,
  success_criteria: criterion('success'),
  kill_criteria: criterion('kill'),
  rationale: z.string().min(1).describe('Why this hypothesis; which notes it rests on and which parts are guesses.'),
});
export type HypothesisDraft = z.infer<typeof hypothesisDraftSchema>;

const cleanList = (items: string[]): string[] => [...new Set(items.map((s) => s.trim()).filter(Boolean))];

/** Tidy an ICP: trimmed lists, sizes as "min,max", and the default location when none is given. */
export function normalizeIcp(icp: Icp): Icp {
  const locations = cleanList(icp.locations);
  return {
    summary: icp.summary.trim(),
    titles: cleanList(icp.titles),
    seniorities: cleanList(icp.seniorities).map((s) => s.toLowerCase()),
    industries: cleanList(icp.industries),
    companySizes: cleanList(icp.companySizes)
      .map((s) => s.replace(/\s+/g, '').replace(/^(\d+)[-–](\d+)$/, '$1,$2'))
      .filter((s) => /^\d+,\d+$/.test(s)),
    locations: locations.length ? locations : [...DEFAULT_LOCATIONS],
    keywords: cleanList(icp.keywords),
  };
}

/**
 * Insert a hypothesis as the active one, as the next version. The caller must
 * already have retired the previous active hypothesis: a test never has two,
 * and the database refuses a second (idx_hyp_one_active).
 */
export async function insertHypothesis(opts: { testId: string; parentId: string | null; draft: HypothesisDraft }): Promise<HypothesisRow> {
  return tx(async () => {
    if (await getActiveHypothesis(opts.testId)) throw new Error('This test already has an active hypothesis');
    const last = Number((await one<{ v: number | null }>('SELECT MAX(version) AS v FROM hypotheses WHERE test_id = ?', opts.testId))?.v ?? 0);
    const angles: PitchAngle[] = opts.draft.angles.map((a) => ({ name: a.name.trim(), pitch: a.pitch.trim() }));
    return insert<HypothesisRow>('hypotheses', {
      id: newId('h'),
      test_id: opts.testId,
      parent_id: opts.parentId,
      version: last + 1,
      status: 'active',
      icp_json: JSON.stringify(normalizeIcp(opts.draft.icp)),
      pain: opts.draft.pain.trim(),
      offer: opts.draft.offer.trim(),
      angles_json: JSON.stringify(angles),
      success_criteria: opts.draft.success_criteria.trim(),
      kill_criteria: opts.draft.kill_criteria.trim(),
      rationale: opts.draft.rationale.trim(),
      created_at: now(),
    });
  });
}

/** Research notes as a playbook sees them: a short id to cite, the claim, and whether it was read on a page. */
export function notesForModel(notes: Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'>[]) {
  return notes.map((n, i) => ({ id: `n${i + 1}`, kind: n.kind, claim: n.claim, confidence: n.confidence, source_url: n.source_url }));
}

/** What the hypothesize playbook is given. Also used by the evals, so they judge what production sends. */
export function hypothesizeInput(opts: {
  idea: string;
  notes: Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'>[];
  learnings: Pick<Learning, 'topic' | 'text' | 'evidence'>[];
  earlier: Pick<HypothesisRow, 'version' | 'status' | 'icp_json' | 'pain' | 'offer'>[];
  /** A 'repo' test only: the open-source project the offer is built on. */
  project?: Repo;
}) {
  return {
    idea: opts.idea,
    ...(opts.project
      ? {
          project: {
            ...repoFacts(opts.project),
            what_the_licence_requires: licenseRequirements(opts.project.license_spdx),
            // A model's reading from the index, when there is one. Not a checked fact.
            already_sold_guess: opts.project.has_commercial_offering == null ? null : opts.project.has_commercial_offering === 1,
          },
        }
      : {}),
    research_notes: notesForModel(opts.notes),
    sourced_notes: opts.notes.filter((n) => n.confidence === 'sourced').length,
    learnings_from_this_test: opts.learnings.map((l) => ({ topic: l.topic, text: l.text, evidence: l.evidence })),
    hypotheses_already_tried: opts.earlier.map((h) => ({
      version: h.version,
      status: h.status,
      icp: (JSON.parse(h.icp_json) as Icp).summary,
      pain: h.pain,
      offer: h.offer,
    })),
  };
}

export interface HypothesizeDeps {
  generateJson: typeof generateJson;
}

const defaults: HypothesizeDeps = { generateJson };

export function makeHypothesize(overrides: Partial<HypothesizeDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx) => {
    const { test } = ctx;
    // The context may be older than the database (a retry after a crash): ask the database.
    const active = await getActiveHypothesis(test.id);
    if (active) {
      return { next: 'panel', summary: `Hypothesis v${active.version} is already active; nothing was written.` };
    }

    const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id LIMIT ?', test.id, MAX_NOTES);
    const earlier = await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version', test.id);
    const sourced = notes.filter((n) => n.confidence === 'sourced').length;

    let project: Repo | undefined;
    if (test.kind === 'repo') {
      const repoId = test.repo_id ?? (await getTest(test.id))?.repo_id;
      project = repoId ? await one<Repo>('SELECT * FROM repos WHERE id = ?', repoId) : undefined;
      if (!project) {
        return { next: 'hypothesize', summary: 'This repo test has no project, so no offer can be written for it.', pause: 'This repo test has no project attached. Conclude it and start one from a project in the index.' };
      }
      if (project.license_class === 'none') {
        return { next: 'hypothesize', summary: `${project.full_name} has no licence.`, pause: `${project.full_name} has no licence, so nothing built on it may be offered. Conclude this test.` };
      }
    }

    const draft = await deps.generateJson({
      ctx,
      playbook: project ? 'hypothesize-repo' : 'hypothesize',
      input: hypothesizeInput({ idea: test.idea, notes, learnings: await learningsOfTest(test.id), earlier, project }),
      schema: hypothesisDraftSchema,
      effort: 'high',
    });

    const parent = earlier.at(-1) ?? null;
    let row: HypothesisRow;
    try {
      row = await insertHypothesis({ testId: test.id, parentId: parent?.id ?? null, draft });
    } catch (err) {
      // Another attempt of this step committed its hypothesis while the model was working. Keep that one.
      const winner = await getActiveHypothesis(test.id);
      if (!winner) throw err;
      ctx.log(`hypothesis v${winner.version} was written by another attempt; this draft was discarded`);
      return { next: 'panel', summary: `Hypothesis v${winner.version} is already active; nothing was written.` };
    }
    const icp = JSON.parse(row.icp_json) as Icp;
    ctx.log(`hypothesis v${row.version}: ${icp.summary}`);
    return {
      next: 'panel',
      summary: `Hypothesis v${row.version}: ${icp.summary}. Pain: ${row.pain} Success: ${row.success_criteria} Kill: ${row.kill_criteria} (from ${notes.length} notes, ${sourced} sourced).`,
    };
  };
}

export const hypothesize = makeHypothesize();
