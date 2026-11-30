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
// The customer is a conclusion from the research, never an assumption: when
// the research wrote a brief (src/research/brief.ts), the hypothesis must pick
// one of its candidate segments, and say in its rationale why that one beat
// each of the others. The choice is checked in code and written into the
// stored rationale. It is also given the portfolio brain's insights that
// matter to this test (src/research/insights.ts), each labelled with the tests
// it came from and whether it rests on real, desk or synthetic evidence.
//
// Either way the synthetic panel comes next.

import { z } from 'zod';
import { all, getActiveHypothesis, getTest, insert, newId, now, one, tx } from '../db';
import { generateJson } from '../llm';
import { learningsOfTest } from '../memory';
import { licenseRequirements } from '../repos/license';
import { repoFacts } from '../repos/store';
import { latestBrief, type ResearchBrief } from '../research/brief';
import { insightsForTest, type InsightForModel } from '../research/insights';
import type { HypothesisRow, Icp, Learning, PitchAngle, Repo, ResearchNote, StageFn } from '../types';

/** The newest notes are kept when there are more: a brief cites the notes of its own pass. */
const MAX_NOTES = 120;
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

type BriefLike = Pick<ResearchBrief, 'summary' | 'facts' | 'gaps' | 'contradictions' | 'segments'>;

/** The brief as the hypothesize playbook sees it: segments as s1..s3, and every note id turned into the short id of the notes it was given. */
export function briefForModel(brief: BriefLike, notes: { id?: string }[]) {
  const short = new Map(notes.map((n, i) => [n.id ?? `#${i}`, `n${i + 1}`]));
  const cite = (ids: string[]) => ids.map((id) => short.get(id)).filter((x): x is string => !!x);
  return {
    summary: brief.summary,
    facts: brief.facts.map((f) => ({ statement: f.statement, confidence: f.confidence, notes: cite(f.note_ids) })),
    gaps: brief.gaps,
    contradictions: brief.contradictions.map((c) => ({ statement: c.statement, notes: cite(c.note_ids) })),
    candidate_segments: brief.segments.map((s, i) => ({
      id: `s${i + 1}`,
      name: s.name,
      who: s.who,
      pain: s.pain,
      evidence_for: cite(s.evidence_for),
      evidence_against: cite(s.evidence_against),
      sourced_notes_for_it: s.sourced_evidence,
      how_to_reach: s.how_to_reach,
      alternatives_today: s.alternatives_today,
      strength: s.strength,
    })),
  };
}

/**
 * The hypothesis schema for a test whose research wrote a brief: the draft
 * plus the segment it chose and, for every other segment, why not. Without a
 * brief it is the plain draft schema.
 */
export function hypothesizeSchemaFor(segmentIds: string[]) {
  if (!segmentIds.length) return hypothesisDraftSchema;
  const ids = segmentIds.map((s) => s.toLowerCase());
  return hypothesisDraftSchema
    .extend({
      segment_choice: z
        .object({
          chosen: z.string().min(1).describe(`The id of the candidate segment the icp is drawn from: one of ${segmentIds.join(', ')}.`),
          why_this_one: z.string().min(1).describe('Why this segment, citing the notes (n ids) that carry it.'),
          alternatives: z
            .array(z.object({ segment: z.string().min(1).describe('The id of another candidate segment.'), why_not: z.string().min(1).describe('Why not this one, citing notes.') }))
            .describe('Every other candidate segment, each with why it was not chosen.'),
        })
        .describe('Which candidate segment of the research brief the customer comes from, and why it beat the others.'),
    })
    .superRefine((d, issue) => {
      const chosen = d.segment_choice.chosen.trim().toLowerCase();
      if (!ids.includes(chosen)) issue.addIssue({ code: z.ZodIssueCode.custom, path: ['segment_choice', 'chosen'], message: `Choose one of the candidate segments: ${segmentIds.join(', ')}.` });
      const named = new Set(d.segment_choice.alternatives.map((a) => a.segment.trim().toLowerCase()));
      const missing = ids.filter((id) => id !== chosen && !named.has(id));
      if (missing.length) issue.addIssue({ code: z.ZodIssueCode.custom, path: ['segment_choice', 'alternatives'], message: `Say why not for every other segment; missing: ${missing.join(', ')}.` });
    });
}

export interface SegmentChoice {
  chosen: string;
  why_this_one: string;
  alternatives: { segment: string; why_not: string }[];
}

/** The sentence the stored rationale ends with: the segment chosen from the brief and why each other one was not. Written by code. */
export function segmentRationale(choice: SegmentChoice, brief: Pick<ResearchBrief, 'segments'>): string {
  const byId = new Map(brief.segments.map((s, i) => [`s${i + 1}`, s]));
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  const chosen = byId.get(choice.chosen.trim().toLowerCase());
  if (!chosen) return '';
  const others = choice.alternatives
    .map((a) => ({ seg: byId.get(a.segment.trim().toLowerCase()), why: a.why_not }))
    .filter((a) => a.seg && a.seg !== chosen)
    .map((a) => `"${a.seg!.name}" (${a.seg!.strength}, ${a.seg!.sourced_evidence} sourced): ${squash(a.why)}`);
  return `Customer chosen from the research brief: "${chosen.name}" (${chosen.strength}, ${chosen.sourced_evidence} sourced notes), because ${squash(choice.why_this_one)}.${others.length ? ` Not chosen: ${others.join('; ')}.` : ''}`;
}

/** What the hypothesize playbook is given. Also used by the evals, so they judge what production sends. */
export function hypothesizeInput(opts: {
  idea: string;
  /** With their ids when a brief is given, so its citations can be shown as n1, n2, ... */
  notes: (Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'> & { id?: string })[];
  learnings: Pick<Learning, 'topic' | 'text' | 'evidence'>[];
  earlier: Pick<HypothesisRow, 'version' | 'status' | 'icp_json' | 'pain' | 'offer'>[];
  /** A 'repo' test only: the open-source project the offer is built on. */
  project?: Repo;
  /** The research brief of the newest pass, when research wrote one. Its note ids must be among `notes`. */
  brief?: BriefLike | null;
  /** What the portfolio brain found that matters to this test. */
  insights?: InsightForModel[];
}) {
  return {
    idea: opts.idea,
    ...(opts.brief ? { research_brief: briefForModel(opts.brief, opts.notes) } : {}),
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
    ...(opts.insights?.length ? { portfolio_insights: opts.insights } : {}),
  };
}

export interface HypothesizeDeps {
  generateJson: typeof generateJson;
  insightsForTest: typeof insightsForTest;
}

const defaults: HypothesizeDeps = { generateJson, insightsForTest };

export function makeHypothesize(overrides: Partial<HypothesizeDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx) => {
    const { test } = ctx;
    // The context may be older than the database (a retry after a crash): ask the database.
    const active = await getActiveHypothesis(test.id);
    if (active) {
      return { next: 'panel', summary: `Hypothesis v${active.version} is already active; nothing was written.` };
    }

    const notes = (await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', test.id, MAX_NOTES)).reverse();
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

    // The brief of the newest pass, with the segments the customer must come from.
    const brief = project ? null : await latestBrief(test.id);
    const segmentIds = brief?.segments.map((_, i) => `s${i + 1}`) ?? [];
    const insights = await deps.insightsForTest(test);
    const out = (await deps.generateJson({
      ctx,
      playbook: project ? 'hypothesize-repo' : 'hypothesize',
      input: hypothesizeInput({ idea: test.idea, notes, learnings: await learningsOfTest(test.id), earlier, project, brief, insights }),
      schema: hypothesizeSchemaFor(segmentIds) as typeof hypothesisDraftSchema,
      effort: 'high',
    })) as HypothesisDraft & { segment_choice?: SegmentChoice };
    const { segment_choice: choice, ...rest } = out;
    const why = choice && brief ? segmentRationale(choice, brief) : '';
    const draft: HypothesisDraft = why ? { ...rest, rationale: `${rest.rationale.trim()} ${why}` } : rest;
    if (why) ctx.log(why.slice(0, 400));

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
      summary: `Hypothesis v${row.version}: ${icp.summary}. Pain: ${row.pain} Success: ${row.success_criteria} Kill: ${row.kill_criteria} (from ${notes.length} notes, ${sourced} sourced${brief ? `; segment ${choice?.chosen ?? '?'} of ${brief.segments.length} in the research brief` : ''}${insights.length ? `; ${insights.length} portfolio insights` : ''}).`,
    };
  };
}

export const hypothesize = makeHypothesize();
