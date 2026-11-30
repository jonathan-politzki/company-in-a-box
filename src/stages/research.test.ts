import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getTest, insert, newId, now, one } from '../db';
import type { AgentTool } from '../llm';
import { normalizeUrl, type ReadLog } from '../tools/exa';
import type { GithubRepo } from '../tools/github';
import type { Hypothesis, ResearchNote, StageContext, Test } from '../types';
import type { ResearchBrief } from '../research/brief';
import { defaultTools, makeResearch, type ResearchDeps } from './research';

after(closeDb);

type Ctx = StageContext & { lines: string[]; spent: () => number };

async function makeCtx(opts: { budget?: number; hypothesis?: boolean } = {}): Promise<Ctx> {
  const t = now();
  const id = newId('t');
  const budget = opts.budget ?? 5;
  await insert('tests', { id, slug: newId('s'), idea: 'Scheduling software for mobile dog groomers', status: 'active', stage: 'research', budget_usd: budget, spent_usd: 0, cycle: 0, created_at: t, updated_at: t });
  const row = (await getTest(id)) as Test;
  const lines: string[] = [];
  let spent = 0;
  const ctx: Ctx = {
    test: row,
    hypothesis: null,
    runId: 'r_1',
    lines,
    spent: () => spent,
    log: (l) => void lines.push(l),
    addCost: async (usd) => void (spent += usd > 0 ? usd : 0),
    remainingBudgetUsd: async () => Math.max(0, budget - spent),
  };
  if (opts.hypothesis) ctx.hypothesis = await hyp(id);
  return ctx;
}

const hyp = async (testId: string): Promise<Hypothesis> => {
  const row = { id: newId('h'), test_id: testId, parent_id: null, version: 2, status: 'active' as const, pain: 'Double bookings', offer: 'A booking page', success_criteria: '3 of 40', kill_criteria: '0 of 40', rationale: 'r', created_at: now() };
  const icp = { summary: 'Owners of grooming vans', titles: ['Owner'], seniorities: [], industries: [], companySizes: [], locations: ['United States'], keywords: [] };
  await insert('hypotheses', { ...row, icp_json: JSON.stringify(icp), angles_json: '[]' });
  return { ...row, icp, angles: [] };
};

type LineName = 'research-market-map' | 'research-buyers' | 'research-changes' | 'research-building-blocks' | 'research';
interface LineScript {
  /** URLs the agent "reads" with web_search before answering. */
  read?: string[];
  notes?: { kind: string; claim: string; source_url: string | null; source_title?: string | null }[];
  foundations?: { full_name: string; reason: string }[];
  /** Spend this much through the line's sink, as model calls would. */
  cost?: number;
  fail?: string;
}

const BRIEF = {
  facts: [{ statement: 'GroomSoft charges $59 a month.', notes: ['n1'] }, { statement: 'Owners say routing is hard.', notes: ['n99'] }],
  gaps: ['No price found for MoeGo.'],
  contradictions: [],
  segments: [
    { name: 'Mobile groomer owners', who: 'Owners of 1-3 van businesses', pain: 'Double bookings', evidence_for: ['n1', 'n2'], evidence_against: [], how_to_reach: 'Owner title', alternatives_today: 'GroomSoft', strength: 'strong' as const },
    { name: 'Salon managers', who: 'Managers at grooming salons', pain: 'No-shows', evidence_for: ['n3'], evidence_against: [], how_to_reach: 'Manager title', alternatives_today: 'Paper', strength: 'strong' as const },
  ],
  summary: 'A crowded market with one sourced buyer complaint.',
};

/** Fakes for the whole team: every line's agent and the brief call, with the calls they received. */
function team(script: Partial<Record<LineName, LineScript>>, over: Partial<ResearchDeps> = {}) {
  const calls: any[] = [];
  const briefs: any[] = [];
  const repos = new Map<string, GithubRepo>();
  const deps: Partial<ResearchDeps> = {
    webTools: (_ctx, log: ReadLog): AgentTool[] => [
      {
        name: 'web_search',
        description: '',
        inputSchema: { type: 'object' },
        run: async (input: { url: string }) => {
          log.set(normalizeUrl(input.url), { url: input.url, title: 'Title from the page', via: 'read' });
          return 'page text';
        },
      },
    ],
    openSource: () => null,
    capability: async () => null,
    runAgent: (async (opts: any) => {
      calls.push(opts);
      const s = script[opts.playbook as LineName] ?? {};
      if (s.fail) throw new Error(s.fail);
      if (s.cost) await opts.ctx.addCost(s.cost, 'model');
      const web = opts.tools.find((t: AgentTool) => t.name === 'web_search');
      for (const url of s.read ?? []) await web.run({ url });
      return {
        summary: `${opts.playbook} summary`,
        notes: s.notes ?? [{ kind: 'other', claim: `Guess: something from ${opts.playbook}.`, source_url: null, source_title: null }],
        ...(s.foundations ? { foundations: s.foundations } : opts.playbook === 'research-building-blocks' || opts.playbook === 'research' ? { foundations: [] } : {}),
      };
    }) as any,
    generateJson: (async (opts: any) => {
      briefs.push(opts);
      await opts.ctx.addCost(0.05, 'model');
      return BRIEF;
    }) as any,
    ...over,
  };
  return { calls, briefs, deps, repos };
}

const notesOf = (testId: string) => all<ResearchNote & { line: string | null }>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY line, created_at, id', testId);
const briefOf = async (testId: string) => {
  const row = await one<{ brief_json: string; pass_key: string }>('SELECT * FROM research_briefs WHERE test_id = ?', testId);
  return row ? { ...(JSON.parse(row.brief_json) as ResearchBrief), pass_key: row.pass_key } : null;
};

test('research runs four lines at once, each with its own playbook, question and share, then one brief over all their notes', async () => {
  const ctx = await makeCtx();
  const { deps, calls, briefs } = team({
    'research-market-map': { read: ['https://groomsoft.com/pricing'], notes: [{ kind: 'competitor', claim: 'GroomSoft charges $59 a month.', source_url: 'https://www.groomsoft.com/pricing/' }] },
    'research-buyers': {
      read: ['https://forum.example.com/thread'],
      notes: [
        { kind: 'pain', claim: 'A groomer wrote that double bookings cost her a day a week.', source_url: 'https://forum.example.com/thread' },
        // Read by the market-map line, not by this one: a guess here.
        { kind: 'buyer', claim: 'GroomSoft is sold to van owners.', source_url: 'https://groomsoft.com/pricing' },
      ],
    },
  });
  const result = await makeResearch(deps)(ctx);

  assert.equal(result.next, 'hypothesize');
  assert.deepEqual(calls.map((c) => c.playbook).sort(), ['research-building-blocks', 'research-buyers', 'research-changes', 'research-market-map']);
  for (const c of calls) {
    assert.ok(c.input.your_question.length > 20, 'each line is given its own question');
    assert.ok(c.minBudgetUsd > 0 && c.minBudgetUsd < c.input.budget_usd_for_this_line);
    assert.equal(c.input.idea, ctx.test.idea);
  }
  const share = Object.fromEntries(calls.map((c) => [c.playbook, c.input.budget_usd_for_this_line]));
  // $5 budget: the pass may use 45% ($2.25), $0.25 is held for the brief, the lines share $2.00.
  assert.deepEqual(share, { 'research-market-map': 0.6, 'research-buyers': 0.6, 'research-changes': 0.4, 'research-building-blocks': 0.4 });
  assert.equal(calls.find((c) => c.playbook === 'research-building-blocks').input.open_source_search_available, false);
  assert.ok(!('open_source_search_available' in calls.find((c) => c.playbook === 'research-buyers').input));

  const notes = await notesOf(ctx.test.id);
  const byClaim = new Map(notes.map((n) => [n.claim, n]));
  assert.equal(byClaim.get('GroomSoft charges $59 a month.')!.confidence, 'sourced');
  assert.equal(byClaim.get('GroomSoft charges $59 a month.')!.line, 'market_map');
  assert.equal(byClaim.get('GroomSoft charges $59 a month.')!.source_title, 'Title from the page');
  assert.equal(byClaim.get('A groomer wrote that double bookings cost her a day a week.')!.confidence, 'sourced');
  assert.equal(byClaim.get('GroomSoft is sold to van owners.')!.confidence, 'guess', 'a page another line read is not a source for this one');
  assert.deepEqual([...new Set(notes.map((n) => n.line))].sort(), ['building_blocks', 'buyers', 'changes', 'market_map']);

  const lines = await all<any>('SELECT * FROM research_lines WHERE test_id = ? ORDER BY line', ctx.test.id);
  assert.deepEqual(lines.map((l) => [l.line, l.status, l.pass_key]), [
    ['building_blocks', 'done', 'first'],
    ['buyers', 'done', 'first'],
    ['changes', 'done', 'first'],
    ['market_map', 'done', 'first'],
  ]);
  assert.equal(lines.find((l) => l.line === 'buyers').sourced, 1);

  // The brief: one call over every line's notes, each note tagged with its line.
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0].playbook, 'research-brief');
  assert.equal(briefs[0].input.notes.length, notes.length);
  assert.ok(briefs[0].input.notes.every((n: any) => /market map|buyers and pain|what changed|building blocks/.test(n.line)));
  assert.equal(briefs[0].input.lines.length, 4);
  const brief = (await briefOf(ctx.test.id))!;
  assert.equal(brief.pass_key, 'first');
  assert.equal(brief.segments.length, 2);
  assert.equal(brief.facts[1].confidence, 'guess', 'a fact citing only an id it was not given is a guess');
  assert.match(brief.facts[1].statement, /^Guess:/);
  assert.ok(brief.adjustments.some((a) => /not among the notes/.test(a)));
  assert.match(result.summary, /Research team: .*market map \d+ notes, 1 sourced/);
  assert.match(result.summary, /Candidate segments: Mobile groomer owners/);
  assert.match(result.summary, /Spent \$0\.05/);
});

test('a line that fails writes nothing, the others keep their notes, and the retry runs only the missing line and then the brief', async () => {
  const ctx = await makeCtx();
  const first = team({ 'research-changes': { fail: 'Exa is down' } });
  await assert.rejects(makeResearch(first.deps)(ctx), /Research line failed \(what changed: Exa is down\).*a retry runs only the missing ones/);
  assert.equal(first.briefs.length, 0, 'no brief while a line is missing');
  const done = await all<any>('SELECT line FROM research_lines WHERE test_id = ? ORDER BY line', ctx.test.id);
  assert.deepEqual(done.map((d) => d.line), ['building_blocks', 'buyers', 'market_map']);

  const retry = team({});
  const result = await makeResearch(retry.deps)(ctx);
  assert.deepEqual(retry.calls.map((c) => c.playbook), ['research-changes']);
  assert.equal(retry.briefs.length, 1);
  assert.equal(result.next, 'hypothesize');
  assert.equal((await all('SELECT id FROM research_lines WHERE test_id = ?', ctx.test.id)).length, 4);

  // And once everything is written, nothing is asked again.
  const again = team({}, { runAgent: (async () => assert.fail('no line runs again')) as any, generateJson: (async () => assert.fail('no second brief')) as any });
  const repeat = await makeResearch(again.deps)(ctx);
  assert.match(repeat.summary, /already written \(4 lines and the brief\)/);
  assert.ok(ctx.lines.some((l) => /not researching again/.test(l)));
});

test('each line spends only its share: its remaining budget is its share, and its tools refuse once it is used', async () => {
  const ctx = await makeCtx();
  let seen: { before: number; after: number; refused: string } | null = null;
  const { deps } = team({});
  const inner = deps.runAgent!;
  deps.runAgent = (async (opts: any) => {
    if (opts.playbook === 'research-changes') {
      const before = await opts.ctx.remainingBudgetUsd();
      await opts.ctx.addCost(0.4, 'model');
      const after = await opts.ctx.remainingBudgetUsd();
      const refused = await opts.tools[0].run({ url: 'https://x.example.com' }).then(() => 'ran', (e: Error) => e.message);
      seen = { before, after, refused };
    }
    return inner(opts);
  }) as any;
  await makeResearch(deps)(ctx);
  assert.equal(seen!.before, 0.4);
  assert.equal(seen!.after, 0);
  assert.match(seen!.refused, /share of the research budget is used/);
  const row = await one<any>("SELECT * FROM research_lines WHERE test_id = ? AND line = 'changes'", ctx.test.id);
  assert.equal(row.cost_usd, 0.4);
  assert.equal(row.budget_usd, 0.4);
  assert.ok(ctx.lines.some((l) => /^\[what changed\] cost|^\[what changed\]/.test(l)));
});

test('the team never spends what later stages need: the shares come from what is left after a reserve', async () => {
  const ctx = await makeCtx({ budget: 5 });
  ctx.remainingBudgetUsd = async () => 2.5; // $2.50 left of $5: $1 is kept for later, so $1.50 for research
  const { deps, calls } = team({});
  await makeResearch(deps)(ctx);
  const total = calls.reduce((s, c) => s + c.input.budget_usd_for_this_line, 0);
  assert.ok(total <= 1.25 + 1e-9, `lines got ${total}`);
  assert.equal(calls.length, 4);
});

test('a budget too small for a team runs one general agent with the research playbook, and the brief is still written', async () => {
  const ctx = await makeCtx({ budget: 2 });
  const { deps, calls, briefs } = team({ research: { notes: [{ kind: 'pain', claim: 'Guess: owners hate double bookings.', source_url: null }] } });
  const result = await makeResearch(deps)(ctx);
  assert.deepEqual(calls.map((c) => c.playbook), ['research']);
  assert.equal(calls[0].input.open_source_search_available, false);
  assert.equal(briefs.length, 1);
  const notes = await notesOf(ctx.test.id);
  assert.equal(notes[0].line, null, 'a single pass is not tagged with a team line');
  assert.equal((await one<any>('SELECT line FROM research_lines WHERE test_id = ?', ctx.test.id)).line, 'general');
  assert.match(result.summary, /Research in one pass/);
});

test('with almost nothing left, lines are recorded as skipped instead of run, and the brief says so', async () => {
  const ctx = await makeCtx({ budget: 1.1 });
  const { deps, calls, briefs } = team({});
  await makeResearch(deps)(ctx);
  assert.equal(calls.length, 0);
  const row = await one<any>('SELECT * FROM research_lines WHERE test_id = ?', ctx.test.id);
  assert.equal(row.status, 'skipped');
  assert.equal(briefs[0].input.lines[0].status, 'skipped');
});

test('after a pivot the pass belongs to the hypothesis, the lines research it, and page comes next', async () => {
  const ctx = await makeCtx({ hypothesis: true });
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'An old note.', confidence: 'guess', created_at: now() });
  const { deps, calls } = team({ 'research-buyers': { notes: [{ kind: 'pain', claim: 'An old note.', source_url: null }, { kind: 'buyer', claim: 'Guess: salon managers buy.', source_url: null }] } });
  const result = await makeResearch(deps)(ctx);
  assert.equal(result.next, 'page');
  assert.equal(calls[0].input.active_hypothesis.pain, 'Double bookings');
  assert.deepEqual(calls[0].input.notes_already_written.map((n: any) => n.claim), ['An old note.']);
  const mine = await all<any>('SELECT * FROM research_notes WHERE test_id = ? AND hypothesis_id = ?', ctx.test.id, ctx.hypothesis!.id);
  assert.ok(!mine.some((n) => n.claim === 'An old note.'), 'a repeated claim is not stored again');
  assert.equal((await briefOf(ctx.test.id))!.pass_key, ctx.hypothesis!.id);
});

test('notes written before research ran as a team are kept: only the brief is written', async () => {
  const ctx = await makeCtx();
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'From the old single pass.', confidence: 'guess', created_at: now() });
  const { deps, calls, briefs } = team({});
  const result = await makeResearch(deps)(ctx);
  assert.equal(calls.length, 0);
  assert.equal(briefs.length, 1);
  assert.match(result.summary, /Notes were already written; wrote the brief/);
});

test('two attempts at once write each line once and the brief once', async () => {
  const ctx = await makeCtx();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let waiting = 0;
  const { deps } = team({});
  const inner = deps.runAgent!;
  deps.runAgent = (async (opts: any) => {
    if (++waiting === 8) release();
    await gate;
    return inner(opts);
  }) as any;
  const stage = makeResearch(deps);
  await Promise.all([stage(ctx), stage(ctx)]);
  assert.equal((await all('SELECT id FROM research_lines WHERE test_id = ?', ctx.test.id)).length, 4);
  assert.equal((await all('SELECT id FROM research_briefs WHERE test_id = ?', ctx.test.id)).length, 1);
  const claims = (await notesOf(ctx.test.id)).map((n) => n.claim);
  assert.equal(claims.length, new Set(claims).size);
});

test('without an Exa key the lines get no web tools and the run says so', async () => {
  const ctx = await makeCtx();
  const { deps, calls } = team({});
  delete deps.webTools;
  await makeResearch({ ...deps, exaApiKey: '' })(ctx);
  assert.ok(calls.every((c) => c.tools.length === 0 && c.input.web_tools_available === false));
  assert.ok(ctx.lines.some((l) => /EXA_API_KEY is not set/.test(l)));
});

test('with an Exa key the default tools of a single run are search and read, sharing one log', async () => {
  const ctx = await makeCtx();
  const { tools, log } = defaultTools(ctx, 'a-key');
  assert.deepEqual(tools.map((t) => t.name), ['web_search', 'read_page']);
  assert.equal(log.size, 0);
});

// --- Building blocks: open-source projects and the capability index.

const gh = (fullName: string, over: Partial<GithubRepo> = {}): GithubRepo => ({
  fullName, url: `https://github.com/${fullName}`, description: 'A memory layer for agents', homepage: null, language: 'Python', topics: ['agents'],
  stars: 4200, forks: 300, openIssues: 12, licenseSpdx: 'Apache-2.0', ownerType: 'Organization', createdAt: '2025-01-01T00:00:00Z', pushedAt: '2026-11-01T00:00:00Z', archived: false, isFork: false, ...over,
});

test('the building-blocks line gets find_open_source and find_capability; projects it names are stored as foundations only when GitHub returned them', async () => {
  const ctx = await makeCtx();
  const found = new Map<string, GithubRepo>();
  const returned = [gh('Mem0ai/Mem0'), gh('acme/gpl-thing', { licenseSpdx: 'AGPL-3.0', stars: 900 })];
  const osTool: AgentTool = {
    name: 'find_open_source', description: '', inputSchema: { type: 'object' },
    run: async () => (returned.forEach((r) => found.set(r.fullName.toLowerCase(), r)), 'projects'),
  };
  const capTool: AgentTool = { name: 'find_capability', description: '', inputSchema: { type: 'object' }, run: async () => 'capabilities' };
  let osLog: ReadLog | null = null;
  const { deps, calls } = team(
    {
      'research-building-blocks': {
        notes: [{ kind: 'technology', claim: 'Guess: calendars are easy.', source_url: null }],
        foundations: [
          { full_name: 'mem0ai/mem0', reason: 'It already stores memories; the product adds the dashboard.' },
          { full_name: 'https://github.com/acme/gpl-thing/', reason: 'A second option; the AGPL is a problem.' },
          { full_name: 'made/up', reason: 'Invented.' },
        ],
      },
    },
    {
      openSource: (_c, log) => {
        osLog = log;
        return { tool: osTool, found };
      },
      capability: async () => capTool,
    },
  );
  const inner = deps.runAgent!;
  deps.runAgent = (async (opts: any) => {
    if (opts.playbook === 'research-building-blocks') {
      await opts.tools.find((t: AgentTool) => t.name === 'find_open_source').run({ query: 'memory' });
      for (const r of returned) osLog!.set(normalizeUrl(r.url), { url: r.url, title: `${r.fullName} on GitHub`, via: 'search' });
    }
    return inner(opts);
  }) as any;
  const result = await makeResearch(deps)(ctx);

  const bb = calls.find((c) => c.playbook === 'research-building-blocks');
  assert.deepEqual(bb.tools.map((t: AgentTool) => t.name), ['web_search', 'find_capability', 'find_open_source']);
  assert.equal(bb.input.capability_search_available, true);
  assert.equal(bb.input.open_source_search_available, true);
  assert.ok(calls.filter((c) => c !== bb).every((c) => c.tools.length === 1), 'only that line searches for building blocks');

  const attached = await all<any>('SELECT r.full_name, r.license_class, tr.relation FROM test_repos tr JOIN repos r ON r.id = tr.repo_id WHERE tr.test_id = ? ORDER BY r.full_name', ctx.test.id);
  assert.deepEqual(attached.map((a) => [a.full_name, a.license_class, a.relation]), [
    ['acme/gpl-thing', 'restricted', 'foundation'],
    ['mem0ai/mem0', 'permissive', 'foundation'],
  ]);
  const tech = await all<any>("SELECT * FROM research_notes WHERE test_id = ? AND line = 'building_blocks' AND source_url LIKE 'https://github.com/%' ORDER BY created_at", ctx.test.id);
  assert.equal(tech.length, 2);
  assert.equal(tech[0].confidence, 'sourced');
  assert.match(tech[0].claim, /Mem0ai\/Mem0 \(4200 GitHub stars; Apache-2\.0 licence, class permissive\)/);
  assert.ok(ctx.lines.some((l) => /made\/up was not returned by find_open_source/.test(l)));
  assert.match(result.summary, /could be built on: Mem0ai\/Mem0 \(permissive\), acme\/gpl-thing \(restricted\)/);
});
