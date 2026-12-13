// The scoreboard: one page of tests with their numbers, in a fixed number of queries however many tests
// there are and however large the page: (1) header totals, (2) how many match the filters, (3) the page,
// sorted and cut by the database, flags and open job as sub-selects, (4) the numbers for those tests,
// grouped, in one statement. Every query goes through q(), which counts them; the test asserts the count.

import { config } from '../core/config';
import { all } from '../core/db';
import { MARKET_STAGES } from './portfolio';
import { COUNT_FIELDS, countReplies, zeroCounts, type Counts } from '../market/metrics';
import type { Stage, Test, TestKind, TestStatus } from '../core/types';

/** How many queries this module has run. For tests and for curiosity. */
export const stats = { queries: 0 };

type Param = string | number | null;
async function q<T>(sql: string, ...params: Param[]): Promise<T[]> {
  stats.queries++;
  return all<T>(sql, ...params);
}

const DESK_STAGES = ['research', 'hypothesize', 'panel', 'screen'] as const;
export const STAGES: Stage[] = ['research', 'hypothesize', 'panel', 'screen', 'desk_done', 'awaiting_capacity', 'page', 'prospects', 'outreach', 'awaiting_approval', 'send', 'signal', 'learn', 'concluded'];
const STATUSES: TestStatus[] = ['active', 'paused', 'concluded'];
const VERDICTS = ['pull', 'no_pull', 'inconclusive'] as const;

export const KINDS: TestKind[] = ['idea', 'discovery', 'repo', 'population'];
export const SORTS = ['default', 'signal', 'desk', 'panel', 'newest', 'updated', 'spend', 'takeoff'] as const;
export type Sort = (typeof SORTS)[number];

const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export interface ScoreboardQuery {
  workspaceId: string;
  page?: number;
  pageSize?: number;
  sort?: Sort;
  /** Only for the single-column sorts; the default order has its own direction. */
  dir?: 'asc' | 'desc';
  status?: TestStatus;
  /** One stage, or a group: "desk" (research through scoring) or "market" (page through learn). */
  stage?: Stage | 'desk' | 'market';
  kind?: TestKind;
  /** Only tests waiting on a person: a pending approval, paused with a reason, an uncertain effect, or a finished desk check. */
  needsMe?: boolean;
  takeoff?: boolean;
  /** Text to find in the idea. */
  q?: string;
}

/** desk_done: a desk check finished; a person promotes it to the market or concludes it. */
export type NeedsReason = 'approval' | 'uncertain_effect' | 'paused' | 'desk_done';

export interface ScoreboardRow extends Test {
  metrics: Counts & { prospects: number };
  pendingApprovals: number;
  uncertainEffects: number;
  needsMe: boolean;
  /** The most pressing reason, when needsMe. */
  needsReason: NeedsReason | null;
  /** Kept for the dashboard: true when an approval is pending. */
  waitingOnYou: boolean;
  running: boolean;
  /** When the test's open job is due; null when nothing is queued. */
  nextRunAt: string | null;
  jobAttempts: number | null;
  icpSummary: string | null;
}

export interface ScoreboardTotals {
  /** Every idea ever dropped in. */
  ideas: number;
  byStatus: Record<TestStatus, number>;
  byStage: Partial<Record<Stage, number>>;
  byKind: Record<TestKind, number>;
  /** Active tests still at the desk (research, hypothesis, synthetic panel, scoring). */
  atDesk: number;
  /** Finished desk checks waiting for a person to promote or conclude them. */
  deskDone: number;
  /** Scored and waiting for a place in the market. */
  awaitingCapacity: number;
  /** Active tests holding a place in the market, and the limit. */
  inMarket: number;
  maxInMarket: number;
  /** Tests whose real signal crossed the bar, and those of them not concluded (the ones to look at now). */
  takenOff: number;
  takenOffOpen: number;
  concluded: number;
  byVerdict: { pull: number; no_pull: number; inconclusive: number };
  needsMe: number;
}

export interface Scoreboard {
  rows: ScoreboardRow[];
  /** Tests matching the filters. */
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  sort: Sort;
  dir: 'asc' | 'desc';
  totals: ScoreboardTotals;
}

/** True for a test that is waiting on a person. `t` is the tests alias. */
const NEEDS_SQL = `(t.status <> 'concluded' AND (
  (t.status = 'paused' AND t.pause_reason IS NOT NULL)
  OR t.stage = 'desk_done'
  OR EXISTS (SELECT 1 FROM approvals a WHERE a.test_id = t.id AND a.status = 'pending')
  OR EXISTS (SELECT 1 FROM effects e WHERE e.test_id = t.id AND e.status = 'uncertain')))`;

const inList = (items: readonly string[]) => items.map((s) => `'${s}'`).join(', '); // constants from this file only

const ORDER: Record<Sort, (dir: 'ASC' | 'DESC') => string> = {
  // Takeoffs first, then whatever waits on a person, then live tests before concluded ones, by real signal, then by desk score.
  default: () =>
    `(t.takeoff_at IS NOT NULL AND t.status <> 'concluded') DESC, ${NEEDS_SQL} DESC, (t.status = 'concluded') ASC,
     t.signal_score DESC NULLS LAST, t.desk_score DESC NULLS LAST, t.created_at DESC, t.id`,
  signal: (d) => `t.signal_score ${d} NULLS LAST, t.desk_score DESC NULLS LAST, t.id`,
  desk: (d) => `t.desk_score ${d} NULLS LAST, t.created_at DESC, t.id`,
  // The synthetic panel's read: a sort for the desk, never part of the default order's evidence.
  panel: (d) => `t.panel_score ${d} NULLS LAST, t.desk_score DESC NULLS LAST, t.id`,
  newest: (d) => `t.created_at ${d}, t.id`,
  updated: (d) => `t.updated_at ${d}, t.id`,
  spend: (d) => `t.spent_usd ${d}, t.id`,
  takeoff: (d) => `t.takeoff_at ${d} NULLS LAST, t.id`,
};

const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

/** The header totals: column name -> the FILTER condition it counts. */
const TOTALS: Record<string, string> = {
  ideas: 'true',
  ...Object.fromEntries(STATUSES.map((s) => [s, `t.status = '${s}'`])),
  at_desk: `t.status = 'active' AND t.stage IN (${inList(DESK_STAGES)})`,
  desk_done: "t.status <> 'concluded' AND t.stage = 'desk_done'",
  awaiting_capacity: "t.status = 'active' AND t.stage = 'awaiting_capacity'",
  ...Object.fromEntries(KINDS.map((k) => [`kind_${k}`, `t.kind = '${k}'`])),
  in_market: `t.status = 'active' AND t.stage IN (${inList(MARKET_STAGES)})`,
  taken_off: 't.takeoff_at IS NOT NULL',
  taken_off_open: "t.takeoff_at IS NOT NULL AND t.status <> 'concluded'",
  ...Object.fromEntries(VERDICTS.map((v) => [v, `t.verdict = '${v}'`])),
  needs_me: NEEDS_SQL,
  ...Object.fromEntries(STAGES.map((s) => [`stage_${s}`, `t.stage = '${s}'`])),
};

type PageRow = Test & {
  pending_approvals: number;
  uncertain_effects: number;
  job_status: string | null;
  job_run_at: string | null;
  job_attempts: number | null;
  icp_json: string | null;
};

function icpSummaryOf(icpJson: string | null): string | null {
  try {
    const s = icpJson ? JSON.parse(icpJson)?.summary : null;
    return typeof s === 'string' ? s : null;
  } catch {
    return null;
  }
}

export async function scoreboard(input: ScoreboardQuery): Promise<Scoreboard> {
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(input.pageSize ?? DEFAULT_PAGE_SIZE)));
  const sort: Sort = input.sort && SORTS.includes(input.sort) ? input.sort : 'default';
  const dir = input.dir === 'asc' ? 'asc' : 'desc';

  // ---- filters
  const where: string[] = ['t.workspace_id = ?'];
  const params: Param[] = [input.workspaceId];
  const filter = (sql: string, param?: Param) => {
    where.push(sql);
    if (param !== undefined) params.push(param);
  };
  if (input.status && STATUSES.includes(input.status)) filter('t.status = ?', input.status);
  if (input.stage === 'desk') filter(`t.stage IN (${inList(DESK_STAGES)})`);
  else if (input.stage === 'market') filter(`t.stage IN (${inList(MARKET_STAGES)})`);
  else if (input.stage && STAGES.includes(input.stage)) filter('t.stage = ?', input.stage);
  if (input.kind && KINDS.includes(input.kind)) filter('t.kind = ?', input.kind);
  if (input.needsMe) filter(NEEDS_SQL);
  if (input.takeoff) filter('t.takeoff_at IS NOT NULL');
  const text = input.q?.trim().slice(0, 200);
  if (text) filter('t.idea ILIKE ?', likePattern(text));
  const whereSql = where.join(' AND ');

  // ---- 1. totals for the header
  const [tot] = await q<Record<string, number | null>>(
    `SELECT ${Object.entries(TOTALS).map(([name, cond]) => `COUNT(*) FILTER (WHERE ${cond})::int AS ${name}`).join(',\n            ')}
       FROM tests t WHERE t.workspace_id = ?`,
    input.workspaceId,
  );
  const n = (k: string) => Number(tot?.[k] ?? 0);
  const totals: ScoreboardTotals = {
    ideas: n('ideas'),
    byStatus: { active: n('active'), paused: n('paused'), concluded: n('concluded') },
    byStage: Object.fromEntries(STAGES.map((s) => [s, n(`stage_${s}`)]).filter(([, v]) => (v as number) > 0)),
    byKind: Object.fromEntries(KINDS.map((k) => [k, n(`kind_${k}`)])) as Record<TestKind, number>,
    atDesk: n('at_desk'),
    deskDone: n('desk_done'),
    awaitingCapacity: n('awaiting_capacity'),
    inMarket: n('in_market'),
    maxInMarket: config.maxInMarket,
    takenOff: n('taken_off'),
    takenOffOpen: n('taken_off_open'),
    concluded: n('concluded'),
    byVerdict: { pull: n('pull'), no_pull: n('no_pull'), inconclusive: n('inconclusive') },
    needsMe: n('needs_me'),
  };

  // ---- 2. how many match
  const [{ n: total } = { n: 0 }] = await q<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tests t WHERE ${whereSql}`, ...params);
  const pages = Math.max(1, Math.ceil(Number(total) / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(input.page ?? 1)));

  // ---- 3. the page
  const rows = await q<PageRow>(
    `SELECT t.*,
            (SELECT COUNT(*)::int FROM approvals a WHERE a.test_id = t.id AND a.status = 'pending') AS pending_approvals,
            (SELECT COUNT(*)::int FROM effects e WHERE e.test_id = t.id AND e.status = 'uncertain') AS uncertain_effects,
            j.status AS job_status, j.run_at AS job_run_at, j.attempts AS job_attempts,
            (SELECT h.icp_json FROM hypotheses h WHERE h.test_id = t.id AND h.status = 'active' LIMIT 1) AS icp_json
       FROM tests t
       LEFT JOIN jobs j ON j.test_id = t.id AND j.kind = 'stage' AND j.status IN ('queued', 'running')
      WHERE ${whereSql}
      ORDER BY ${ORDER[sort](dir === 'asc' ? 'ASC' : 'DESC')}
      LIMIT ? OFFSET ?`,
    ...params,
    pageSize,
    (page - 1) * pageSize,
  );

  // The board shows the idea, not what was dropped in: a row does not carry up to 12,000 characters it never shows.
  for (const r of rows) Object.assign(r, { dropped: null, intake_json: null });

  // ---- 4. the numbers for the tests on this page, grouped, in one statement
  const metrics = new Map<string, Counts & { prospects: number }>(rows.map((r) => [r.id, { ...zeroCounts(), prospects: 0 }]));
  if (rows.length) {
    const grouped = await q<{ src: 'out' | 'in' | 'ev' | 'pr' | 'call'; test_id: string; key: string | null; n: number }>(
      `WITH ids AS (SELECT unnest(string_to_array(?, ',')) AS id)
       SELECT 'out' AS src, m.test_id, m.status AS key, COUNT(*)::int AS n
         FROM messages m JOIN ids ON ids.id = m.test_id WHERE m.direction = 'out' GROUP BY m.test_id, m.status
       UNION ALL
       SELECT 'in', m.test_id, m.classification, COUNT(*)::int
         FROM messages m JOIN ids ON ids.id = m.test_id WHERE m.direction = 'in' GROUP BY m.test_id, m.classification
       UNION ALL
       SELECT 'ev', e.test_id, e.kind, COUNT(*)::int
         FROM events e JOIN ids ON ids.id = e.test_id GROUP BY e.test_id, e.kind
       UNION ALL
       SELECT 'call', c.test_id, NULL::text, COUNT(*)::int
         FROM company_calls c JOIN ids ON ids.id = c.test_id WHERE c.state='booked' GROUP BY c.test_id
       UNION ALL
       SELECT 'pr', p.test_id, NULL::text, COUNT(*)::int
         FROM prospects p JOIN ids ON ids.id = p.test_id GROUP BY p.test_id`,
      rows.map((r) => r.id).join(','), // ids never contain a comma
    );
    for (const g of grouped) {
      const m = metrics.get(g.test_id);
      if (!m) continue;
      if (g.src === 'call') m.calls = Number(g.n);
      else if (g.src === 'pr') m.prospects = Number(g.n);
      else {
        const field = g.key ? COUNT_FIELDS[g.src]?.[g.key] : undefined;
        if (field) m[field] += Number(g.n);
      }
    }
    metrics.forEach(countReplies);
  }

  return {
    rows: rows.map((r) => {
      const { pending_approvals, uncertain_effects, job_status, job_run_at, job_attempts, icp_json, ...test } = r;
      const pending = Number(pending_approvals ?? 0);
      const uncertain = Number(uncertain_effects ?? 0);
      const open = test.status !== 'concluded';
      const needsReason: NeedsReason | null = !open
        ? null
        : pending > 0
          ? 'approval'
          : uncertain > 0
            ? 'uncertain_effect'
            : test.status === 'paused' && test.pause_reason
              ? 'paused'
              : test.stage === 'desk_done'
                ? 'desk_done'
                : null;
      return {
        ...(test as Test),
        metrics: metrics.get(r.id)!,
        pendingApprovals: pending,
        uncertainEffects: uncertain,
        needsMe: needsReason !== null,
        needsReason,
        waitingOnYou: open && pending > 0,
        running: job_status === 'running',
        nextRunAt: job_status === 'queued' ? job_run_at : null,
        jobAttempts: job_attempts === null ? null : Number(job_attempts),
        icpSummary: icpSummaryOf(icp_json),
      };
    }),
    total: Number(total),
    page,
    pageSize,
    pages,
    sort,
    dir,
    totals,
  };
}
