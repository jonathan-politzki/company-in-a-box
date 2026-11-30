// The lines of a research team, and how the research budget is split between them.
//
// Each line is one agent with one question, its own playbook, its own turn
// limit and its own share of the money. They run at the same time and do not
// see each other's work; the synthesis step (src/research/brief.ts) reads them
// all together.

export type TeamLine = 'market_map' | 'buyers' | 'changes' | 'building_blocks';
/** 'general': one agent that covers everything, used when the budget cannot pay for a team. */
export type ResearchLine = TeamLine | 'general';

export interface LineSpec {
  line: ResearchLine;
  /** The playbook (playbooks/<name>.md) that is the line's system prompt. */
  playbook: string;
  /** One sentence on what the line finds out, shown to the synthesis and in summaries. */
  question: string;
  /** Share of the team's budget, 0-1. The shares of the team lines add up to 1. */
  share: number;
  maxTurns: number;
  /** Whether the line is given the open-source and capability search tools. */
  buildingTools: boolean;
  /** At most this many notes are kept from the line. */
  maxNotes: number;
}

export const TEAM: LineSpec[] = [
  {
    line: 'market_map',
    playbook: 'research-market-map',
    question: 'Every company offering a solution to this problem: what exactly they sell, to whom, at what price, how they reach customers.',
    share: 0.3,
    maxTurns: 6,
    buildingTools: false,
    maxNotes: 16,
  },
  {
    line: 'buyers',
    playbook: 'research-buyers',
    question: 'Who has the problem, the evidence in their own words (forums, reviews, job posts), and how acute it is.',
    share: 0.3,
    maxTurns: 6,
    buildingTools: false,
    maxNotes: 16,
  },
  {
    line: 'changes',
    playbook: 'research-changes',
    question: 'What has changed recently (technology, regulation, funding, launches) that makes this newly possible or newly needed.',
    share: 0.2,
    maxTurns: 4,
    buildingTools: false,
    maxNotes: 10,
  },
  {
    line: 'building_blocks',
    playbook: 'research-building-blocks',
    question: 'Open-source projects and existing tools the product could be built on, and what would still have to be built.',
    share: 0.2,
    maxTurns: 4,
    buildingTools: true,
    maxNotes: 10,
  },
];

export const GENERAL: LineSpec = {
  line: 'general',
  playbook: 'research',
  question: 'Who sells what, who has the pain, what changed and what it could be built on, in one pass.',
  share: 1,
  maxTurns: 8,
  buildingTools: true,
  maxNotes: 40,
};

export const LINE_LABEL: Record<ResearchLine, string> = {
  market_map: 'market map',
  buyers: 'buyers and pain',
  changes: 'what changed',
  building_blocks: 'building blocks',
  general: 'single pass',
};

/** How the research money of one pass is used. */
export interface BudgetPolicy {
  /** The most a pass may spend, as a share of the test's budget. */
  shareOfTestBudget: number;
  /** The most a pass may spend, in dollars, whatever the budget. */
  maxUsd: number;
  /** Left untouched for the stages after research (hypothesis, panel, score, page, outreach). */
  keepForLaterUsd: number;
  /** Held back for the synthesis call. */
  synthesisUsd: number;
  /** Below this, a team is not worth running: one general agent does the pass instead. */
  minTeamUsd: number;
}

const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v >= 0 ? v : fallback;
};

/** PIVOT_RESEARCH_SHARE (default 0.45) and PIVOT_RESEARCH_MAX_USD (default 2.5) bound a pass. */
export const defaultPolicy = (): BudgetPolicy => ({
  shareOfTestBudget: Math.min(0.9, envNum('PIVOT_RESEARCH_SHARE', 0.45)),
  maxUsd: envNum('PIVOT_RESEARCH_MAX_USD', 2.5),
  keepForLaterUsd: 1,
  synthesisUsd: 0.25,
  minTeamUsd: 1,
});

export interface LinePlan {
  spec: LineSpec;
  /** Dollars this line may spend. 0: it is skipped. */
  budgetUsd: number;
}

export interface TeamPlan {
  mode: 'team' | 'single';
  /** Dollars for the lines together (the synthesis reserve is not in it). */
  linesUsd: number;
  synthesisUsd: number;
  lines: LinePlan[];
}

const cents = (n: number): number => Math.max(0, Math.floor(n * 100) / 100);

/**
 * Split the money a pass may use. `remainingUsd` is what the test has left now;
 * `budgetUsd` is the test's whole budget.
 *
 * A rerun of a pass (after a crash, or after one line failed) passes what the
 * pass already spent and the mode it started in: the pass keeps its mode, and
 * the lines still to run share what is left of the pass's cap, each at most
 * the share it would have had the first time.
 */
export function planTeam(opts: {
  budgetUsd: number;
  remainingUsd: number;
  policy?: BudgetPolicy;
  /** What lines already done in this pass spent. */
  spentByPassUsd?: number;
  /** The mode the pass started in, when some line of it is already done. */
  mode?: TeamPlan['mode'];
  /** Lines of this pass already done: they get no share. */
  done?: ResearchLine[];
}): TeamPlan {
  const p = opts.policy ?? defaultPolicy();
  const cap = Math.min(p.maxUsd, opts.budgetUsd * p.shareOfTestBudget);
  const available = Math.max(0, opts.remainingUsd - p.keepForLaterUsd);
  const total = Math.max(0, Math.min(cap - (opts.spentByPassUsd ?? 0), available));
  const synthesisUsd = Math.min(p.synthesisUsd, total);
  const linesUsd = cents(total - synthesisUsd);
  const mode = opts.mode ?? (cents(Math.min(cap, available) - Math.min(p.synthesisUsd, cap)) < p.minTeamUsd ? 'single' : 'team');
  const done = new Set(opts.done ?? []);
  if (mode === 'single') return { mode, linesUsd, synthesisUsd, lines: done.has('general') ? [] : [{ spec: GENERAL, budgetUsd: linesUsd }] };
  const todo = TEAM.filter((s) => !done.has(s.line));
  const shareLeft = todo.reduce((s, x) => s + x.share, 0) || 1;
  // What a line would have had on a first run with nothing spent: a rerun never gives a line more.
  const fullLines = Math.max(0, cap - Math.min(p.synthesisUsd, cap));
  return {
    mode,
    linesUsd,
    synthesisUsd,
    lines: todo.map((spec) => ({ spec, budgetUsd: cents(Math.min(fullLines * spec.share, (linesUsd * spec.share) / shareLeft)) })),
  };
}
