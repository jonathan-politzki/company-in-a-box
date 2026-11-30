// The synthetic panel: made-up members of the ICP, each played by a model,
// asked about the hypothesis before anything real is sent. It is a fast first
// read for the owner. It is never market evidence.
//
// The hard rule, kept by construction: everything the panel says lives in
// panel_responses and in tests.panel_score / tests.panel_summary, and nowhere
// else. Nothing here writes a message or an event, so no synthetic answer can
// reach src/metrics.ts, the signal score, takeoff or a verdict, which are all
// computed from messages and events alone.
//
// This file holds the parts that need no stage: the schemas, the two model
// calls, the score, the tallies and the summary. src/stages/panel.ts runs
// them for a test; the evals and the desk report use them too.

import { z } from 'zod';
import { all } from './db';
import type { CostSink, generateJson } from './llm';
import type { Hypothesis, PanelPersona, PanelResponse, ResearchNote } from './types';
import { notesForModel } from './stages/hypothesize';

/** The words every reader of a panel number is shown with it. */
export const SYNTHETIC_LABEL = 'Synthetic: made-up respondents played by a model. A first read, not market evidence.';

export const PANEL_SIZE_DEFAULT = 12;
export const PANEL_SIZE_MIN = 6;
export const PANEL_SIZE_MAX = 30;
/** Fewer answered seats than this is not a panel: no score is written. */
export const PANEL_MIN_ANSWERED = PANEL_SIZE_MIN;

/** How many seats the panel has: PIVOT_PANEL_SIZE, held to 6-30, 12 when unset or unreadable. */
export function panelSize(raw: string | undefined = process.env.PIVOT_PANEL_SIZE): number {
  const n = Math.round(Number(raw));
  if (!raw?.trim() || !Number.isFinite(n)) return PANEL_SIZE_DEFAULT;
  return Math.max(PANEL_SIZE_MIN, Math.min(PANEL_SIZE_MAX, n));
}

// ---------------------------------------------------------------------------
// Personas

export const personasSchema = z.object({
  personas: z
    .array(
      z.object({
        name: z.string().min(1).describe('A first name only. Never a surname, never a real person.'),
        title: z.string().min(1).describe('Their job title.'),
        company: z.string().min(1).describe('A kind of company, e.g. "a 120-person freight broker". Never a company name.'),
        context: z
          .string()
          .min(40)
          .describe('Three to five sentences: what their week looks like, how they deal with this area of work today, how much it costs them, and how they treat email from strangers.'),
      }),
    )
    .min(1),
});
export type PersonasOutput = z.infer<typeof personasSchema>;

type NoteLike = Pick<ResearchNote, 'kind' | 'claim' | 'confidence' | 'source_url'>;
type HypothesisLike = Pick<Hypothesis, 'icp' | 'pain' | 'offer' | 'angles'>;

/**
 * What the persona playbook is given. It sees the customer, the pain and the
 * research, but not the offer or the pitch: the people are drawn from the
 * market as researched, not shaped to fit what will be sold to them.
 */
export function personasInput(opts: { idea: string; hypothesis: HypothesisLike; notes: NoteLike[]; count: number; existing?: PanelPersona[] }) {
  const sourced = opts.notes.filter((n) => n.confidence === 'sourced');
  return {
    count: opts.count,
    idea: opts.idea,
    icp: opts.hypothesis.icp,
    pain_the_hypothesis_claims: opts.hypothesis.pain,
    research_notes: notesForModel(opts.notes),
    note_counts: { total: opts.notes.length, sourced: sourced.length, sourced_pain: sourced.filter((n) => n.kind === 'pain').length },
    already_on_the_panel: (opts.existing ?? []).map((p) => ({ name: p.name, title: p.title, company: p.company, context: p.context })),
  };
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/**
 * Tidy what the model wrote into personas: a first name only, bounded text,
 * no name used twice (also not one already on the panel), at most `count`.
 */
export function cleanPersonas(out: PersonasOutput, count: number, existing: PanelPersona[] = []): PanelPersona[] {
  const taken = new Set(existing.map((p) => p.name.toLowerCase()));
  const personas: PanelPersona[] = [];
  for (const p of out.personas) {
    if (personas.length >= count) break;
    // "Dana Whitfield" becomes "Dana": a full name could be a real person's.
    const name = clip(squash(p.name).split(' ')[0].replace(/[^\p{L}\p{M}'-]/gu, ''), 40);
    if (!name || taken.has(name.toLowerCase())) continue;
    taken.add(name.toLowerCase());
    personas.push({ name, title: clip(squash(p.title), 120), company: clip(squash(p.company), 160), context: clip(squash(p.context), 900) });
  }
  return personas;
}

type Generate = typeof generateJson;

/** One model call: the personas for `count` seats, different from those already seated. */
export async function askPersonas(opts: {
  generateJson: Generate;
  ctx: CostSink;
  idea: string;
  hypothesis: HypothesisLike;
  notes: NoteLike[];
  count: number;
  existing?: PanelPersona[];
  model?: 'smart' | 'fast';
}): Promise<PanelPersona[]> {
  const out = await opts.generateJson({
    ctx: opts.ctx,
    playbook: 'panel-personas',
    input: personasInput(opts),
    schema: personasSchema,
    model: opts.model,
  });
  return cleanPersonas(out, opts.count, opts.existing);
}

// ---------------------------------------------------------------------------
// The interview

/** The kinds of objection a seat can give, so the commonest can be counted in code. */
export const OBJECTIONS = {
  no_need: 'No need',
  already_solved: 'Already solved',
  not_a_priority: 'Not a priority',
  price: 'Price',
  trust: 'No trust in a stranger',
  switching: 'Too much work to switch',
  not_my_call: 'Not their decision',
  other: 'Other',
} as const;
export type ObjectionKind = keyof typeof OBJECTIONS;
const OBJECTION_KINDS = Object.keys(OBJECTIONS) as [ObjectionKind, ...ObjectionKind[]];

export const interviewSchema = z.object({
  has_pain: z.enum(['yes', 'somewhat', 'no']).describe('Do you have this problem? "yes" only if it costs you real time or money now.'),
  current_solution: z.string().nullable().describe('What you do about it today, in your words. null if nothing.'),
  would_reply: z.enum(['yes', 'maybe', 'no']).describe('Would you answer this email? "yes" only if you would actually write back this week.'),
  best_angle: z.string().nullable().describe('The name of the one pitch angle that landed best, exactly as given. null if none did.'),
  objection_kind: z.enum(['none', ...OBJECTION_KINDS]).describe('The kind of your main objection. "none" only if you have no objection at all.'),
  objection: z.string().nullable().describe('Your main objection in one sentence, in your words. null only when objection_kind is "none".'),
  quote: z.string().min(1).describe('One or two sentences you would say out loud about this email, in your own voice.'),
});
export type InterviewOutput = z.infer<typeof interviewSchema>;

/** What the interview playbook is given: who the model is playing, and the pitch as a cold email would put it. */
export function interviewInput(opts: { persona: PanelPersona; hypothesis: Pick<Hypothesis, 'pain' | 'offer' | 'angles'> }) {
  return {
    you: opts.persona,
    the_email: {
      from: 'A stranger at a company you have never heard of.',
      the_problem_it_says_you_have: opts.hypothesis.pain,
      what_it_offers: opts.hypothesis.offer,
      pitch_angles: opts.hypothesis.angles.map((a) => ({ name: a.name, pitch: a.pitch })),
    },
  };
}

/** The answer columns of one panel_responses row. */
export type SeatAnswer = Pick<PanelResponse, 'has_pain' | 'current_solution' | 'would_reply' | 'best_angle' | 'objection' | 'quote'>;

const orNull = (s: string | null, max: number): string | null => {
  const t = s == null ? '' : squash(s);
  return t && !/^(none|null|n\/a|nothing)\.?$/i.test(t) ? clip(t, max) : null;
};

/**
 * Tidy one interview into the stored columns. The angle must be one the
 * hypothesis has (else null). The objection is stored as "<Kind>: <their
 * words>", so objectionKindOf() can count kinds later without a model.
 */
export function cleanAnswer(out: InterviewOutput, angles: { name: string }[]): SeatAnswer {
  const named = out.best_angle ? squash(out.best_angle).toLowerCase() : '';
  const angle = named ? (angles.find((a) => a.name.trim().toLowerCase() === named) ?? angles.find((a) => named.includes(a.name.trim().toLowerCase()))) : undefined;
  const words = orNull(out.objection, 300);
  const kind: ObjectionKind | null = out.objection_kind === 'none' ? (words ? 'other' : null) : out.objection_kind;
  return {
    has_pain: out.has_pain,
    current_solution: orNull(out.current_solution, 300),
    would_reply: out.would_reply,
    best_angle: angle ? angle.name.trim() : null,
    objection: kind ? `${OBJECTIONS[kind]}: ${words ?? 'no more was said.'}` : null,
    quote: clip(squash(out.quote), 400),
  };
}

/** The kind a stored objection was given, or null when the seat had none. */
export function objectionKindOf(objection: string | null): ObjectionKind | null {
  if (!objection) return null;
  const hit = OBJECTION_KINDS.find((k) => objection.startsWith(`${OBJECTIONS[k]}:`));
  return hit ?? 'other';
}

/** A stored objection without its kind: the seat's own words. */
export function objectionWords(objection: string): string {
  const kind = objectionKindOf(objection);
  return kind && objection.startsWith(`${OBJECTIONS[kind]}:`) ? objection.slice(OBJECTIONS[kind].length + 1).trim() : objection;
}

/** One model call on the fast model: this persona, in character, reads the pitch and answers. */
export async function askSeat(opts: { generateJson: Generate; ctx: CostSink; persona: PanelPersona; hypothesis: Pick<Hypothesis, 'pain' | 'offer' | 'angles'> }): Promise<SeatAnswer> {
  const out = await opts.generateJson({
    ctx: opts.ctx,
    playbook: 'panel-interview',
    input: interviewInput(opts),
    schema: interviewSchema,
    model: 'fast',
    effort: 'low',
    maxTokens: 1500,
  });
  return cleanAnswer(out, opts.hypothesis.angles);
}

// ---------------------------------------------------------------------------
// The score, the tallies and the summary. All in code: no model writes a panel number.

/**
 * The panel score.
 *
 *   seat value  = PAIN_SHARE * pain + REPLY_SHARE * reply
 *   pain        = 1 for "yes", PAIN_SOMEWHAT (0.5) for "somewhat", 0 for "no"
 *   reply       = 1 for "yes", REPLY_MAYBE (0.25) for "maybe", 0 for "no"
 *   panel score = 100 * the mean seat value, rounded
 *
 * Replying weighs more than having the pain (0.6 to 0.4), because a market
 * test is read from replies. "Maybe" counts a quarter of a "yes": a synthetic
 * respondent says "maybe" where a real person does not answer, so it is
 * discounted hard. A panel where everyone has the pain and everyone "might"
 * reply scores 55; one where everyone would reply scores 100.
 *
 * Read the scale for what it is: the interviews are told that most cold email
 * is ignored, so an honest panel mostly says no and scores sit low. In the
 * evals (evals/cases/panel-*.json) a deliberately strong idea scored 22-25
 * and a deliberately weak one 8-10. The thresholds in src/deskreport.ts are
 * set against that range, not against 50.
 */
export const PAIN_SHARE = 0.4;
export const REPLY_SHARE = 0.6;
export const PAIN_SOMEWHAT = 0.5;
export const REPLY_MAYBE = 0.25;

type Answered = Pick<PanelResponse, 'has_pain' | 'would_reply'>;

export function panelScore(seats: Answered[]): number | null {
  if (!seats.length) return null;
  const pain = { yes: 1, somewhat: PAIN_SOMEWHAT, no: 0 } as const;
  const reply = { yes: 1, maybe: REPLY_MAYBE, no: 0 } as const;
  // Whole points per seat (40, 20, 60, 15, ...), so the sum is exact and the same seats always give the same score.
  const points = seats.reduce((s, r) => s + Math.round(100 * PAIN_SHARE * (pain[r.has_pain] ?? 0)) + Math.round(100 * REPLY_SHARE * (reply[r.would_reply] ?? 0)), 0);
  return Math.round(points / seats.length);
}

export interface PanelTally {
  /** Seats that answered. Every count below is out of this many. */
  seats: number;
  hasPain: { yes: number; somewhat: number; no: number };
  wouldReply: { yes: number; maybe: number; no: number };
  /** Angles by how many seats named them as the one that landed, most first. */
  angles: { angle: string; count: number }[];
  /** Kinds of objection by how many seats gave them, most first, each with one seat's words. */
  objections: { kind: ObjectionKind; label: string; count: number; example: string }[];
}

type Row = Pick<PanelResponse, 'seat' | 'has_pain' | 'would_reply' | 'best_angle' | 'objection'>;

export function tallyPanel(rows: Row[]): PanelTally {
  const hasPain = { yes: 0, somewhat: 0, no: 0 };
  const wouldReply = { yes: 0, maybe: 0, no: 0 };
  const angles = new Map<string, number>();
  const objections = new Map<ObjectionKind, { count: number; example: string }>();
  for (const r of [...rows].sort((a, b) => a.seat - b.seat)) {
    if (r.has_pain in hasPain) hasPain[r.has_pain]++;
    if (r.would_reply in wouldReply) wouldReply[r.would_reply]++;
    if (r.best_angle) angles.set(r.best_angle, (angles.get(r.best_angle) ?? 0) + 1);
    const kind = objectionKindOf(r.objection);
    if (kind) {
      const o = objections.get(kind) ?? { count: 0, example: objectionWords(r.objection!) };
      o.count++;
      objections.set(kind, o);
    }
  }
  // Ties keep the order they were first heard in (Map order, stable sort).
  return {
    seats: rows.length,
    hasPain,
    wouldReply,
    angles: [...angles].map(([angle, count]) => ({ angle, count })).sort((a, b) => b.count - a.count),
    objections: [...objections].map(([kind, o]) => ({ kind, label: OBJECTIONS[kind], count: o.count, example: o.example })).sort((a, b) => b.count - a.count),
  };
}

/** Two or three plain sentences on the panel, with "synthetic" in the first words. Built in code from the tally. */
export function panelSummary(t: PanelTally): string {
  if (!t.seats) return 'Synthetic panel: nobody was asked.';
  const n = t.seats;
  const parts = [
    `Synthetic panel (${n} made-up members of the customer profile, played by a model; not market evidence): ${t.hasPain.yes} of ${n} have the pain${t.hasPain.somewhat ? ` and ${t.hasPain.somewhat} somewhat` : ''}; ${t.wouldReply.yes} of ${n} would reply to a cold email${t.wouldReply.maybe ? ` and ${t.wouldReply.maybe} might` : ''}.`,
  ];
  const top = t.objections[0];
  parts.push(top ? `The commonest objection (${top.count} of ${n}): ${top.label.toLowerCase()}, e.g. "${clip(top.example, 160)}"` : 'Nobody raised an objection, which a real market rarely does.');
  const best = t.angles[0];
  parts.push(best ? `The angle that landed best: ${best.angle} (${best.count} of ${n}).` : 'No pitch angle landed with anyone.');
  return parts.map((p) => (/[.!?"]$/.test(p) ? p : `${p}.`)).join(' ');
}

/** The panel's rows for one hypothesis, by seat. */
export const panelRows = (testId: string, hypothesisId: string): Promise<PanelResponse[]> =>
  all<PanelResponse>('SELECT * FROM panel_responses WHERE test_id = ? AND hypothesis_id = ? ORDER BY seat', testId, hypothesisId);

export interface PanelRead {
  synthetic: true;
  label: string;
  /** 0-100, or null when too few seats answered. */
  score: number | null;
  summary: string;
  tally: PanelTally;
  rows: PanelResponse[];
}

/** What the panel said about this hypothesis, computed from its rows. Null when no seat answered. */
export async function readPanel(testId: string, hypothesisId: string): Promise<PanelRead | null> {
  const rows = await panelRows(testId, hypothesisId);
  if (!rows.length) return null;
  const tally = tallyPanel(rows);
  return { synthetic: true, label: SYNTHETIC_LABEL, score: rows.length >= PANEL_MIN_ANSWERED ? panelScore(rows) : null, summary: panelSummary(tally), tally, rows };
}

export function parsePersona(json: string): PanelPersona {
  try {
    const p = JSON.parse(json) as Partial<PanelPersona>;
    return { name: String(p.name ?? ''), title: String(p.title ?? ''), company: String(p.company ?? ''), context: String(p.context ?? '') };
  } catch {
    return { name: '', title: '', company: '', context: '' };
  }
}

/** Run fn over items, at most `limit` at a time. Results keep the order of the items. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}
