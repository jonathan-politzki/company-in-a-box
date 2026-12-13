// Hypothesize: write the first hypothesis of a test: who the customer is, what hurts, what
// we would offer, and the numbers that would prove or kill it. The synthetic panel comes next.
//
// The customer is a conclusion from the research: with a research brief, the hypothesis must
// pick one of its candidate segments and say why that one beat each of the others; the choice
// is checked in code and written into the stored rationale. The portfolio brain's insights
// for this test are given too, each labelled with its tests and kind of evidence.
//
// A 'repo' test sells something built on an open-source project its seller does not own: it
// uses the 'hypothesize-repo' playbook and the project's facts, so the offer is one that can
// honestly be made (hosting, managed operation, support, integration, a product built on it).
//
// Safe to repeat: with an active hypothesis, an earlier attempt committed it and nothing is
// written. The database allows one active hypothesis per test.

import { fromTheOwner } from '../market/intake';
import { z } from 'zod';
import { all, getActiveHypothesis, getTest, insert, newId, now, one, tx } from '../core/db';
import { generateJson } from '../model/llm';
import { learningsOfTest } from '../model/memory';
import { licenseRequirements } from '../repos/license';
import { repoFacts } from '../repos/store';
import { latestBrief, type ResearchBrief } from '../research/brief';
import { insightsForTest, type InsightForModel } from '../research/insights';
import type { Hypothesis, HypothesisRow, Icp, Learning, PitchAngle, Repo, ResearchNote, StageFn, Test } from '../core/types';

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

const distinct = (xs: string[]) => new Set(xs.map((x) => x.trim().toLowerCase())).size === xs.length;

export const anglesSchema = z
  .array(z.object({ name: z.string().min(1), pitch: z.string().min(1).describe('The claim this angle makes, in one or two sentences.') }))
  .min(2, 'Give 2 or 3 pitch angles')
  .max(3, 'Give 2 or 3 pitch angles')
  .refine((angles) => distinct(angles.map((a) => a.name)) && distinct(angles.map((a) => a.pitch)), 'Each pitch angle must make a different claim');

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
 * Insert a hypothesis as the active one, as the next version. The caller must already have
 * retired the previous active one: the database refuses a second (idx_hyp_one_active).
 */
export async function insertHypothesis(opts: { testId: string; parentId: string | null; draft: HypothesisDraft }): Promise<HypothesisRow> {
  const d = opts.draft;
  return tx(async () => {
    if (await getActiveHypothesis(opts.testId)) throw new Error('This test already has an active hypothesis');
    const last = Number((await one<{ v: number | null }>('SELECT MAX(version) AS v FROM hypotheses WHERE test_id = ?', opts.testId))?.v ?? 0);
    const angles: PitchAngle[] = d.angles.map((a) => ({ name: a.name.trim(), pitch: a.pitch.trim() }));
    return insert<HypothesisRow>('hypotheses', {
      id: newId('h'),
      test_id: opts.testId,
      parent_id: opts.parentId,
      version: last + 1,
      status: 'active',
      icp_json: JSON.stringify(normalizeIcp(d.icp)),
      pain: d.pain.trim(),
      offer: d.offer.trim(),
      angles_json: JSON.stringify(angles),
      success_criteria: d.success_criteria.trim(),
      kill_criteria: d.kill_criteria.trim(),
      rationale: d.rationale.trim(),
      created_at: now(),
    });
  });
}

/** The open-source project of a 'repo' test. The context may be older than the database, so the test row is read when it has none. */
export async function projectOf(test: Pick<Test, 'id' | 'repo_id'>): Promise<Repo | undefined> {
  const repoId = test.repo_id ?? (await getTest(test.id))?.repo_id;
  return repoId ? one<Repo>('SELECT * FROM repos WHERE id = ?', repoId) : undefined;
}

/** A hypothesis as the screen and learn playbooks see it. */
export const hypothesisForModel = (h: Pick<Hypothesis, 'version' | 'icp' | 'pain' | 'offer' | 'angles' | 'success_criteria' | 'kill_criteria' | 'rationale'>) => ({
  version: h.version, icp: h.icp, pain: h.pain, offer: h.offer, angles: h.angles, success_criteria: h.success_criteria, kill_criteria: h.kill_criteria, rationale: h.rationale,
});

/** Earlier hypotheses as a playbook sees them: what was tried and what became of it. */
export const triedForModel = (earlier: Pick<HypothesisRow, 'version' | 'status' | 'icp_json' | 'pain' | 'offer'>[]) =>
  earlier.map((h) => ({ version: h.version, status: h.status, icp: (JSON.parse(h.icp_json) as Icp).summary, pain: h.pain, offer: h.offer }));

/** Research notes as a playbook sees them: a short id to cite, the claim, and whether it was read on a page. */
export function notesForModel(notes: Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'>[]) {
  return notes.map((n, i) => ({ id: `n${i + 1}`, kind: n.kind, claim: n.claim, confidence: n.confidence, source_url: n.source_url }));
}

type BriefLike = Pick<ResearchBrief, 'summary' | 'facts' | 'gaps' | 'contradictions' | 'segments'>;

/** The brief as the hypothesize playbook sees it: segments as s1..s3, and every note id as the short id of the notes it was given. */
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

/** The schema for a test whose research wrote a brief: the draft plus the segment chosen and why not each other one. */
export function hypothesizeSchemaFor(segmentIds: string[]) {
  if (!segmentIds.length) return hypothesisDraftSchema;
  const ids = segmentIds.map((s) => s.toLowerCase());
  const segment = z.string().min(1);
  return hypothesisDraftSchema
    .extend({
      segment_choice: z
        .object({
          chosen: segment.describe(`The id of the candidate segment the icp is drawn from: one of ${segmentIds.join(', ')}.`),
          why_this_one: z.string().min(1).describe('Why this segment, citing the notes (n ids) that carry it.'),
          alternatives: z
            .array(z.object({ segment: segment.describe('The id of another candidate segment.'), why_not: z.string().min(1).describe('Why not this one, citing notes.') }))
            .describe('Every other candidate segment, each with why it was not chosen.'),
        })
        .describe('Which candidate segment of the research brief the customer comes from, and why it beat the others.'),
    })
    .superRefine((d, issue) => {
      const chosen = d.segment_choice.chosen.trim().toLowerCase();
      const custom = (field: string, message: string) => issue.addIssue({ code: z.ZodIssueCode.custom, path: ['segment_choice', field], message });
      if (!ids.includes(chosen)) custom('chosen', `Choose one of the candidate segments: ${segmentIds.join(', ')}.`);
      const named = new Set(d.segment_choice.alternatives.map((a) => a.segment.trim().toLowerCase()));
      const missing = ids.filter((id) => id !== chosen && !named.has(id));
      if (missing.length) custom('alternatives', `Say why not for every other segment; missing: ${missing.join(', ')}.`);
    });
}

export interface SegmentChoice {
  chosen: string;
  why_this_one: string;
  alternatives: { segment: string; why_not: string }[];
}

/** The sentence, written by code, that the stored rationale ends with: the segment chosen and why each other one was not. */
export function segmentRationale(choice: SegmentChoice, brief: Pick<ResearchBrief, 'segments'>): string {
  const byId = new Map(brief.segments.map((s, i) => [`s${i + 1}`, s]));
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  const chosen = byId.get(choice.chosen.trim().toLowerCase());
  if (!chosen) return '';
  const others = choice.alternatives.flatMap((a) => {
    const seg = byId.get(a.segment.trim().toLowerCase());
    return seg && seg !== chosen ? [`"${seg.name}" (${seg.strength}, ${seg.sourced_evidence} sourced): ${squash(a.why_not)}`] : [];
  });
  return `Customer chosen from the research brief: "${chosen.name}" (${chosen.strength}, ${chosen.sourced_evidence} sourced notes), because ${squash(choice.why_this_one)}.${others.length ? ` Not chosen: ${others.join('; ')}.` : ''}`;
}

/** The memo to reshape to: that of the hypothesis just retired, when it said reshape. Read from the table, since the memo module reads this one. */
async function reshapeFor(testId: string, earlier: Pick<HypothesisRow, 'id' | 'status'>[]) {
  const last = earlier[earlier.length - 1];
  if (!last || last.status !== 'pivoted') return null;
  const row = await one<{ memo_json: string }>("SELECT memo_json FROM memos WHERE test_id = ? AND hypothesis_id = ? AND kind = 'desk'", testId, last.id);
  if (!row) return null;
  try {
    const m = JSON.parse(row.memo_json);
    return m?.recommendation === 'reshape' ? { headline: m.headline, why: m.why, strongest_version: m.strongest_version, next_step: m.next_step } : null;
  } catch {
    return null;
  }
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
  /** The research brief of the newest pass. Its note ids must be among `notes`. */
  brief?: BriefLike | null;
  /** What the portfolio brain found that matters to this test. */
  insights?: InsightForModel[];
  /** Set when the idea came with a long note or links (fromTheOwner in src/market/intake.ts). */
  fromOwner?: ReturnType<typeof fromTheOwner>;
  /** Set when a person took the memo's advice to reshape: what the memo of the hypothesis before said. */
  reshape?: { headline: string; why: string; strongest_version: { customer: string; offer: string; why_this_one: string }; next_step: { do: string } } | null;
}) {
  const p = opts.project;
  return {
    idea: opts.idea,
    ...(opts.fromOwner ? { from_the_owner: opts.fromOwner } : {}),
    ...(opts.reshape
      ? {
          reshape_to: {
            what_this_is: 'The decision memo on the last hypothesis recommended reshaping the idea, and the owner agreed. Write the hypothesis for this version.',
            the_memo_said: opts.reshape.headline,
            why: opts.reshape.why,
            customer: opts.reshape.strongest_version.customer,
            offer: opts.reshape.strongest_version.offer,
            why_this_version: opts.reshape.strongest_version.why_this_one,
            the_next_step_it_proposed: opts.reshape.next_step.do,
          },
        }
      : {}),
    ...(opts.brief ? { research_brief: briefForModel(opts.brief, opts.notes) } : {}),
    ...(p && {
      project: {
        ...repoFacts(p),
        what_the_licence_requires: licenseRequirements(p.license_spdx),
        // A model's reading from the index, when there is one. Not a checked fact.
        already_sold_guess: p.has_commercial_offering == null ? null : p.has_commercial_offering === 1,
      },
    }),
    research_notes: notesForModel(opts.notes),
    sourced_notes: opts.notes.filter((n) => n.confidence === 'sourced').length,
    learnings_from_this_test: opts.learnings.map((l) => ({ topic: l.topic, text: l.text, evidence: l.evidence })),
    hypotheses_already_tried: triedForModel(opts.earlier),
    ...(opts.insights?.length ? { portfolio_insights: opts.insights } : {}),
  };
}

export interface HypothesizeDeps {
  generateJson: typeof generateJson;
  insightsForTest: typeof insightsForTest;
}

export function makeHypothesize(overrides: Partial<HypothesizeDeps> = {}): StageFn {
  const deps: HypothesizeDeps = { generateJson, insightsForTest, ...overrides };
  const already = (version: number) => ({ next: 'panel' as const, summary: `Hypothesis v${version} is already active; nothing was written.` });

  return async (ctx) => {
    const { test } = ctx;
    // The context may be older than the database (a retry after a crash): ask the database.
    const active = await getActiveHypothesis(test.id);
    if (active) return already(active.version);

    const notes = (await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', test.id, MAX_NOTES)).reverse();
    const earlier = await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version', test.id);
    const sourced = notes.filter((n) => n.confidence === 'sourced').length;

    let project: Repo | undefined;
    if (test.kind === 'repo') {
      project = await projectOf(test);
      if (!project) {
        return { next: 'hypothesize', summary: 'This repo test has no project, so no offer can be written for it.', pause: 'This repo test has no project attached. Conclude it and start one from a project in the index.' };
      }
      if (project.license_class === 'none') {
        return { next: 'hypothesize', summary: `${project.full_name} has no licence.`, pause: `${project.full_name} has no licence, so nothing built on it may be offered. Conclude this test.` };
      }
    }

    // The brief of the newest pass, with the segments the customer must come from.
    const brief = project ? null : await latestBrief(test.id);
    const insights = await deps.insightsForTest(test);
    const out = (await deps.generateJson({
      ctx,
      playbook: project ? 'hypothesize-repo' : 'hypothesize',
      input: hypothesizeInput({ idea: test.idea, notes, learnings: await learningsOfTest(test.id), earlier, project, brief, insights, fromOwner: fromTheOwner(test), reshape: await reshapeFor(test.id, earlier) }),
      schema: hypothesizeSchemaFor(brief?.segments.map((_, i) => `s${i + 1}`) ?? []) as typeof hypothesisDraftSchema,
      effort: 'high',
    })) as HypothesisDraft & { segment_choice?: SegmentChoice };
    const { segment_choice: choice, ...rest } = out;
    const why = choice && brief ? segmentRationale(choice, brief) : '';
    const draft: HypothesisDraft = why ? { ...rest, rationale: `${rest.rationale.trim()} ${why}` } : rest;
    if (why) ctx.log(why.slice(0, 400));

    let row: HypothesisRow;
    try {
      row = await insertHypothesis({ testId: test.id, parentId: earlier.at(-1)?.id ?? null, draft });
    } catch (err) {
      // Another attempt of this step committed its hypothesis while the model was working. Keep that one.
      const winner = await getActiveHypothesis(test.id);
      if (!winner) throw err;
      ctx.log(`hypothesis v${winner.version} was written by another attempt; this draft was discarded`);
      return already(winner.version);
    }
    const icp = JSON.parse(row.icp_json) as Icp;
    ctx.log(`hypothesis v${row.version}: ${icp.summary}`);
    const from = `from ${notes.length} notes, ${sourced} sourced${brief ? `; segment ${choice?.chosen ?? '?'} of ${brief.segments.length} in the research brief` : ''}${insights.length ? `; ${insights.length} portfolio insights` : ''}`;
    return { next: 'panel', summary: `Hypothesis v${row.version}: ${icp.summary}. Pain: ${row.pain} Success: ${row.success_criteria} Kill: ${row.kill_criteria} (${from}).` };
  };
}

export const hypothesize = makeHypothesize();
