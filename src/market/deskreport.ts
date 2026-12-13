// The desk check: what Company in a Box can tell the owner about an idea before anything is sent to
// anyone, as one report for the dashboard and the CLI: a verdict derived in code from the desk
// score and the synthetic panel score, the reasons, the competitors (each with the page it was
// read on, or marked a guess), the buyer, the panel, and what a real market test must show.
//
// The desk verdict is not tests.verdict (only real replies and sign-ups set that) and is never
// stored. Every panel number sits under `panel`, which carries `synthetic: true` and a label;
// every reason that leans on the panel says "synthetic". The strings come from web pages and
// models: whoever renders them must escape them.

import { all, getActiveHypothesis, getTest } from '../core/db';
import { SYNTHETIC_LABEL, parsePersona, readPanel, type PanelTally } from './panel';
import { FACTOR_MAX, reasonPrefix } from '../stages/screen';
import type { Icp, PanelResponse, ResearchNote, Stage, TestKind } from '../core/types';

export type DeskVerdict = 'promising' | 'unclear' | 'shoot_down';

/** A desk score at or above this is promising, unless the synthetic panel turned the idea down. */
export const DESK_PROMISING = 60;
/** A desk score below this is shot down, whatever the synthetic panel said: made-up answers do not rescue thin evidence. */
export const DESK_SHOOT_DOWN = 35;
/** In between, a desk score at or above this is promising when the synthetic panel is too (at or above PANEL_PROMISING). */
export const DESK_PROMISING_WITH_PANEL = 50;
// The panel thresholds are low on purpose: an honest synthetic panel mostly says no (see panelScore).
// They rest on a few eval runs and should be revisited once panels can be compared with real results.
/** A synthetic panel score at or above this counts as a favourable panel. */
export const PANEL_PROMISING = 20;
/** A synthetic panel score below this counts as the panel turning the idea down. */
export const PANEL_SHOOT_DOWN = 12;

export const DESK_THRESHOLDS = { DESK_PROMISING, DESK_SHOOT_DOWN, DESK_PROMISING_WITH_PANEL, PANEL_PROMISING, PANEL_SHOOT_DOWN } as const;

/**
 * The desk verdict and the rule that gave it. The desk score rests on sources, so it leads; the
 * panel is synthetic, so it can only tip an idea the sources leave undecided, or cast doubt on a
 * strong one (making it unclear, never shot down).
 */
export function deskVerdict(desk: number | null, panel: number | null): { verdict: DeskVerdict; rule: string } {
  if (desk == null) return { verdict: 'unclear', rule: 'The idea has no desk score yet, so there is nothing to judge it on.' };
  const d = Math.round(desk);
  const p = panel == null ? null : Math.round(panel);
  if (desk < DESK_SHOOT_DOWN)
    return { verdict: 'shoot_down', rule: `The desk score is ${d} of 100, below ${DESK_SHOOT_DOWN}: the evidence gathered does not support spending real outreach on this.${p != null ? ' The synthetic panel cannot make up for that.' : ''}` };
  if (desk >= DESK_PROMISING) {
    if (panel != null && panel < PANEL_SHOOT_DOWN)
      return { verdict: 'unclear', rule: `The desk score is ${d} of 100 (${DESK_PROMISING} or more is promising), but the synthetic panel scored ${p} of 100, below ${PANEL_SHOOT_DOWN}: the sources and the synthetic panel disagree.` };
    return { verdict: 'promising', rule: `The desk score is ${d} of 100, at or above ${DESK_PROMISING}${p != null ? `, and the synthetic panel (${p} of 100) did not turn it down` : '; no synthetic panel was asked'}.` };
  }
  if (panel == null) return { verdict: 'unclear', rule: `The desk score is ${d} of 100, between ${DESK_SHOOT_DOWN} and ${DESK_PROMISING}, and no synthetic panel was asked.` };
  if (panel < PANEL_SHOOT_DOWN)
    return { verdict: 'shoot_down', rule: `The desk score is ${d} of 100, short of ${DESK_PROMISING}, and the synthetic panel scored ${p} of 100, below ${PANEL_SHOOT_DOWN}: thin evidence and a synthetic panel that mostly turned it down.` };
  if (panel >= PANEL_PROMISING && desk >= DESK_PROMISING_WITH_PANEL)
    return { verdict: 'promising', rule: `The desk score is ${d} of 100 (at or above ${DESK_PROMISING_WITH_PANEL}) and the synthetic panel scored ${p} of 100 (at or above ${PANEL_PROMISING}).` };
  return { verdict: 'unclear', rule: `The desk score is ${d} of 100, between ${DESK_SHOOT_DOWN} and ${DESK_PROMISING}, and the synthetic panel scored ${p} of 100: neither settles it.` };
}

export interface DeskFactor {
  factor: string;
  rating: number;
  max: number;
  reason: string;
}

export interface DeskSourcedClaim {
  claim: string;
  /** The page the claim was read on. Null when it is a guess. */
  source_url: string | null;
  source_title: string | null;
  /** True when no page backs the claim. */
  guess: boolean;
}

export interface DeskCompetitor extends DeskSourcedClaim {
  /** The prices the claim itself states ("$59 a month", "free"), or null when it states none. Never inferred. */
  charges: string | null;
}

export interface DeskPanelQuote {
  synthetic: true;
  seat: number;
  /** Who "said" it: a made-up first name, title and kind of company. */
  name: string;
  title: string;
  company: string;
  has_pain: PanelResponse['has_pain'];
  would_reply: PanelResponse['would_reply'];
  quote: string;
}

export interface DeskPanel {
  synthetic: true;
  /** Show this wherever a number from this object is shown. */
  label: string;
  /** 0-100, synthetic. Null when too few seats answered. */
  score: number | null;
  summary: string;
  /** Counts of synthetic seats. */
  tallies: Pick<PanelTally, 'seats' | 'hasPain' | 'wouldReply' | 'angles'>;
  topObjections: { label: string; count: number; example: string }[];
  quotes: DeskPanelQuote[];
}

export interface DeskReport {
  testId: string;
  slug: string;
  idea: string;
  kind: TestKind;
  stage: Stage;
  verdict: DeskVerdict;
  /** Plain sentences, most important first: the rule that gave the verdict, then what the scores rest on. */
  reasons: string[];
  thresholds: typeof DESK_THRESHOLDS;
  desk: {
    /** 0-100, from sourced research. Null until the screen stage ran. */
    score: number | null;
    summary: string | null;
    factors: DeskFactor[];
    /** False when the score was written for an earlier hypothesis version. */
    forActiveHypothesis: boolean;
  };
  hypothesis: { version: number; pain: string; offer: string } | null;
  buyer: { summary: string; icp: Icp; notes: DeskSourcedClaim[] } | null;
  competitors: DeskCompetitor[];
  /** Null when no synthetic panel was asked about the active hypothesis. */
  panel: DeskPanel | null;
  /** What a real market test would need to show. Null before there is a hypothesis. */
  marketTest: { success_criteria: string; kill_criteria: string; note: string } | null;
}

const PRICE_RE = /(?:US)?\$\s?\d[\d,]*(?:\.\d+)?\s?(?:[kKmM]\b|million\b|thousand\b)?(?:\s?(?:-|–|to)\s?\$?\d[\d,]*(?:\.\d+)?)?(?:\s?(?:\/|per\s|a\s|an\s|each\b)\s?[a-zA-Z]+(?:\s(?:per|a)\s[a-zA-Z]+)?)?/g;

/** The prices a claim states, in its own words. Null when it states none: nothing is inferred. */
export function chargesIn(claim: string): string | null {
  const found = [...new Set((claim.match(PRICE_RE) ?? []).map((m) => m.replace(/\s+/g, ' ').trim()))];
  if (/\bfree\b/i.test(claim)) found.push('free');
  return found.length ? found.join('; ') : null;
}

const FACTOR_RE = new RegExp(`(Buyer|Pain|Space|Testable) (\\d+)/${FACTOR_MAX}: `, 'g');

/** Take a stored desk_score_reason (written by the screen stage) apart again. Tolerant: an unreadable reason gives no factors. */
export function parseDeskReason(reason: string | null): { summary: string | null; factors: DeskFactor[] } {
  if (!reason) return { summary: null, factors: [] };
  const body = reason.split(/ Adjusted: | Notes: /)[0].replace(/^Hypothesis v\d+\.\s*/, '');
  const marks = [...body.matchAll(FACTOR_RE)];
  if (!marks.length) return { summary: body.trim() || null, factors: [] };
  const factors = marks.map((m, i) => ({
    factor: m[1].toLowerCase(),
    rating: Number(m[2]),
    max: FACTOR_MAX,
    reason: body.slice(m.index! + m[0].length, i + 1 < marks.length ? marks[i + 1].index! : undefined).trim(),
  }));
  return { summary: body.slice(0, marks[0].index!).trim() || null, factors };
}

/** Three or four quotes that show the spread: one from each kind of answer first, the commonest kind first. */
export function representativeQuotes(rows: PanelResponse[], max = 4): DeskPanelQuote[] {
  const groups = (['yes', 'maybe', 'no'] as const).map((k) => rows.filter((r) => r.would_reply === k).sort((a, b) => a.seat - b.seat)).filter((g) => g.length);
  groups.sort((a, b) => b.length - a.length);
  const picked: PanelResponse[] = [];
  for (let round = 0; picked.length < max && groups.some((g) => g.length > round); round++) {
    for (const g of groups) if (g[round] && picked.length < max) picked.push(g[round]);
  }
  return picked.map((r) => {
    const p = parsePersona(r.persona_json);
    return { synthetic: true, seat: r.seat, name: p.name, title: p.title, company: p.company, has_pain: r.has_pain, would_reply: r.would_reply, quote: r.quote };
  });
}

const sourced = (n: ResearchNote): DeskSourcedClaim => {
  const guess = n.confidence !== 'sourced' || !n.source_url;
  return { claim: n.claim, source_url: guess ? null : n.source_url, source_title: guess ? null : n.source_title, guess };
};

/** The desk check for a test, by id or slug. Reads only; stores nothing. */
export async function deskReport(testId: string): Promise<DeskReport> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const hypothesis = await getActiveHypothesis(test.id);
  const notes = await all<ResearchNote>("SELECT * FROM research_notes WHERE test_id = ? AND kind IN ('competitor', 'buyer') ORDER BY created_at, id", test.id);
  const read = hypothesis ? await readPanel(test.id, hypothesis.id) : null;

  const t = read?.tally;
  const panel: DeskPanel | null = !read || !t ? null : {
    synthetic: true,
    label: SYNTHETIC_LABEL,
    score: read.score,
    summary: read.summary,
    tallies: { seats: t.seats, hasPain: t.hasPain, wouldReply: t.wouldReply, angles: t.angles },
    topObjections: t.objections.slice(0, 3).map((o) => ({ label: o.label, count: o.count, example: o.example })),
    quotes: representativeQuotes(read.rows),
  };

  const parsed = parseDeskReason(test.desk_score_reason);
  const forActive = test.desk_score != null && !!hypothesis && !!test.desk_score_reason?.startsWith(reasonPrefix(hypothesis.version));
  const { verdict, rule } = deskVerdict(test.desk_score, panel?.score ?? null);

  const reasons = [rule];
  if (test.desk_score != null && !forActive && hypothesis) reasons.push(`The desk score was written for an earlier hypothesis, not the current one (v${hypothesis.version}).`);
  if (parsed.summary) reasons.push(`Desk score ${Math.round(test.desk_score ?? 0)} of 100, from the research: ${parsed.summary}`);
  for (const f of parsed.factors) reasons.push(`${f.factor[0].toUpperCase()}${f.factor.slice(1)} ${f.rating} of ${f.max}: ${f.reason}`);
  // The panel summary opens with "Synthetic panel"; the score is named synthetic here too.
  if (panel) reasons.push(panel.score != null ? `${panel.summary} Synthetic panel score ${panel.score} of 100.` : `${panel.summary} Too few synthetic seats answered to score.`);

  const competitors = notes.filter((n) => n.kind === 'competitor').map((n): DeskCompetitor => ({ ...sourced(n), charges: chargesIn(n.claim) }));
  if (competitors.length) {
    const backed = competitors.filter((c) => !c.guess).length;
    reasons.push(`Up against ${competitors.length} competitor${competitors.length > 1 ? 's or substitutes' : ' or substitute'} research found (${backed} read on a page, ${competitors.length - backed} guessed).`);
  }

  return {
    testId: test.id,
    slug: test.slug,
    idea: test.idea,
    kind: test.kind,
    stage: test.stage,
    verdict,
    reasons,
    thresholds: DESK_THRESHOLDS,
    desk: { score: test.desk_score, summary: parsed.summary, factors: parsed.factors, forActiveHypothesis: forActive },
    hypothesis: hypothesis && { version: hypothesis.version, pain: hypothesis.pain, offer: hypothesis.offer },
    buyer: hypothesis && { summary: hypothesis.icp.summary, icp: hypothesis.icp, notes: notes.filter((n) => n.kind === 'buyer').map(sourced) },
    competitors,
    panel,
    marketTest: hypothesis && {
      success_criteria: hypothesis.success_criteria,
      kill_criteria: hypothesis.kill_criteria,
      note: 'Only replies and sign-ups from real people can meet these. Nothing the synthetic panel said counts towards them.',
    },
  };
}
