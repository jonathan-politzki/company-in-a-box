import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, getTest, insert, newId, now } from '../db';
import type { AgentTool } from '../llm';
import { normalizeUrl, type ReadLog } from '../tools/exa';
import type { Hypothesis, ResearchNote, StageContext, Test } from '../types';
import type { GithubRepo } from '../tools/github';
import { defaultTools, makeResearch, type ResearchOutput as FullOutput } from './research';

/** What the fake model returns; foundations are optional here so the older cases stay short. */
type ResearchOutput = Omit<FullOutput, 'foundations'> & Partial<Pick<FullOutput, 'foundations'>>;

after(closeDb);

async function makeCtx(hypothesis: Hypothesis | null = null): Promise<StageContext & { lines: string[] }> {
  const t = now();
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), idea: 'Scheduling software for mobile dog groomers', status: 'active', stage: 'research', budget_usd: 5, spent_usd: 0, cycle: 0, created_at: t, updated_at: t });
  const row = (await getTest(id)) as Test;
  const lines: string[] = [];
  return { test: row, hypothesis, runId: 'r_1', lines, log: (l) => void lines.push(l), addCost: async () => {}, remainingBudgetUsd: async () => 5 };
}

const hyp = async (testId: string): Promise<Hypothesis> => {
  const row = { id: newId('h'), test_id: testId, parent_id: null, version: 2, status: 'active' as const, pain: 'Double bookings', offer: 'A booking page', success_criteria: '3 of 40', kill_criteria: '0 of 40', rationale: 'r', created_at: now() };
  const icp = { summary: 'Owners of grooming vans', titles: ['Owner'], seniorities: [], industries: [], companySizes: [], locations: ['United States'], keywords: [] };
  await insert('hypotheses', { ...row, icp_json: JSON.stringify(icp), angles_json: '[]' });
  return { ...row, icp, angles: [] };
};

/** A fake agent: "reads" the given URLs through the log, then returns the given output. */
function fakes(read: string[], output: ResearchOutput) {
  const seen: any[] = [];
  const log: ReadLog = new Map();
  const tool: AgentTool = { name: 'web_search', description: '', inputSchema: {}, run: async () => '' };
  return {
    seen,
    deps: {
      tools: () => ({ tools: [tool], log }),
      openSource: () => null,
      runAgent: (async (opts: any) => {
        seen.push(opts);
        for (const url of read) log.set(normalizeUrl(url), { url, title: 'Title from the page', via: 'read' });
        return output;
      }) as any,
    },
  };
}

test('a note is sourced only when its URL was read in this run; the rest are guesses', async () => {
  const ctx = await makeCtx();
  const { deps, seen } = fakes(['https://groomsoft.com/pricing'], {
    summary: 'Found one competitor.',
    notes: [
      { kind: 'competitor', claim: 'GroomSoft charges $59 a month.', source_url: 'https://www.groomsoft.com/pricing/', source_title: null },
      { kind: 'pain', claim: 'Groomers complain about no-shows.', source_url: 'https://forum.example.com/never-read', source_title: 'A thread' },
      { kind: 'buyer', claim: 'Guess: the owner buys the software.', source_url: null, source_title: null },
      { kind: 'buyer', claim: 'guess: the owner buys the software.', source_url: null, source_title: null },
    ],
  });
  const result = await makeResearch(deps)(ctx);

  const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id', ctx.test.id);
  assert.deepEqual(notes.map((n) => n.confidence), ['sourced', 'guess', 'guess']);
  assert.equal(notes[0].source_title, 'Title from the page');
  assert.equal(notes[1].source_url, 'https://forum.example.com/never-read');
  assert.equal(notes[2].source_url, null);
  assert.equal(notes[0].hypothesis_id, null);

  assert.equal(result.next, 'hypothesize');
  assert.match(result.summary, /3 research notes: 1 sourced from 1 pages read, 2 guesses/);
  assert.ok(ctx.lines.some((l) => /not read in this run/.test(l)));

  assert.equal(seen[0].playbook, 'research');
  assert.equal(seen[0].input.idea, ctx.test.idea);
  assert.equal(seen[0].input.active_hypothesis, null);
  assert.equal(seen[0].tools.length, 1);
  assert.ok(seen[0].minBudgetUsd > 0);
});

test('after a pivot the research is about the active hypothesis, and page comes next', async () => {
  const ctx = await makeCtx();
  ctx.hypothesis = await hyp(ctx.test.id);
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, kind: 'pain', claim: 'An old note.', confidence: 'guess', created_at: now() });
  const { deps, seen } = fakes([], {
    summary: 'Nothing new.',
    notes: [
      { kind: 'pain', claim: 'An old note.', source_url: null, source_title: null },
      { kind: 'trend', claim: 'Guess: mobile grooming is growing.', source_url: null, source_title: null },
    ],
  });
  const result = await makeResearch(deps)(ctx);

  assert.equal(result.next, 'page');
  assert.equal(seen[0].input.active_hypothesis.pain, 'Double bookings');
  assert.deepEqual(seen[0].input.notes_already_written.map((n: any) => n.claim), ['An old note.']);
  const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id', ctx.test.id);
  assert.equal(notes.length, 2, 'a repeated claim is not stored again');
  assert.equal(notes[1].hypothesis_id, ctx.hypothesis.id);
  assert.equal(seen[0].input.tool_turns_available, 10);
  assert.equal(notes[1].confidence, 'guess');
});

test('without an Exa key the default tools are empty and the run says so', async () => {
  const ctx = await makeCtx();
  let given: any;
  const stage = makeResearch({
    tools: (c) => defaultTools(c, ''),
    openSource: () => null,
    runAgent: (async (opts: any) => {
      given = opts;
      return { summary: 'No web.', notes: [{ kind: 'other', claim: 'Guess: something.', source_url: 'https://made-up.example.com', source_title: null }] };
    }) as any,
  });
  await stage(ctx);
  assert.deepEqual(given.tools, []);
  assert.equal(given.input.web_tools_available, false);
  assert.ok(ctx.lines.some((l) => /EXA_API_KEY is not set/.test(l)));
  assert.equal((await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ?', ctx.test.id))[0].confidence, 'guess');
});

test('with an Exa key the default tools are search and read, sharing one log', async () => {
  const ctx = await makeCtx();
  const { tools, log } = defaultTools(ctx, 'a-key');
  assert.deepEqual(tools.map((t) => t.name), ['web_search', 'read_page']);
  assert.equal(log.size, 0);
});

// --- Safe to repeat: the engine may run the stage again for the same step after a crash.

test('the first pass is not repeated once its notes are written', async () => {
  const ctx = await makeCtx();
  const first = fakes([], { summary: 'One guess.', notes: [{ kind: 'buyer', claim: 'Guess: the owner buys.', source_url: null, source_title: null }] });
  await makeResearch(first.deps)(ctx);

  const again = makeResearch({ tools: first.deps.tools, openSource: () => null, runAgent: (async () => assert.fail('the model must not be called again')) as any });
  const result = await again(ctx);
  assert.equal(result.next, 'hypothesize');
  assert.match(result.summary, /already written \(1 notes\)/);
  assert.equal((await all('SELECT id FROM research_notes WHERE test_id = ?', ctx.test.id)).length, 1);
  assert.ok(ctx.lines.some((l) => /not researching again/.test(l)));
});

test('a pass for a new hypothesis runs even though the first pass wrote notes, and is itself not repeated', async () => {
  const ctx = await makeCtx();
  await insert('research_notes', { id: newId('n'), test_id: ctx.test.id, hypothesis_id: null, kind: 'pain', claim: 'From the first pass.', confidence: 'guess', created_at: now() });
  ctx.hypothesis = await hyp(ctx.test.id);
  const output: ResearchOutput = { summary: 'About the new customer.', notes: [{ kind: 'buyer', claim: 'Guess: salon managers buy.', source_url: null, source_title: null }] };
  const first = fakes([], output);
  assert.equal((await makeResearch(first.deps)(ctx)).next, 'page');
  assert.equal(first.seen.length, 1);

  const second = fakes([], output);
  const result = await makeResearch(second.deps)(ctx);
  assert.equal(second.seen.length, 0);
  assert.equal(result.next, 'page');
  assert.match(result.summary, /hypothesis v2 was already written/);
  assert.equal((await all('SELECT id FROM research_notes WHERE test_id = ?', ctx.test.id)).length, 2);
});

test('two attempts at once write the notes of the pass once', async () => {
  const ctx = await makeCtx();
  const log: ReadLog = new Map();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let waiting = 0;
  const stage = makeResearch({
    tools: () => ({ tools: [], log }),
    openSource: () => null,
    runAgent: (async () => {
      if (++waiting === 2) release();
      await gate;
      return { summary: 's', notes: [{ kind: 'pain', claim: `Guess: claim.`, source_url: null, source_title: null }] };
    }) as any,
  });
  const [a, b] = await Promise.all([stage(ctx), stage(ctx)]);
  assert.equal(a.next, 'hypothesize');
  assert.equal(b.next, 'hypothesize');
  assert.equal((await all('SELECT id FROM research_notes WHERE test_id = ?', ctx.test.id)).length, 1);
  assert.equal([a, b].filter((r) => /already written by an earlier attempt/.test(r.summary)).length, 1);
});

test('notes keep the order the model gave them', async () => {
  const ctx = await makeCtx();
  const claims = Array.from({ length: 12 }, (_, i) => `Guess: claim number ${i}.`);
  const { deps } = fakes([], { summary: 's', notes: claims.map((claim) => ({ kind: 'other' as const, claim, source_url: null, source_title: null })) });
  await makeResearch(deps)(ctx);
  const stored = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY created_at, id', ctx.test.id);
  assert.deepEqual(stored.map((n) => n.claim), claims);
});

// --- Direction A: open-source projects the product could be built on.

const gh = (fullName: string, over: Partial<GithubRepo> = {}): GithubRepo => ({
  fullName, url: `https://github.com/${fullName}`, description: 'A memory layer for agents', homepage: null, language: 'Python', topics: ['agents'],
  stars: 4200, forks: 300, openIssues: 12, licenseSpdx: 'Apache-2.0', ownerType: 'Organization', createdAt: '2025-01-01T00:00:00Z', pushedAt: '2026-11-01T00:00:00Z', archived: false, isFork: false, ...over,
});

/** A fake agent that "calls" find_open_source: the given projects land in the tool's record and the read log. */
function withOpenSource(returned: GithubRepo[], output: FullOutput) {
  const seen: any[] = [];
  const log: ReadLog = new Map();
  const found = new Map<string, GithubRepo>();
  const tool: AgentTool = { name: 'find_open_source', description: '', inputSchema: {}, run: async () => '' };
  return {
    seen,
    deps: {
      tools: () => ({ tools: [], log }),
      openSource: () => ({ tool, found }),
      runAgent: (async (opts: any) => {
        seen.push(opts);
        for (const r of returned) {
          found.set(r.fullName.toLowerCase(), r);
          log.set(normalizeUrl(r.url), { url: r.url, title: `${r.fullName} on GitHub`, via: 'search' });
        }
        return output;
      }) as any,
    },
  };
}

test('the agent is given find_open_source, and the projects it names are stored, attached as foundations and noted with their licence class', async () => {
  const ctx = await makeCtx();
  const { deps, seen } = withOpenSource([gh('Mem0ai/Mem0'), gh('acme/gpl-thing', { licenseSpdx: 'AGPL-3.0', stars: 900 }), gh('someone/unlicensed', { licenseSpdx: null })], {
    summary: 'Found projects.',
    notes: [{ kind: 'buyer', claim: 'Guess: platform teams buy.', source_url: null, source_title: null }],
    foundations: [
      { full_name: 'mem0ai/mem0', reason: 'It already stores and retrieves memories; the product would add the dashboard.' },
      { full_name: 'https://github.com/acme/gpl-thing/', reason: 'A second option.' },
      { full_name: 'someone/unlicensed', reason: 'Close, but unlicensed.' },
      { full_name: 'made/up', reason: 'The model invented this one.' },
      { full_name: 'another/extra', reason: 'A fourth.' },
    ],
  });
  const result = await makeResearch(deps)(ctx);

  assert.deepEqual(seen[0].tools.map((t: AgentTool) => t.name), ['find_open_source']);
  assert.equal(seen[0].input.open_source_search_available, true);
  assert.equal(seen[0].input.web_tools_available, false);
  assert.ok(seen[0].input.tool_turns_available > 0);

  const attached = await all<any>("SELECT r.full_name, r.license_class, r.stars, tr.relation, tr.reason FROM test_repos tr JOIN repos r ON r.id = tr.repo_id WHERE tr.test_id = ? ORDER BY r.full_name", ctx.test.id);
  assert.deepEqual(attached.map((a) => [a.full_name, a.license_class, a.relation]), [
    ['acme/gpl-thing', 'restricted', 'foundation'],
    ['mem0ai/mem0', 'permissive', 'foundation'],
    ['someone/unlicensed', 'none', 'foundation'],
  ]);
  assert.match(attached[1].reason, /stores and retrieves/);

  const notes = await all<ResearchNote>("SELECT * FROM research_notes WHERE test_id = ? AND kind = 'technology' ORDER BY created_at", ctx.test.id);
  assert.equal(notes.length, 3);
  assert.equal(notes[0].source_url, 'https://github.com/Mem0ai/Mem0');
  assert.equal(notes[0].confidence, 'sourced', 'the project was returned by the tool in this run');
  assert.match(notes[0].claim, /Mem0ai\/Mem0 \(4200 GitHub stars; Apache-2\.0 licence, class permissive\)/);
  assert.match(notes[1].claim, /class restricted/);
  assert.match(notes[2].claim, /no licence, class none/);
  assert.ok(ctx.lines.some((l) => /made\/up was not returned by find_open_source/.test(l)), 'a project the tool never returned is left out');
  assert.match(result.summary, /could be built on: Mem0ai\/Mem0 \(permissive\), acme\/gpl-thing \(restricted\), someone\/unlicensed \(none\)/);
  assert.equal(result.next, 'hypothesize');
});

test('a repeated pass attaches nothing twice, and no foundations means no repo rows', async () => {
  const ctx = await makeCtx();
  const first = withOpenSource([gh('solo/project')], { summary: 's', notes: [{ kind: 'other', claim: 'Guess: x.', source_url: null, source_title: null }], foundations: [{ full_name: 'solo/project', reason: 'Fits.' }] });
  await makeResearch(first.deps)(ctx);
  const again = withOpenSource([gh('solo/project')], { summary: 's', notes: [], foundations: [{ full_name: 'solo/project', reason: 'Fits.' }] } as any);
  await makeResearch(again.deps)(ctx);
  assert.equal(again.seen.length, 0);
  assert.equal((await all('SELECT repo_id FROM test_repos WHERE test_id = ?', ctx.test.id)).length, 1);

  const other = await makeCtx();
  const none = withOpenSource([gh('unused/one')], { summary: 's', notes: [{ kind: 'other', claim: 'Guess: y.', source_url: null, source_title: null }], foundations: [] });
  await makeResearch(none.deps)(other);
  assert.equal((await all('SELECT repo_id FROM test_repos WHERE test_id = ?', other.test.id)).length, 0);
  assert.equal((await all("SELECT id FROM repos WHERE full_name = 'unused/one'")).length, 0);
});
