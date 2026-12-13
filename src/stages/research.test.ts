import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, insert, newId, now, one } from '../core/db';
import type { AgentTool } from '../model/llm';
import type { ResearchBrief } from '../research/brief';
import { normalizeUrl, type ReadLog } from '../tools/exa';
import type { GithubRepo } from '../tools/github';
import type { ResearchNote } from '../core/types';
import { barrier, newTest, pick, stageCtx } from './desk-testkit';
import { defaultTools, makeResearch, type ResearchDeps } from './research';

after(closeDb);

async function makeCtx(opts: { budget?: number; hypothesis?: boolean } = {}) {
  const budget = opts.budget ?? 5;
  const id = await newTest('research', { hypothesis: opts.hypothesis ? undefined : false, row: { budget_usd: budget } });
  let spent = 0;
  return stageCtx(id, { addCost: async (usd) => void (spent += usd > 0 ? usd : 0), remainingBudgetUsd: async () => Math.max(0, budget - spent) });
}

type LineName = 'research-market-map' | 'research-buyers' | 'research-changes' | 'research-building-blocks' | 'research';
interface LineScript {
  /** URLs the agent "reads" with web_search before answering. */
  read?: string[];
  notes?: { kind: string; claim: string; source_url: string | null; source_title?: string | null }[];
  foundations?: { full_name: string; reason: string }[];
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

const tool = (name: string, run: AgentTool['run']): AgentTool => ({ name, description: '', inputSchema: { type: 'object' }, run });

/** Fakes for the whole team: every line's agent and the brief call, with the calls they received. */
function team(script: Partial<Record<LineName, LineScript>>, over: Partial<ResearchDeps> = {}) {
  const calls: any[] = [];
  const briefs: any[] = [];
  const deps: Partial<ResearchDeps> = {
    webTools: (_ctx, log: ReadLog) => [
      tool('web_search', async (input: { url: string }) => {
        log.set(normalizeUrl(input.url), { url: input.url, title: 'Title from the page', via: 'read' });
        return 'page text';
      }),
    ],
    openSource: () => null,
    capability: async () => null,
    runAgent: (async (opts: any) => {
      calls.push(opts);
      const s = script[opts.playbook as LineName] ?? {};
      if (s.fail) throw new Error(s.fail);
      const web = opts.tools.find((t: AgentTool) => t.name === 'web_search');
      for (const url of s.read ?? []) await web.run({ url });
      const building = opts.playbook === 'research-building-blocks' || opts.playbook === 'research';
      return {
        summary: `${opts.playbook} summary`,
        notes: s.notes ?? [{ kind: 'other', claim: `Guess: something from ${opts.playbook}.`, source_url: null, source_title: null }],
        ...(s.foundations || building ? { foundations: s.foundations ?? [] } : {}),
      };
    }) as any,
    generateJson: (async (opts: any) => {
      briefs.push(opts);
      await opts.ctx.addCost(0.05, 'model');
      return BRIEF;
    }) as any,
    ...over,
  };
  /** Wrap the fake agent: `before` runs first, for a test to act inside a line. */
  const around = (before: (opts: any) => Promise<void>) => {
    const inner = deps.runAgent!;
    deps.runAgent = (async (opts: any) => (await before(opts), inner(opts))) as any;
  };
  return { calls, briefs, deps, around };
}

const notesOf = (testId: string) => all<ResearchNote & { line: string | null }>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY line, created_at, id', testId);
const linesOf = (testId: string) => all<any>('SELECT * FROM research_lines WHERE test_id = ? ORDER BY line', testId);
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
  for (const c of calls) {
    assert.ok(c.input.your_question.length > 20, 'each line is given its own question');
    assert.ok(c.minBudgetUsd > 0 && c.minBudgetUsd < c.input.budget_usd_for_this_line);
    assert.equal(c.input.idea, ctx.test.idea);
  }
  // $5 budget: the pass may use 45% ($2.25), $0.25 is held for the brief, the lines share $2.00.
  const share = Object.fromEntries(calls.map((c) => [c.playbook, c.input.budget_usd_for_this_line]));
  assert.deepEqual(share, { 'research-market-map': 0.6, 'research-buyers': 0.6, 'research-changes': 0.4, 'research-building-blocks': 0.4 });
  assert.equal(calls.find((c) => c.playbook === 'research-building-blocks').input.open_source_search_available, false);
  assert.ok(!('open_source_search_available' in calls.find((c) => c.playbook === 'research-buyers').input));

  const notes = await notesOf(ctx.test.id);
  const byClaim = new Map(notes.map((n) => [n.claim, n]));
  const groomsoft = byClaim.get('GroomSoft charges $59 a month.')!;
  assert.deepEqual(pick(groomsoft, 'confidence', 'line', 'source_title'), { confidence: 'sourced', line: 'market_map', source_title: 'Title from the page' });
  assert.equal(byClaim.get('A groomer wrote that double bookings cost her a day a week.')!.confidence, 'sourced');
  assert.equal(byClaim.get('GroomSoft is sold to van owners.')!.confidence, 'guess', 'a page another line read is not a source for this one');
  assert.deepEqual([...new Set(notes.map((n) => n.line))].sort(), ['building_blocks', 'buyers', 'changes', 'market_map']);

  const lines = await linesOf(ctx.test.id);
  assert.deepEqual(lines.map((l) => [l.line, l.status, l.pass_key]), ['building_blocks', 'buyers', 'changes', 'market_map'].map((l) => [l, 'done', 'first']));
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
  assert.match(result.summary, /Research team: .*market map \d+ notes, 1 sourced.*Candidate segments: Mobile groomer owners.*Spent \$0\.05/);
});

test('a line that fails writes nothing, the others keep their notes, and the retry runs only the missing line and then the brief', async () => {
  const ctx = await makeCtx();
  const first = team({ 'research-changes': { fail: 'Exa is down' } });
  await assert.rejects(makeResearch(first.deps)(ctx), /Research line failed \(what changed: Exa is down\).*a retry runs only the missing ones/);
  assert.equal(first.briefs.length, 0, 'no brief while a line is missing');
  assert.deepEqual((await linesOf(ctx.test.id)).map((d) => d.line), ['building_blocks', 'buyers', 'market_map']);

  const retry = team({});
  assert.equal((await makeResearch(retry.deps)(ctx)).next, 'hypothesize');
  assert.deepEqual(retry.calls.map((c) => c.playbook), ['research-changes']);
  assert.equal(retry.briefs.length, 1);
  assert.equal((await linesOf(ctx.test.id)).length, 4);

  // And once everything is written, nothing is asked again.
  const again = team({}, { runAgent: (async () => assert.fail('no line runs again')) as any, generateJson: (async () => assert.fail('no second brief')) as any });
  assert.match((await makeResearch(again.deps)(ctx)).summary, /already written \(4 lines and the brief\)/);
  assert.ok(ctx.lines.some((l) => /not researching again/.test(l)));
});

test('each line spends only its share: its remaining budget is its share, and its tools refuse once it is used', async () => {
  const ctx = await makeCtx();
  let seen: { before: number; after: number; refused: string } | null = null;
  const { deps, around } = team({});
  around(async (opts) => {
    if (opts.playbook !== 'research-changes') return;
    const before = await opts.ctx.remainingBudgetUsd();
    await opts.ctx.addCost(0.4, 'model');
    const refused = await opts.tools[0].run({ url: 'https://x.example.com' }).then(() => 'ran', (e: Error) => e.message);
    seen = { before, after: await opts.ctx.remainingBudgetUsd(), refused };
  });
  await makeResearch(deps)(ctx);
  assert.deepEqual(seen, { before: 0.4, after: 0, refused: "This line's share of the research budget is used. Do not call more tools; write up what you have." });
  const row = await one<any>("SELECT * FROM research_lines WHERE test_id = ? AND line = 'changes'", ctx.test.id);
  assert.deepEqual(pick(row, 'cost_usd', 'budget_usd'), { cost_usd: 0.4, budget_usd: 0.4 });
  assert.ok(ctx.lines.some((l) => /^\[what changed\]/.test(l)));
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

test('a small budget runs one general agent with the research playbook, and almost nothing records skipped lines; the brief is written either way', async () => {
  const ctx = await makeCtx({ budget: 2 });
  const { deps, calls, briefs } = team({ research: { notes: [{ kind: 'pain', claim: 'Guess: owners hate double bookings.', source_url: null }] } });
  const result = await makeResearch(deps)(ctx);
  assert.deepEqual(calls.map((c) => c.playbook), ['research']);
  assert.equal(calls[0].input.open_source_search_available, false);
  assert.equal(briefs.length, 1);
  assert.equal((await notesOf(ctx.test.id))[0].line, null, 'a single pass is not tagged with a team line');
  assert.equal((await linesOf(ctx.test.id))[0].line, 'general');
  assert.match(result.summary, /Research in one pass/);

  const poor = await makeCtx({ budget: 1.1 });
  const skipped = team({});
  await makeResearch(skipped.deps)(poor);
  assert.equal(skipped.calls.length, 0);
  assert.equal((await linesOf(poor.test.id))[0].status, 'skipped');
  assert.equal(skipped.briefs[0].input.lines[0].status, 'skipped');
});

test('after a pivot the pass belongs to the hypothesis, the lines research it, and page comes next', async () => {
  const ctx = await makeCtx({ hypothesis: true });
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'An old note.', confidence: 'guess', created_at: now() });
  const { deps, calls } = team({ 'research-buyers': { notes: [{ kind: 'pain', claim: 'An old note.', source_url: null }, { kind: 'buyer', claim: 'Guess: salon managers buy.', source_url: null }] } });
  assert.equal((await makeResearch(deps)(ctx)).next, 'page');
  assert.equal(calls[0].input.active_hypothesis.pain, 'Double bookings and no-shows.');
  assert.deepEqual(calls[0].input.notes_already_written.map((n: any) => n.claim), ['An old note.']);
  const mine = await all<any>('SELECT * FROM research_notes WHERE test_id = ? AND hypothesis_id = ?', ctx.test.id, ctx.hypothesis!.id);
  assert.ok(!mine.some((n) => n.claim === 'An old note.'), 'a repeated claim is not stored again');
  assert.equal((await briefOf(ctx.test.id))!.pass_key, ctx.hypothesis!.id);
});

test('notes written before research ran as a team are kept: only the brief is written', async () => {
  const ctx = await makeCtx();
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'From the old single pass.', confidence: 'guess', created_at: now() });
  const { deps, calls, briefs } = team({});
  assert.match((await makeResearch(deps)(ctx)).summary, /Notes were already written; wrote the brief/);
  assert.equal(calls.length, 0);
  assert.equal(briefs.length, 1);
});

test('two attempts at once write each line once and the brief once', async () => {
  const ctx = await makeCtx();
  const { deps, around } = team({});
  around(barrier(8));
  const stage = makeResearch(deps);
  await Promise.all([stage(ctx), stage(ctx)]);
  assert.equal((await linesOf(ctx.test.id)).length, 4);
  assert.equal((await all('SELECT id FROM research_briefs WHERE test_id = ?', ctx.test.id)).length, 1);
  const claims = (await notesOf(ctx.test.id)).map((n) => n.claim);
  assert.equal(claims.length, new Set(claims).size);
});

test('without an Exa key the lines get no web tools and the run says so; with one, a single run gets search and read on one log', async () => {
  const ctx = await makeCtx();
  const { deps, calls } = team({});
  delete deps.webTools;
  await makeResearch({ ...deps, exaApiKey: '' })(ctx);
  assert.ok(calls.every((c) => c.tools.length === 0 && c.input.web_tools_available === false));
  assert.ok(ctx.lines.some((l) => /EXA_API_KEY is not set/.test(l)));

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
  const osTool = tool('find_open_source', async () => (returned.forEach((r) => found.set(r.fullName.toLowerCase(), r)), 'projects'));
  let osLog: ReadLog | null = null;
  const { deps, calls, around } = team(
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
    { openSource: (_c, log) => ((osLog = log), { tool: osTool, found }), capability: async () => tool('find_capability', async () => 'capabilities') },
  );
  around(async (opts) => {
    if (opts.playbook !== 'research-building-blocks') return;
    await opts.tools.find((t: AgentTool) => t.name === 'find_open_source').run({ query: 'memory' });
    for (const r of returned) osLog!.set(normalizeUrl(r.url), { url: r.url, title: `${r.fullName} on GitHub`, via: 'search' });
  });
  const result = await makeResearch(deps)(ctx);

  const bb = calls.find((c) => c.playbook === 'research-building-blocks');
  assert.deepEqual(bb.tools.map((t: AgentTool) => t.name), ['web_search', 'find_capability', 'find_open_source']);
  assert.deepEqual(pick(bb.input, 'capability_search_available', 'open_source_search_available'), { capability_search_available: true, open_source_search_available: true });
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
