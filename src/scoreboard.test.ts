import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from './config';
import { closeDb, insert, newId, run, tx } from './db';
import { MAX_PAGE_SIZE, scoreboard, stats } from './scoreboard';
import type { Stage, TestStatus } from './types';

assert.equal(config.isTest, true, 'run with PIVOT_ENV=test');

const WS = 'ws_default';
const iso = (minutesAgo: number) => new Date(Date.UTC(2026, 0, 1) - minutesAgo * 60_000).toISOString();

interface Seeded {
  id: string;
  i: number;
  status: TestStatus;
  stage: Stage;
}
const seeded: Seeded[] = [];

const STAGE_CYCLE: Stage[] = ['research', 'hypothesize', 'screen', 'awaiting_capacity', 'awaiting_capacity', 'page', 'prospects', 'outreach', 'awaiting_approval', 'send', 'signal', 'learn'];

/**
 * 360 tests in the default workspace and 20 in another, across every state:
 *   i % 12 picks the stage; every 9th is concluded; every 17th is paused with a reason;
 *   tests in "signal" have sends and replies; a handful took off; a few have a
 *   pending approval, an uncertain effect, an open job.
 */
before(async () => {
  await insert('workspaces', { id: 'ws_other', name: 'Other', created_at: iso(0) });
  await tx(async () => {
    for (let i = 0; i < 380; i++) {
      const other = i >= 360;
      const id = newId('t');
      let stage = STAGE_CYCLE[i % 12];
      let status: TestStatus = 'active';
      let verdict: string | null = null;
      let pause: string | null = null;
      if (i % 9 === 8) {
        status = 'concluded';
        stage = 'concluded';
        verdict = ['pull', 'no_pull', 'inconclusive'][i % 3];
      } else if (i % 17 === 5) {
        status = 'paused';
        pause = `Budget of $5.00 is spent (${i}).`;
      }
      const inSignal = stage === 'signal' || (status === 'concluded' && i % 2 === 0);
      const takeoff = stage === 'signal' && i % 24 === 10; // some of the signal tests
      const signal = inSignal ? (takeoff ? 0.12 + (i % 5) / 100 : (i % 7) / 200) : null;
      await insert('tests', {
        id,
        workspace_id: other ? 'ws_other' : WS,
        slug: `idea-${i}`,
        idea: i % 40 === 3 ? `Invoice chasing for dentists, number ${i}` : `Idea number ${i} about ${['payroll', 'scheduling', 'compliance', 'hiring'][i % 4]}`,
        status,
        stage,
        cycle: i % 3,
        verdict,
        verdict_reason: verdict ? 'Because.' : null,
        budget_usd: 5,
        spent_usd: (i % 50) / 10,
        pause_reason: pause,
        desk_score: i % 12 < 2 && status !== 'concluded' ? null : (i * 37) % 101,
        desk_score_reason: null,
        signal_score: signal,
        takeoff_at: takeoff ? iso(i) : null,
        promoted_at: null,
        created_at: iso(10_000 - i),
        updated_at: iso(5_000 - i),
      });
      if (!other) seeded.push({ id, i, status, stage });

      if (inSignal) {
        const sent = 20 + (i % 10);
        for (let k = 0; k < sent; k++) {
          await insert('messages', { id: newId('m'), test_id: id, direction: 'out', channel: 'email', subject: 's', body: 'b', status: 'sent', sent_at: iso(i), created_at: iso(i) });
        }
        await insert('messages', { id: newId('m'), test_id: id, direction: 'out', channel: 'email', subject: 's', body: 'b', status: 'dry_run', created_at: iso(i) });
        for (let k = 0; k < (takeoff ? 6 : i % 3); k++) {
          await insert('messages', { id: newId('m'), test_id: id, direction: 'in', channel: 'email', body: 'yes', status: 'received', classification: 'positive', external_id: `r${k}`, created_at: iso(i) });
        }
        await insert('messages', { id: newId('m'), test_id: id, direction: 'in', channel: 'email', body: 'no', status: 'received', classification: 'negative', external_id: 'neg', created_at: iso(i) });
        await insert('messages', { id: newId('m'), test_id: id, direction: 'in', channel: 'email', body: 'ooo', status: 'received', classification: 'auto_reply', external_id: 'auto', created_at: iso(i) });
        await insert('events', { id: newId('e'), test_id: id, kind: 'signup', created_at: iso(i) });
        await insert('events', { id: newId('e'), test_id: id, kind: 'page_view', created_at: iso(i) });
        await insert('events', { id: newId('e'), test_id: id, kind: 'page_view', created_at: iso(i) });
        for (let k = 0; k < 3; k++) await insert('prospects', { id: newId('p'), test_id: id, source: 'manual', source_id: String(k), status: 'contacted', created_at: iso(i) });
      }
      if (stage === 'awaiting_approval' && status === 'active') {
        await insert('approvals', { id: newId('a'), workspace_id: other ? 'ws_other' : WS, test_id: id, kind: 'send_batch', summary: 'Send', payload_json: '{"messageIds":[],"variantIds":[],"pageId":null}', status: 'pending', created_at: iso(i) });
      }
      if (stage === 'send' && i % 24 === 9) {
        await insert('effects', { id: newId('e'), idempotency_key: `k:${id}`, kind: 'instantly.leads.add', provider: 'instantly', test_id: id, status: 'uncertain', created_at: iso(i) });
      }
      if (status === 'active' && ['research', 'page', 'signal'].includes(stage)) {
        await insert('jobs', { id: newId('j'), kind: 'stage', test_id: id, status: stage === 'page' ? 'running' : 'queued', run_at: iso(-60), attempts: stage === 'page' ? 1 : 0, created_at: iso(i) });
      }
      // A hypothesis for the tests past the desk.
      if (i % 12 >= 3) {
        await insert('hypotheses', { id: newId('h'), test_id: id, version: 1, status: 'active', icp_json: JSON.stringify({ summary: `Customer ${i}` }), pain: 'p', offer: 'o', angles_json: '[]', success_criteria: 's', kill_criteria: 'k', rationale: 'r', created_at: iso(i) });
      }
    }
  });
});
after(closeDb);

const mine = (f: (s: Seeded) => boolean) => seeded.filter(f);

describe('the scoreboard', () => {
  test('the header totals count every state, for this workspace only', async () => {
    const b = await scoreboard({ workspaceId: WS });
    const t = b.totals;
    assert.equal(t.ideas, 360);
    assert.equal(t.concluded, mine((s) => s.status === 'concluded').length);
    assert.equal(t.byStatus.paused, mine((s) => s.status === 'paused').length);
    assert.equal(t.byStatus.active + t.byStatus.paused + t.byStatus.concluded, 360);
    assert.equal(t.awaitingCapacity, mine((s) => s.status === 'active' && s.stage === 'awaiting_capacity').length);
    assert.equal(t.atDesk, mine((s) => s.status === 'active' && ['research', 'hypothesize', 'screen'].includes(s.stage)).length);
    assert.equal(t.inMarket, mine((s) => s.status === 'active' && ['page', 'prospects', 'outreach', 'awaiting_approval', 'send', 'signal', 'learn'].includes(s.stage)).length);
    assert.equal(t.maxInMarket, config.maxInMarket);
    assert.ok(t.takenOff >= 5, `only ${t.takenOff} takeoffs seeded`);
    assert.equal(t.byVerdict.pull + t.byVerdict.no_pull + t.byVerdict.inconclusive, t.concluded);
    assert.equal(t.byStage.concluded, t.concluded);
    assert.ok(t.needsMe > 20);
    assert.equal(b.total, 360);
    assert.equal(b.pages, Math.ceil(360 / 50));

    const other = await scoreboard({ workspaceId: 'ws_other' });
    assert.equal(other.totals.ideas, 20);
    assert.equal(other.total, 20);
    assert.ok(other.rows.every((r) => r.workspace_id === 'ws_other'));
  });

  test('the number of queries does not grow with the page size', async () => {
    const run1 = async (pageSize: number) => {
      const start = stats.queries;
      const b = await scoreboard({ workspaceId: WS, pageSize });
      return { queries: stats.queries - start, rows: b.rows.length };
    };
    const small = await run1(5);
    const medium = await run1(50);
    const large = await run1(MAX_PAGE_SIZE);
    assert.equal(small.rows, 5);
    assert.equal(medium.rows, 50);
    assert.equal(large.rows, 200);
    assert.equal(small.queries, 4);
    assert.equal(medium.queries, small.queries);
    assert.equal(large.queries, small.queries);

    // An empty page needs no numbers at all; a filtered one needs no more than a full one.
    const start = stats.queries;
    assert.equal((await scoreboard({ workspaceId: WS, q: 'no such idea anywhere' })).rows.length, 0);
    assert.equal(stats.queries - start, 3);
    const start2 = stats.queries;
    await scoreboard({ workspaceId: WS, needsMe: true, status: 'active', stage: 'market', q: 'idea', sort: 'signal', pageSize: 200 });
    assert.equal(stats.queries - start2, 4);
  });

  test('default order: takeoffs, then tests waiting on you, then live tests by signal and desk score, concluded last', async () => {
    const b = await scoreboard({ workspaceId: WS, pageSize: MAX_PAGE_SIZE });
    const second = await scoreboard({ workspaceId: WS, pageSize: MAX_PAGE_SIZE, page: 2 });
    const rows = [...b.rows, ...second.rows];
    assert.equal(rows.length, 360);
    assert.equal(new Set(rows.map((r) => r.id)).size, 360, 'pages do not overlap');

    const group = (r: (typeof rows)[number]) => (r.takeoff_at && r.status !== 'concluded' ? 0 : r.needsMe ? 1 : r.status !== 'concluded' ? 2 : 3);
    const groups = rows.map(group);
    assert.deepEqual(groups, [...groups].sort((x, y) => x - y), 'groups come in order');
    assert.equal(group(rows[0]), 0);
    assert.equal(groups.filter((g) => g === 0).length, b.totals.takenOffOpen);
    assert.equal(groups.filter((g) => g <= 1).length >= b.totals.needsMe, true);

    // Within the live group: signal score first (highest first, unscored last), then desk score.
    const live = rows.filter((r) => group(r) === 2);
    for (let k = 1; k < live.length; k++) {
      const a = live[k - 1];
      const c = live[k];
      const sa = a.signal_score ?? -1;
      const sc = c.signal_score ?? -1;
      assert.ok(sa >= sc, `signal order broke at ${k}`);
      if (sa === sc) assert.ok((a.desk_score ?? -1) >= (c.desk_score ?? -1), `desk order broke at ${k}`);
    }
  });

  test('each row carries its own numbers, flags, open job and customer', async () => {
    const b = await scoreboard({ workspaceId: WS, stage: 'signal', status: 'active', pageSize: 200 });
    assert.ok(b.rows.length > 10);
    for (const r of b.rows) {
      const i = Number(r.slug.split('-')[1]);
      const takeoff = i % 24 === 10;
      assert.equal(r.metrics.sent, 20 + (i % 10), r.slug);
      assert.equal(r.metrics.dryRun, 1);
      assert.equal(r.metrics.positive, takeoff ? 6 : i % 3);
      assert.equal(r.metrics.negative, 1);
      assert.equal(r.metrics.autoReplies, 1);
      assert.equal(r.metrics.replies, r.metrics.positive + 1, 'auto-replies are not replies from people');
      assert.equal(r.metrics.signups, 1);
      assert.equal(r.metrics.pageViews, 2);
      assert.equal(r.metrics.prospects, 3);
      assert.equal(r.icpSummary, `Customer ${i}`);
      assert.equal(r.running, false);
      assert.ok(r.nextRunAt, 'a queued job says when it runs');
      assert.equal(r.jobAttempts, 0);
      assert.equal(r.needsMe, false);
    }
    const page = (await scoreboard({ workspaceId: WS, stage: 'page', status: 'active' })).rows[0];
    assert.equal(page.running, true);
    assert.equal(page.nextRunAt, null);
    assert.equal(page.metrics.sent, 0);
    const desk = (await scoreboard({ workspaceId: WS, stage: 'hypothesize' })).rows[0];
    assert.equal(desk.icpSummary, null);
    assert.equal(desk.nextRunAt, null);
  });

  test('filters: status, stage and stage groups, needs me, takeoff, text', async () => {
    const all = async (q: Omit<Parameters<typeof scoreboard>[0], 'workspaceId'>) => (await scoreboard({ workspaceId: WS, pageSize: 200, ...q })).rows;

    assert.equal((await scoreboard({ workspaceId: WS, status: 'concluded' })).total, 40);
    assert.ok((await all({ status: 'paused' })).every((r) => r.status === 'paused'));
    assert.ok((await all({ stage: 'awaiting_capacity' })).every((r) => r.stage === 'awaiting_capacity'));
    assert.ok((await all({ stage: 'desk' })).every((r) => ['research', 'hypothesize', 'screen'].includes(r.stage)));
    const market = await all({ stage: 'market', status: 'active' });
    assert.equal(market.length, (await scoreboard({ workspaceId: WS })).totals.inMarket);

    const needs = await all({ needsMe: true });
    assert.equal(needs.length, (await scoreboard({ workspaceId: WS })).totals.needsMe);
    assert.ok(needs.every((r) => r.needsMe && r.status !== 'concluded'));
    const reasons = new Set(needs.map((r) => r.needsReason));
    assert.deepEqual([...reasons].sort(), ['approval', 'paused', 'uncertain_effect']);
    for (const r of needs) {
      if (r.needsReason === 'approval') assert.ok(r.pendingApprovals > 0 && r.waitingOnYou);
      if (r.needsReason === 'uncertain_effect') assert.ok(r.uncertainEffects > 0);
      if (r.needsReason === 'paused') assert.ok(r.status === 'paused' && r.pause_reason);
    }
    // Everything not in that list really is not waiting on a person.
    const rest = [...(await all({})), ...(await scoreboard({ workspaceId: WS, pageSize: 200, page: 2 })).rows].filter((r) => !needs.some((n) => n.id === r.id));
    assert.ok(rest.every((r) => !r.needsMe));

    const takeoffs = await all({ takeoff: true });
    assert.ok(takeoffs.length >= 5 && takeoffs.every((r) => r.takeoff_at));

    const found = await all({ q: 'DENTISTS' });
    assert.equal(found.length, 9);
    assert.ok(found.every((r) => /dentists/.test(r.idea)));
    // The text is matched as text: wildcard characters are not wildcards.
    assert.equal((await all({ q: '%' })).length, 0);
    assert.equal((await all({ q: '_dea number 1' })).length, 0);
    assert.equal((await all({ q: "'; DROP TABLE tests; --" })).length, 0);
    assert.equal((await scoreboard({ workspaceId: WS })).totals.ideas, 360);

    const both = await all({ q: 'dentists', status: 'active', stage: 'awaiting_capacity' });
    assert.ok(both.every((r) => r.status === 'active' && r.stage === 'awaiting_capacity' && /dentists/.test(r.idea)));
  });

  test('sorting and paging are done by the database', async () => {
    const desk = (await scoreboard({ workspaceId: WS, sort: 'desk', pageSize: 200 })).rows.map((r) => r.desk_score);
    const scored = desk.filter((d): d is number => d !== null);
    assert.deepEqual(scored, [...scored].sort((a, b) => b - a));
    assert.equal(desk.indexOf(null) === -1 || desk.slice(desk.indexOf(null)).every((d) => d === null), true, 'unscored tests come last');

    const asc = (await scoreboard({ workspaceId: WS, sort: 'spend', dir: 'asc', pageSize: 200 })).rows.map((r) => r.spent_usd);
    assert.deepEqual(asc, [...asc].sort((a, b) => a - b));
    const newest = (await scoreboard({ workspaceId: WS, sort: 'newest', pageSize: 3 })).rows.map((r) => r.slug);
    assert.deepEqual(newest, ['idea-359', 'idea-358', 'idea-357']);
    const signal = (await scoreboard({ workspaceId: WS, sort: 'signal', pageSize: 5 })).rows;
    assert.ok(signal[0].signal_score! >= signal[4].signal_score!);

    // Pages are stable and complete.
    const seen = new Set<string>();
    let pages = 0;
    for (let page = 1; ; page++) {
      const b = await scoreboard({ workspaceId: WS, sort: 'newest', pageSize: 64, page });
      b.rows.forEach((r) => seen.add(r.id));
      pages = b.pages;
      if (page >= b.pages) break;
    }
    assert.equal(pages, 6);
    assert.equal(seen.size, 360);

    // Out-of-range input is clamped, never an error.
    assert.equal((await scoreboard({ workspaceId: WS, page: 999, pageSize: 100 })).page, 4);
    assert.equal((await scoreboard({ workspaceId: WS, page: -3 })).page, 1);
    assert.equal((await scoreboard({ workspaceId: WS, pageSize: 100_000 })).pageSize, MAX_PAGE_SIZE);
    assert.equal((await scoreboard({ workspaceId: WS, pageSize: 0 })).pageSize, 1);
    assert.equal((await scoreboard({ workspaceId: WS, sort: 'nonsense' as never })).sort, 'default');
  });

  test('a concluded test never counts as waiting on you, whatever is left on it', async () => {
    const done = seeded.find((s) => s.status === 'concluded')!;
    await insert('approvals', { id: newId('a'), workspace_id: WS, test_id: done.id, kind: 'send_batch', summary: 'Left over', payload_json: '{}', status: 'pending', created_at: iso(0) });
    try {
      const row = (await scoreboard({ workspaceId: WS, status: 'concluded', pageSize: 200 })).rows.find((r) => r.id === done.id)!;
      assert.equal(row.needsMe, false);
      assert.equal(row.waitingOnYou, false);
      assert.equal(row.pendingApprovals, 1);
    } finally {
      await run('DELETE FROM approvals WHERE test_id = ?', done.id);
    }
  });
});

describe('the paths: kinds, desk checks and the synthetic panel', () => {
  const W = 'ws_paths';
  const mk = (slug: string, over: Record<string, unknown>) =>
    insert('tests', { id: newId('t'), workspace_id: W, slug, idea: `Path idea ${slug}`, status: 'active', stage: 'research', budget_usd: 5, created_at: iso(1), updated_at: iso(1), ...over });

  before(async () => {
    await insert('workspaces', { id: W, name: 'Paths', created_at: iso(0) });
    await mk('idea-panel', { stage: 'panel', desk_only: 1 });
    await mk('idea-desk-done', { stage: 'desk_done', desk_only: 1, desk_score: 71, panel_score: 64, panel_summary: 'Most of the panel has the pain.' });
    await mk('idea-desk-done-low', { stage: 'desk_done', desk_only: 1, desk_score: 30, panel_score: 12 });
    await mk('discovery-market', { kind: 'discovery', stage: 'signal' });
    await mk('repo-desk', { kind: 'repo', stage: 'screen', panel_score: 40 });
    await mk('idea-done', { status: 'concluded', stage: 'concluded', verdict: 'no_pull', panel_score: 5 });
  });

  test('totals count kinds, the panel stage at the desk and finished desk checks', async () => {
    const t = (await scoreboard({ workspaceId: W })).totals;
    assert.deepEqual(t.byKind, { idea: 4, discovery: 1, repo: 1 });
    assert.equal(t.atDesk, 2, 'panel and screen are both at the desk');
    assert.equal(t.deskDone, 2);
    assert.equal(t.byStage.desk_done, 2);
    assert.equal(t.byStage.panel, 1);
    assert.equal(t.inMarket, 1);
    assert.equal(t.needsMe, 2, 'a finished desk check waits on the person');
  });

  test('a finished desk check needs the person, and says why', async () => {
    const b = await scoreboard({ workspaceId: W, needsMe: true });
    assert.deepEqual(b.rows.map((r) => r.slug).sort(), ['idea-desk-done', 'idea-desk-done-low']);
    assert.ok(b.rows.every((r) => r.needsMe && r.needsReason === 'desk_done' && !r.waitingOnYou));
    const first = (await scoreboard({ workspaceId: W })).rows.slice(0, 2);
    assert.ok(first.every((r) => r.stage === 'desk_done'), 'they come first in the default order');
  });

  test('kind is a column and a filter; the stage filters know the new stages', async () => {
    const slugs = async (q: Parameters<typeof scoreboard>[0]) => (await scoreboard(q)).rows.map((r) => r.slug).sort();
    assert.deepEqual(await slugs({ workspaceId: W, kind: 'discovery' }), ['discovery-market']);
    assert.deepEqual(await slugs({ workspaceId: W, kind: 'repo' }), ['repo-desk']);
    assert.equal((await slugs({ workspaceId: W, kind: 'idea' })).length, 4);
    assert.deepEqual(await slugs({ workspaceId: W, stage: 'desk_done' }), ['idea-desk-done', 'idea-desk-done-low']);
    assert.deepEqual(await slugs({ workspaceId: W, stage: 'desk' }), ['idea-panel', 'repo-desk']);
    const row = (await scoreboard({ workspaceId: W, kind: 'repo' })).rows[0];
    assert.equal(row.kind, 'repo');
    assert.equal(row.panel_score, 40);
  });

  test('sorting by the panel score puts unscored tests last', async () => {
    const b = await scoreboard({ workspaceId: W, sort: 'panel' });
    assert.deepEqual(b.rows.slice(0, 4).map((r) => r.panel_score), [64, 40, 12, 5]);
    assert.ok(b.rows.slice(4).every((r) => r.panel_score === null));
  });
});
