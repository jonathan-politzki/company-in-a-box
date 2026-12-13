import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findToken, hashToken } from './access/auth';
import { cli, HELP, parseArgs, parseIdeas, publicPort, repeated, startProcess, UsageError } from './cli';
import { config } from './core/config';
import { sendingStopped } from './core/control';
import { all, closeDb, count, initDb, insert, newId, now, one, run } from './core/db';
import { requestApproval } from './core/gate';
import { savePlaybookVersion } from './model/playbooks';
import { deps } from './server';
import { fileCandidate } from './portfolio/ideas';
import type { IdeaCandidate, Repo, Test } from './core/types';

assert.equal(config.isTest, true, 'run with PIVOT_ENV=test');

const scratch = mkdtempSync(join(tmpdir(), 'pivot-cli-'));

// No test reaches a sending provider: pausing campaigns is a fake.
let pauseResult = { paused: 0, failed: [] as string[] };
let pauseCalls = 0;
deps.pauseActiveCampaigns = async () => {
  pauseCalls++;
  return pauseResult;
};

/** Run one command and return what it printed. */
async function pivot(...argv: string[]): Promise<string> {
  const lines: string[] = [];
  assert.equal(await cli(argv, { out: (l) => lines.push(l) }), 0);
  return lines.join('\n');
}
/** Each argv is refused as a usage error. */
const usage = async (...argvs: string[][]) => {
  for (const argv of argvs) await assert.rejects(pivot(...argv), UsageError, argv.join(' '));
};
/** The text matches every pattern. */
const has = (text: string, ...res: RegExp[]) => res.forEach((re) => assert.match(text, re));
const queuedJobs = (testId: string) => count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND status = 'queued'", testId);
const n = (sql: string, ...params: string[]) => count(`SELECT COUNT(*)::int AS n FROM ${sql}`, ...params);
const testRows = (out: string) => out.split('\n').filter((l) => /^t_/.test(l));

const TABLES = ['test_senders', 'sender_releases', 'sending_identities', 'panel_responses', 'test_repos', 'idea_candidates', 'repo_snapshots', 'playbook_versions', 'events', 'messages', 'approvals', 'learnings', 'effects', 'llm_calls', 'runs', 'jobs', 'variants', 'pages', 'domains', 'prospects', 'research_notes', 'hypotheses', 'tests', 'repos', 'suppression', 'api_tokens', 'provider_state', 'settings'];
beforeEach(async () => {
  await initDb();
  for (const t of TABLES) await run(`DELETE FROM ${t}`);
  await run("DELETE FROM workspaces WHERE id <> 'ws_default'");
});
after(async () => {
  await closeDb();
  rmSync(scratch, { recursive: true, force: true });
});

const theTest = async (slug: string) => (await one<Test>('SELECT * FROM tests WHERE slug = ?', slug))!;

describe('argument parsing', () => {
  test('positionals, flags with values, =, and yes/no flags', () => {
    const cases: [string[], { args: string[]; flags: Record<string, string> }][] = [
      [['a', 'b c', '--note', 'looks fine', 'd'], { args: ['a', 'b c', 'd'], flags: { note: 'looks fine' } }],
      [['--budget=12.5', 'x'], { args: ['x'], flags: { budget: '12.5' } }],
      [['--response', '{"id":"a=b"}'], { args: [], flags: { response: '{"id":"a=b"}' } }],
      // A yes/no flag does not swallow the word after it.
      [['--uncertain', 'invoice-chaser'], { args: ['invoice-chaser'], flags: { uncertain: 'true' } }],
      [['--needs', '--takeoff', '--page', '2'], { args: [], flags: { needs: 'true', takeoff: 'true', page: '2' } }],
      [['start', 'c_1', '--desk', '--license-reviewed', 'x'], { args: ['start', 'c_1', 'x'], flags: { desk: 'true', 'license-reviewed': 'true' } }],
      // A value flag at the end, or before another flag, is empty rather than taking the flag as its value.
      [['--note', '--out', 'dir'], { args: [], flags: { note: '', out: 'dir' } }],
      [['--budget'], { args: [], flags: { budget: '' } }],
      // Everything after -- is a positional, so an idea may start with dashes.
      [['--budget', '3', '--', '--weird idea', '--x'], { args: ['--weird idea', '--x'], flags: { budget: '3' } }],
      [[], { args: [], flags: {} }],
    ];
    for (const [argv, want] of cases) assert.deepEqual(parseArgs(argv), want, argv.join(' '));
  });

  test('repeated flags are collected in order', () => {
    assert.deepEqual(repeated(['set', '--fact', 'one', '--name', 'Jo', '--fact=two', '--fact', 'three'], 'fact'), ['one', 'two', 'three']);
    assert.deepEqual(repeated(['--fact', '--name', 'Jo'], 'fact'), [], 'a flag with nothing after it gives nothing');
    assert.deepEqual(repeated(['--facts', 'x', '--', '--fact', 'y'], 'fact'), []);
  });

  test('ideas from a file: one per line, blanks, comments and list markers dropped', () => {
    const text = '# my list\n\n- A CRM for dog walkers\n2. Payroll for farms\r\n   \n* Bookkeeping for bands\n10) Scheduling for clinics\nPlain idea - with a dash\n';
    assert.deepEqual(parseIdeas(text), ['A CRM for dog walkers', 'Payroll for farms', 'Bookkeeping for bands', 'Scheduling for clinics', 'Plain idea - with a dash']);
    assert.deepEqual(parseIdeas('\n\n# only a comment\n'), []);
  });

  test('help, unknown commands and the public port', async () => {
    for (const argv of [[], ['help'], ['list', '--help']]) assert.equal(await pivot(...argv), HELP);
    const words = ['api', 'public', 'worker', 'serve', 'migrate', 'import', 'effects', 'resolve', 'queue', 'breakers', 'breaker reset', 'graduate', 'domain add', 'domain activate', 'token create', 'token revoke', 'pivot stop', 'pivot start'];
    // The four ways in, and whose the sender facts are.
    words.push('pivot check', 'pivot report', 'pivot promote', 'pivot discover', 'pivot ideas', 'pivot idea start', 'pivot idea dismiss', 'pivot repos index', 'pivot repo add', 'pivot repo start', 'pivot sender show', 'pivot sender set');
    for (const word of words) assert.ok(HELP.includes(word), `help does not mention ${word}`);
    has(HELP, /Facts are your own true statements/, /sends nothing/);
    await assert.rejects(pivot('frobnicate'), /Unknown command "frobnicate"/);
    await assert.rejects(pivot('toString'), /Unknown command "toString"/);
    const saved = process.env.PUBLIC_PORT;
    try {
      for (const [value, port] of [[undefined, 4748], ['9001', 9001], ['nope', 4748]] as const) {
        if (value === undefined) delete process.env.PUBLIC_PORT;
        else process.env.PUBLIC_PORT = value;
        assert.equal(publicPort(), port);
      }
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_PORT;
      else process.env.PUBLIC_PORT = saved;
    }
  });
});

describe('ideas and tests', () => {
  test('new starts a test and queues its first stage; it says a worker is needed', async () => {
    has(await pivot('new', 'A CRM for dog walkers', '--budget', '12'), /Started test a-crm-for-dog-walkers/, /budget \$12\.00/, /worker must be running/);
    const t = await theTest('a-crm-for-dog-walkers');
    assert.equal(t.budget_usd, 12);
    assert.equal(await queuedJobs(t.id), 1);
    await usage(['new'], ['new', 'x', '--budget', 'lots'], ['new', 'x', '--budget', '-1']);
  });

  test('import starts one test per line of a file', async () => {
    const file = (name: string, text: string) => (writeFileSync(join(scratch, name), text), join(scratch, name));
    const ideas = file('ideas.txt', '# batch one\nPayroll for farms\n\n- Bookkeeping for bands\npayroll for FARMS\nScheduling for clinics\n');
    has(await pivot('import', ideas, '--budget', '2'), /Started 3 tests/, /1 repeat skipped/, /worker must be running/);
    assert.deepEqual((await all<{ idea: string }>('SELECT idea FROM tests ORDER BY created_at, id')).map((t) => t.idea), ['Payroll for farms', 'Bookkeeping for bands', 'Scheduling for clinics']);
    assert.equal(await n('tests WHERE budget_usd = 2'), 3);
    assert.equal(await n("jobs WHERE kind = 'stage'"), 3);

    await usage(['import'], ['import', join(scratch, 'missing.txt')], ['import', file('empty.txt', '# nothing\n\n')]);
    await assert.rejects(pivot('import', file('long.txt', `Fine idea\n${'x'.repeat(4001)}\n`)), /Idea 2 is longer/);
    assert.equal(await n('tests'), 3, 'a refused file starts nothing');
  });

  test('list shows the funnel, puts takeoffs and tests that need you first, and filters', async () => {
    assert.match(await pivot('list'), /No tests yet/);
    for (const idea of ['Quiet idea', 'Rocket idea', 'Stuck idea']) await pivot('new', idea);
    await run("UPDATE tests SET stage = 'signal', signal_score = 0.14, desk_score = 81, takeoff_at = ? WHERE id = ?", now(), (await theTest('rocket-idea')).id);
    await pivot('pause', 'stuck-idea', 'Out', 'of', 'budget');

    const out = await pivot('list');
    has(out, /3 ideas: 1 being scored, 0 scored and waiting, 1 of \d+ in the market, 1 taken off, 0 concluded\./, /1 test waiting on you/, /Send mode: dry run/);
    const rows = testRows(out);
    assert.equal(rows.length, 3);
    has(rows[0], /rocket-idea .*TAKEOFF .* 81 .*14%/);
    has(rows[1], /stuck-idea .*NEEDS YOU: paused/);
    has(rows[2], /quiet-idea/);

    assert.equal(testRows(await pivot('list', '--needs')).length, 1);
    const takeoffs = await pivot('list', '--takeoff');
    assert.ok(takeoffs.includes('rocket-idea') && !takeoffs.includes('quiet-idea'));
    assert.match(await pivot('list', '--q', 'quiet'), /quiet-idea/);
    assert.match(await pivot('list', '--status', 'concluded'), /No tests match/);
    assert.match(await pivot('list', '--limit', '1'), /Page 1 of 3 \(3 tests\)/);
    await usage(['list', '--sort', 'alphabetical'], ['list', '--status', 'weird']);
  });

  test('status shows scores, the signal in words, the open job and why the test is waiting', async () => {
    await pivot('new', 'Invoice chaser');
    const t = await theTest('invoice-chaser');
    await run("UPDATE tests SET desk_score = 72, desk_score_reason = 'Clear buyer.' WHERE id = ?", t.id);
    const out = await pivot('status', 'invoice-chaser');
    has(
      out,
      /invoice-chaser {2}\(t_/,
      /Desk {6}72 of 100: Clear buyer\./,
      /Signal {4}No email has been sent/,
      /Job {7}queued, due .* attempt 0 of 3/,
      /Now {7}Queued\. It starts as soon as a worker is free/,
    );
    assert.equal(await pivot('status', t.id), out, 'by id or by slug');
    await usage(['status'], ['status', 'nope']);
  });

  test('run queues the job and says plainly that it did not run it', async () => {
    await pivot('new', 'Run me');
    const t = await theTest('run-me');
    const later = new Date(Date.now() + 3600_000).toISOString();
    await run('UPDATE jobs SET run_at = ? WHERE test_id = ?', later, t.id);
    has(await pivot('run', 'run-me'), /Queued the research stage of run-me to run now\. This command does not run it\./, /worker must be running/);
    assert.ok((await one<{ run_at: string }>('SELECT run_at FROM jobs WHERE test_id = ?', t.id))!.run_at < later);
    assert.equal(await n('runs'), 0);

    await pivot('pause', 'run-me');
    await assert.rejects(pivot('run', 'run-me'), /paused/);
    await usage(['run']);
  });

  test('pause, resume with budget and conclude', async () => {
    await pivot('new', 'Life cycle');
    assert.match(await pivot('pause', 'life-cycle', 'thinking', 'it', 'over'), /Paused life-cycle/);
    let t = await theTest('life-cycle');
    assert.deepEqual([t.status, t.pause_reason], ['paused', 'thinking it over']);
    assert.equal(await queuedJobs(t.id), 0);

    assert.match(await pivot('resume', 'life-cycle', '--add-budget', '3'), /Resumed life-cycle\. Budget \$8\.00/);
    assert.equal(await queuedJobs(t.id), 1);

    await usage(['conclude', 'life-cycle', 'maybe', 'x'], ['conclude', 'life-cycle', 'pull']);
    assert.match(await pivot('conclude', 'life-cycle', 'no_pull', 'Nobody', 'cared'), /Concluded life-cycle: no pull/);
    t = await theTest('life-cycle');
    assert.deepEqual([t.verdict, t.verdict_reason], ['no_pull', 'Nobody cared']);
    await usage(['conclude', 'life-cycle', 'pull', 'again'], ['pause', 'life-cycle'], ['resume', 'life-cycle']);
  });

  test('graduate writes the folder it names', async () => {
    await pivot('new', 'Grad idea');
    const dir = join(scratch, 'grad-out');
    const out = await pivot('graduate', 'grad-idea', '--out', dir);
    assert.ok(out.includes(`Graduated grad-idea to ${dir}`));
    assert.match(out, /README\.md/);
    assert.ok(existsSync(join(dir, 'README.md')) && existsSync(join(dir, 'private', 'contacts.csv')));
    await assert.rejects(pivot('graduate', 'grad-idea', '--out', dir), /already exists/);
  });

  test('domains: add is pending, activate is a separate step, list and remove', async () => {
    await pivot('new', 'Domain idea');
    assert.match(await pivot('domain', 'list'), /No custom domains/);
    has(
      await pivot('domain', 'add', 'domain-idea', 'WWW.Acme-Co.com'),
      /Attached www\.acme-co\.com to domain-idea as pending\. Nothing is served on it yet\./,
      /pivot domain activate domain-idea www\.acme-co\.com/,
    );
    assert.match(await pivot('domain', 'list'), /www\.acme-co\.com\s+pending\s+domain-idea/);
    assert.match(await pivot('domain', 'activate', 'domain-idea', 'www.acme-co.com'), /is active/);
    assert.match(await pivot('domain', 'list', 'domain-idea'), /www\.acme-co\.com\s+active/);
    await usage(
      ['domain', 'add', 'domain-idea', 'https://bad'],
      ['domain', 'add', 'domain-idea'],
      ['domain', 'activate', 'domain-idea', 'other.acme-co.com'],
      ['domain', 'add', 'nope', 'x.acme-co.com'],
      ['domain', 'frob'],
    );
    assert.match(await pivot('domain', 'remove', 'domain-idea', 'www.acme-co.com'), /Removed/);
    assert.equal(await n('domains'), 0);
  });
});

describe('decisions', () => {
  async function batch() {
    await pivot('new', 'Batch idea');
    const t = await theTest('batch-idea');
    await run("UPDATE tests SET stage = 'awaiting_approval' WHERE id = ?", t.id);
    await run("UPDATE jobs SET status = 'done' WHERE test_id = ?", t.id);
    const pid = newId('p');
    await insert('prospects', { id: pid, test_id: t.id, name: 'Ada Park', title: 'Founder', company: 'Studio', email: 'ada@studio.example', source: 'manual', source_id: '1', status: 'queued', created_at: now() });
    const mid = newId('m');
    await insert('messages', { id: mid, test_id: t.id, prospect_id: pid, direction: 'out', channel: 'email', subject: 'Quick question', body: 'Hi Ada,\n\nWorth a look?', status: 'held', created_at: now() });
    const a = await requestApproval({ testId: t.id, kind: 'send_batch', summary: 'Send 1 email', payload: { messageIds: [mid], variantIds: [], pageId: null } });
    return { t, a, mid };
  }

  test('approvals prints every email in full; approve queues the send', async () => {
    assert.match(await pivot('approvals'), /Nothing is waiting for you/);
    const { t, a } = await batch();
    has(await pivot('approvals'), /Send mode: dry run/, /To: {6}Ada Park, Founder at Studio <ada@studio\.example>/, /Subject: Quick question/, /Worth a look\?/, new RegExp(`pivot approve ${a.id}`));
    assert.match(await pivot('list'), /NEEDS YOU: approval/);

    assert.match(await pivot('approve', a.id, '--note', 'fine'), /Approved\. Dry run: 1 email will be recorded as a dry run and nothing is sent\./);
    assert.equal((await theTest('batch-idea')).stage, 'send');
    assert.equal(await queuedJobs(t.id), 1);
    await usage(['approve', a.id], ['approve'], ['reject', 'a_missing']);
  });

  test('reject cancels the held emails', async () => {
    const { a, mid } = await batch();
    assert.match(await pivot('reject', a.id, '--note', 'too pushy'), /Rejected\. The held emails were cancelled/);
    assert.equal((await one<{ status: string }>('SELECT status FROM messages WHERE id = ?', mid))!.status, 'cancelled');
    const t = await theTest('batch-idea');
    assert.equal(t.status, 'paused');
    assert.match(t.pause_reason ?? '', /too pushy/);
  });

  test('learnings are grouped by topic', async () => {
    assert.match(await pivot('learnings'), /Nothing learned yet/);
    await insert('learnings', { id: newId('l'), workspace_id: 'ws_default', scope: 'global', test_id: null, topic: 'messaging', text: 'Questions beat claims', evidence: '4/20 vs 1/20', created_at: now() });
    assert.match(await pivot('learnings'), /MESSAGING\n {2}- Questions beat claims\n {6}evidence: 4\/20 vs 1\/20\n {6}applies to all tests/);
  });
});

describe('outside actions and the system', () => {
  async function stuck() {
    await pivot('new', 'Stuck send');
    const t = await theTest('stuck-send');
    await run("UPDATE tests SET status = 'paused', stage = 'send', pause_reason = 'It is not known whether it happened' WHERE id = ?", t.id);
    await run("UPDATE jobs SET status = 'dead', last_error = 'timed out', finished_at = ? WHERE test_id = ?", now(), t.id);
    const key = `instantly.campaign.create:${t.id}:A`;
    await insert('effects', { id: newId('e'), idempotency_key: key, kind: 'instantly.campaign.create', provider: 'instantly', test_id: t.id, status: 'uncertain', error: 'timed out', created_at: now() });
    await insert('effects', { id: newId('e'), idempotency_key: 'exa.search:1', kind: 'exa.search', provider: 'exa', test_id: t.id, status: 'done', response_json: '{}', cost_usd: 0.01, created_at: new Date(Date.now() - 1000).toISOString() });
    return { t, key };
  }

  test('effects lists the ledger; --uncertain shows what to check and how to resolve', async () => {
    assert.match(await pivot('effects'), /Nothing in the ledger yet/);
    assert.match(await pivot('effects', '--uncertain'), /No outside action has an unknown outcome/);
    const { key } = await stuck();
    has(await pivot('effects'), /UNCERTAIN instantly\.campaign\.create/, /DONE {6}exa\.search/);
    const out = await pivot('effects', '--uncertain');
    assert.ok(!out.includes('exa.search') && out.includes(`pivot resolve '${key}' done`));
    assert.match(out, /Open Instantly/);
    assert.match(await pivot('effects', '--uncertain', '--test', 'stuck-send'), /UNCERTAIN/);
    assert.match(await pivot('list'), /NEEDS YOU: resolve/);
  });

  test('resolve settles an uncertain effect; the owner then resumes the test', async () => {
    const { t, key } = await stuck();
    await assert.rejects(pivot('resume', 'stuck-send'), /Resolve it first/);
    await usage(
      ['resolve'],
      ['resolve', key],
      ['resolve', key, 'maybe'],
      ['resolve', key, 'done', '--response', '{not json'],
      ['resolve', key, 'failed', '--response', '{"id":1}'],
      ['resolve', 'no-such-key', 'done'],
    );
    await assert.rejects(pivot('resolve', 'exa.search:1', 'failed'), /is done, not uncertain/);
    assert.equal(await n("effects WHERE status = 'uncertain'"), 1);

    has(await pivot('resolve', key, 'done', '--response', '{"id":"camp_1"}'), /Recorded: it happened/, /still paused\. Resume it: {2}pivot resume stuck-send/);
    const e = await one<{ status: string; response_json: string }>('SELECT status, response_json FROM effects WHERE idempotency_key = ?', key);
    assert.deepEqual(e, { status: 'done', response_json: '{"id":"camp_1"}' });
    assert.equal((await theTest('stuck-send')).status, 'paused');

    assert.match(await pivot('resume', 'stuck-send'), /Resumed stuck-send/);
    assert.equal(await queuedJobs(t.id), 1);
  });

  test('resolve failed lets the action run again', async () => {
    const { key } = await stuck();
    assert.match(await pivot('resolve', key, 'failed'), /did not happen\. Company in a Box will do it again/);
    assert.equal((await one<{ status: string }>('SELECT status FROM effects WHERE idempotency_key = ?', key))!.status, 'failed');
  });

  test('queue shows waiting, running and dead jobs', async () => {
    await stuck();
    await pivot('new', 'Another');
    has(await pivot('queue'), /Waiting {3}1 {2}\(1 due now\)/, /Running {3}0/, /Dead {6}1/, /Dead jobs/, /stuck-send\s+timed out/);
  });

  test('breakers lists them and breaker reset closes one', async () => {
    assert.match(await pivot('breakers'), /Every circuit breaker is closed/);
    await insert('provider_state', { provider: 'apollo', failures: 0, open_until: new Date(Date.now() + 60_000).toISOString(), updated_at: now() });
    await insert('provider_state', { provider: 'exa', failures: 2, window_started_at: now(), updated_at: now() });
    has(await pivot('breakers'), /apollo\s+OPEN until .*pivot breaker reset apollo/, /exa\s+closed, 2 recent failures/);
    assert.match(await pivot('breaker', 'reset', 'apollo'), /Reset the circuit breaker for apollo/);
    assert.equal(await n("provider_state WHERE provider = 'apollo'"), 0);
    assert.match(await pivot('breaker', 'reset', 'apollo'), /There was no circuit breaker/);
    await usage(['breaker', 'reset'], ['breaker', 'open', 'apollo']);
  });

  test('stop sets the switch with its reason and start clears it', async () => {
    await usage(['stop']);
    assert.equal(await sendingStopped(), null);
    pauseCalls = 0;
    pauseResult = { paused: 2, failed: ['Campaign "Vets A" (c_9): 500'] };
    has(
      await pivot('stop', 'Bounces', 'look', 'wrong'),
      /ALL SENDING IS STOPPED: Bounces look wrong/,
      /pivot start/,
      /2 campaigns paused\./,
      /1 campaign could NOT be paused\. Pause it at the provider by hand, now:\n {2}- Campaign "Vets A" \(c_9\): 500/,
    );
    assert.equal(pauseCalls, 1);
    pauseResult = { paused: 0, failed: [] };
    assert.equal(await sendingStopped(), 'Bounces look wrong');
    await pivot('new', 'Any idea');
    assert.match(await pivot('list'), /ALL SENDING IS STOPPED: Bounces look wrong/);
    assert.match(await pivot('system'), /ALL SENDING IS STOPPED/);

    has(await pivot('start'), /Sending is allowed again/, /stay paused/);
    assert.equal(await sendingStopped(), null);
    assert.match(await pivot('start'), /Sending was not stopped/);
  });
});

describe('playbooks', () => {
  test('list, history and rollback', async () => {
    has(await pivot('playbook', 'list'), /research\s+as shipped/, /outreach\s+as shipped/);

    const v2 = await savePlaybookVersion('research', '# Research\nTwo.\n', { note: 'second' });
    const v3 = await savePlaybookVersion('research', '# Research\nThree.\n', { note: 'third' });
    assert.match(await pivot('playbook', 'list'), new RegExp(`research\\s+2 changes, in force: ${v3.id}`));

    const history = (await pivot('playbook', 'history', 'research')).split('\n');
    assert.match(history[0], /research: 3 versions, newest first/);
    assert.match(history[1], new RegExp(`${v3.id}.*IN FORCE.*third`));
    assert.match(history[2], new RegExp(`${v2.id}.*second`));
    assert.match(history[3], /shipped\s+the shipped file/);

    assert.match(await pivot('playbook', 'rollback', 'research'), new RegExp(`research rolled back to ${v2.id}\\. That text is in force now`));
    assert.equal((await one<{ content: string }>('SELECT content FROM playbook_versions ORDER BY created_at DESC, id DESC LIMIT 1'))!.content, '# Research\nTwo.\n');
    assert.match(await pivot('playbook', 'rollback', 'research', '--to', 'shipped'), /rolled back to shipped/);
    assert.match(await pivot('playbook', 'list'), /research\s+4 changes.*same text as shipped/);

    await usage(
      ['playbook'],
      ['playbook', 'history'],
      ['playbook', 'history', 'no-such-playbook'],
      ['playbook', 'rollback'],
      ['playbook', 'rollback', 'research', '--to', 'pb_missing'],
      ['playbook', 'rollback', 'screen'],
    );
  });
});

describe('people', () => {
  test('suppress adds the address to the never-contact list and never prints it', async () => {
    const out = await pivot('suppress', 'Ada@Studio.example', '--reason', 'unsubscribe');
    assert.match(out, /Added to the never-contact list/);
    assert.ok(!/ada@/i.test(out));
    assert.deepEqual(await one('SELECT email, reason FROM suppression'), { email: 'ada@studio.example', reason: 'unsubscribe' });
    assert.match(await pivot('suppress', 'ada@studio.example'), /already on the never-contact list/);
    await usage(['suppress'], ['suppress', 'not-an-address'], ['suppress', 'a@b.example', '--reason', 'because'], ['suppress', 'a@b.example', 'c@d.example']);
  });

  test('forget removes the person and prints counts only', async () => {
    await pivot('new', 'People idea');
    const t = await theTest('people-idea');
    const p = newId('p');
    await insert('prospects', { id: p, test_id: t.id, name: 'Ada Park', first_name: 'Ada', title: 'Founder', company: 'Studio', email: 'Ada@Studio.example', linkedin_url: 'https://linkedin.example/ada', source: 'apollo', source_id: '1', status: 'replied', raw_json: '{"phone":"555 0100"}', created_at: now() });
    await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: p, direction: 'out', channel: 'email', subject: 'Ada, a question', body: 'Hi Ada', status: 'sent', sent_at: now(), created_at: now() });
    await insert('messages', { id: newId('m'), test_id: t.id, prospect_id: p, direction: 'in', channel: 'email', body: 'Call me, Ada', status: 'received', classification: 'positive', external_id: 'r1', created_at: now() });
    await insert('events', { id: newId('e'), test_id: t.id, kind: 'signup', data_json: '{"email":"ada@studio.example"}', created_at: now() });

    const out = await pivot('forget', 'ada@studio.example');
    has(out, /1 contact record emptied/, /1 message from them: text removed/, /1 message to them: text removed/, /1 sign-up deleted/, /added to the never-contact list/);
    assert.ok(!/ada/i.test(out), 'no name or address in the output');

    const row = (await one<Record<string, unknown>>('SELECT * FROM prospects WHERE id = ?', p))!;
    assert.deepEqual([row.name, row.first_name, row.email, row.linkedin_url, row.title, row.raw_json, row.status, row.company], [null, null, null, null, null, null, 'replied', 'Studio']);
    assert.deepEqual((await all<{ body: string }>('SELECT body FROM messages WHERE test_id = ?', t.id)).map((m) => m.body), ['[removed]', '[removed]']);
    assert.equal(await n("events WHERE test_id = ? AND kind = 'signup'", t.id), 0);
    assert.equal(await n("suppression WHERE email = 'ada@studio.example'"), 1);

    has(await pivot('forget', 'ada@studio.example'), /0 contact records emptied/, /already on the never-contact list/);
    await usage(['forget'], ['forget', 'nope']);
  });
});

describe('access tokens', () => {
  test('create prints the token once and stores only its hash; list and revoke', async () => {
    const out = await pivot('token', 'create', 'my', 'laptop');
    const token = /\bpvt_[A-Za-z0-9_-]+/.exec(out)?.[0];
    assert.ok(token, 'the token is printed');
    assert.equal(out.split(token).length, 2, 'exactly once');
    assert.match(out, /only time it is shown/);
    const row = (await one<{ id: string; token_hash: string; label: string; workspace_id: string }>('SELECT * FROM api_tokens'))!;
    assert.deepEqual([row.token_hash, row.label, row.workspace_id], [hashToken(token), 'my laptop', 'ws_default']);
    assert.equal((await findToken(token))!.id, row.id);

    const listed = await pivot('token', 'list');
    has(listed, new RegExp(`${row.id}\\s+ws_default\\s+live`), /my laptop/);
    assert.ok(!listed.includes(token) && !listed.includes(row.token_hash), 'list never shows the token or its hash');

    assert.match(await pivot('token', 'revoke', row.id), /Revoked/);
    assert.equal(await findToken(token), undefined);
    assert.match(await pivot('token', 'list'), /revoked/);
    await usage(['token', 'revoke', row.id], ['token', 'revoke'], ['token', 'create'], ['token']);
  });

  test('--workspace makes the workspace if needed and scopes commands to it', async () => {
    assert.match(await pivot('token', 'create', 'acme', '--workspace', 'ws_acme'), /for workspace ws_acme/);
    assert.equal(await n("workspaces WHERE id = 'ws_acme'"), 1);
    await assert.rejects(pivot('token', 'create', 'x', '--workspace', 'Bad Id'), /workspace id/);

    await pivot('new', 'Acme only idea', '--workspace', 'ws_acme');
    assert.equal((await theTest('acme-only-idea')).workspace_id, 'ws_acme');
    assert.match(await pivot('list', '--workspace', 'ws_acme'), /acme-only-idea/);
    assert.match(await pivot('list'), /No tests yet/);
    await usage(['status', 'acme-only-idea'], ['pause', 'acme-only-idea']);
    assert.match(await pivot('status', 'acme-only-idea', '--workspace', 'ws_acme'), /Acme only idea/);
  });
});

// These close the database when they shut down, so they come last.
describe('processes', () => {
  test('migrate connects, applies migrations and reports them', async () => {
    assert.match(await pivot('migrate'), /The database is up to date: \d+ migrations? applied \(001_init\.sql/);
  });

  test('`api` serves the dashboard API and health checks, runs no worker, and shuts down cleanly', async () => {
    await pivot('new', 'Served idea');
    const p = await startProcess('api', { apiPort: 0, host: '127.0.0.1' });
    try {
      assert.equal(p.worker, null);
      assert.equal(p.servers.length, 1);
      const base = p.servers[0].url;
      assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true, role: 'api' });
      assert.equal((await fetch(`${base}/readyz`)).status, 200);
      const tests = (await (await fetch(`${base}/api/tests`)).json()) as { tests: { slug: string }[] };
      assert.deepEqual(tests.tests.map((t) => t.slug), ['served-idea']);
      assert.match(await (await fetch(`${base}/metrics`)).text(), /pivot_queue_depth 1/);
      const page = await fetch(`${base}/p/served-idea`, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' } });
      assert.equal(page.headers.get('x-frame-options'), 'DENY', 'public routes are not mounted: this is the dashboard shell');
    } finally {
      await p.shutdown(2000);
    }
    await assert.rejects(fetch(`${p.servers[0].url}/healthz`), 'the server no longer accepts connections');
    await p.shutdown(); // a second call is harmless
  });

  test('`public` serves only the public edge', async () => {
    const p = await startProcess('public', { publicPort: 0, host: '127.0.0.1' });
    try {
      assert.equal(p.worker, null);
      const base = p.servers[0].url;
      assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true, role: 'public' });
      for (const path of ['/api/status', '/metrics', '/']) assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    } finally {
      await p.shutdown(2000);
    }
  });

  test('`worker` listens on nothing, queues the system jobs, and stops when told', async () => {
    // A worker refuses to start without a model key (src/core/preflight.ts). Nothing here calls the model.
    const savedKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    await assert.rejects(startProcess('worker'), /cannot start/, 'configuration is checked before any job is claimed');
    process.env.ANTHROPIC_API_KEY = 'test-key-never-used';
    const p = await startProcess('worker');
    try {
      assert.equal(p.servers.length, 0);
      assert.ok(p.worker?.id);
      await p.worker!.idle();
      // The allocator ran once and queued its next run.
      assert.equal(await n("jobs WHERE kind = 'system.allocate' AND status = 'done'"), 1);
      assert.equal(await n("jobs WHERE kind = 'system.allocate' AND status = 'queued'"), 1);
    } finally {
      await p.shutdown(2000);
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
    }
    assert.equal(readFileSync(join(config.root, 'scripts', 'pivot'), 'utf8').includes('spawnSync'), false, 'the launcher runs in-process so signals reach Company in a Box');
  });
});

describe('the paths: desk checks, discovery, ideas from the market, open-source projects, the sender', () => {
  // The desk report and a GitHub read are other modules' work: fakes here. The repo index and the sender profile are database only.
  let report: unknown = null;
  const added: string[] = [];
  const realDesk = deps.deskReport;
  const realAdd = deps.addRepo;
  beforeEach(() => {
    report = null;
    added.length = 0;
    deps.deskReport = async () => {
      if (report instanceof Error) throw report;
      return report;
    };
    deps.addRepo = async (fullName) => {
      added.push(fullName);
      return mkRepo(fullName, { stars: 1234 });
    };
  });
  after(() => {
    deps.deskReport = realDesk;
    deps.addRepo = realAdd;
  });

  async function mkRepo(fullName: string, over: Record<string, unknown> = {}): Promise<Repo> {
    const t = now();
    await insert('repos', { id: newId('rp'), full_name: fullName, url: `https://github.com/${fullName}`, description: `About ${fullName}`, stars: 1000, forks: 50, license_spdx: 'MIT', license_class: 'permissive', status: 'scored', first_seen_at: t, fetched_at: t, ...over });
    return (await one<Repo>('SELECT * FROM repos WHERE full_name = ?', fullName))!;
  }
  const kindOf = async (kind: string) => (await one<Test>('SELECT * FROM tests WHERE kind = ?', kind))!;

  test('check queues a desk-only test and says a worker must be running', async () => {
    const out = await pivot('check', 'Chase overdue invoices for small agencies', '--budget', '2');
    const t = await theTest('chase-overdue-invoices-for-small-agencies');
    assert.deepEqual([t.desk_only, t.kind, t.budget_usd], [1, 'idea', 2]);
    assert.equal(await count("SELECT COUNT(*)::int AS n FROM jobs WHERE test_id = ? AND kind = 'stage' AND status = 'queued'", t.id), 1);
    has(out, /Started a desk check/, /sends nothing/, /A worker must be running/, /pivot report chase-overdue/);
    await usage(['check']);
  });

  test('discover starts a discovery test and says who it will write as', async () => {
    const out = await pivot('discover', 'Heads of operations at US freight brokers');
    const t = await kindOf('discovery');
    assert.deepEqual([t.idea, t.desk_only], ['Heads of operations at US freight brokers', 0]);
    has(out, /Nothing is sent until you approve it/, /No sender profile is set/, /A worker must be running/);

    await pivot('sender', 'set', '--name', 'Jo Park', '--role', 'Founder', '--fact', 'I ran dispatch at a freight broker for six years.');
    assert.match(await pivot('discover', 'Controllers at US construction firms'), /written as Jo Park, Founder, using only the 1 fact you entered/);
    await usage(['discover']);
  });

  test('report prints the desk report with the synthetic panel fenced off; promote moves only a finished check', async () => {
    await pivot('check', 'Chase overdue invoices');
    const t = await theTest('chase-overdue-invoices');
    await usage(['promote', t.slug]);
    await run("UPDATE tests SET stage = 'desk_done', desk_score = 64, panel_score = 41 WHERE id = ?", t.id);
    await insert('hypotheses', { id: newId('h'), test_id: t.id, version: 1, status: 'active', icp_json: JSON.stringify({ summary: 'Heads of operations at freight brokers', titles: ['COO'] }), pain: 'Retyping paperwork', offer: 'An agent', angles_json: '[]', success_criteria: '3 positive replies in 30 sends', kill_criteria: '0 in 30', rationale: 'r', created_at: now() });
    report = {
      verdict: 'promising',
      reasons: ['The desk score is 64 of 100, at or above 60.'],
      desk: { score: 64, summary: 'A clear buyer.', factors: [{ factor: 'buyer', rating: 4, max: 5, reason: 'Easy to name.' }], forActiveHypothesis: true },
      buyer: { summary: 'Owners of small agencies', icp: { titles: ['Founder'] }, notes: [] },
      competitors: [{ claim: 'Chaser does this for $59 a month.', charges: '$59 a month', source_url: 'https://chaser.example/pricing', source_title: 'Pricing', guess: false }, { claim: 'Probably spreadsheets.', source_url: null, source_title: null, guess: true }],
      panel: { synthetic: true, score: 41, summary: 'Synthetic panel.', tallies: { seats: 8, hasPain: { yes: 5, somewhat: 2, no: 1 }, wouldReply: { yes: 1, maybe: 4, no: 3 }, angles: [{ angle: 'cash', count: 6 }] }, topObjections: [{ label: 'Already has a tool', count: 3, example: 'We use Chaser.' }], quotes: [{ name: 'Dana', title: 'Founder', company: 'a 12-person agency', quote: 'I would read that.' }] },
      marketTest: { success_criteria: '3 positive replies in 30 sends', kill_criteria: '0 in 30', note: 'Only real people count.' },
    };
    const out = await pivot('report', t.slug);
    has(
      out,
      /VERDICT   PROMISING   \(a desk verdict: no real person has been asked\)/,
      /Desk score  64 of 100: A clear buyer\./,
      /buyer     4 of 5  Easy to name\./,
      /Chaser does this for \$59 a month\.  \(charges: \$59 a month\)  \[Pricing, https:\/\/chaser\.example\/pricing\]/,
      /Probably spreadsheets\.  \[guess: no page backs this\]/,
      /Proves it  3 positive replies in 30 sends/,
      /pivot promote chase-overdue-invoices/,
    );
    const fence = out.slice(out.indexOf('=== SYNTHETIC PANEL'), out.indexOf('=== end of synthetic panel ==='));
    has(
      fence,
      /Not market evidence/,
      /8 synthetic respondents\.  Synthetic score 41 of 100/,
      /Has the pain \(synthetic\) +yes 5, somewhat 2, no 1 +of 8/,
      /Already has a tool \(3 of 8\): "We use Chaser\."/,
      /"I would read that\."  \[synthetic: Dana, Founder, a 12-person agency\]/,
    );
    assert.ok(!out.slice(0, out.indexOf('=== SYNTHETIC PANEL')).includes('I would read that'), 'no synthetic quote appears outside the fence');

    assert.match(await pivot('list', '--needs'), /NEEDS YOU: read report/);
    has(await pivot('list'), /1 desk check finished and waiting for you to read/, /PANEL is the synthetic panel's read/);
    assert.match(await pivot('status', t.slug), /Kind      idea, desk check only/);

    has(await pivot('promote', t.slug), /Promoted chase-overdue-invoices/, /Nothing is sent until you approve the batch/);
    const promoted = await theTest(t.slug);
    assert.deepEqual([promoted.stage, promoted.desk_only], ['awaiting_capacity', 0]);
    await usage(['promote', t.slug]);
  });

  test('report says so when there is no report to read, and invents no verdict', async () => {
    await pivot('check', 'Chase overdue invoices');
    report = new Error('the panel module is half written');
    has(
      await pivot('report', 'chase-overdue-invoices'),
      /NOT FINISHED: the desk check is still at "research"/,
      /The report could not be read: The desk report could not be built: the panel module is half written/,
      /VERDICT   none yet/,
      /Synthetic panel  not asked\./,
    );
    await usage(['report', 'no-such-test']);
  });

  test('ideas lists candidates with their evidence; idea start and dismiss act on one', async () => {
    assert.match(await pivot('ideas'), /No ideas from the market yet/);
    await pivot('discover', 'Heads of operations at US freight brokers');
    const source = await kindOf('discovery');
    const r = await mkRepo('acme/tool');
    const a = await fileCandidate({ source: 'discovery', sourceTestId: source.id, dedupeKey: 'retyping', title: 'Retyping carrier paperwork', idea: 'An agent that reads carrier paperwork', evidence: [{ kind: 'reply', text: 'We retype every rate confirmation.' }], score: 80 });
    const b = await fileCandidate({ source: 'repo', repoId: r.id, dedupeKey: r.full_name, title: 'acme/tool', idea: 'Sell acme/tool', evidence: [{ kind: 'repo', text: '1,000 stars' }], score: 55 });

    const out = await pivot('ideas');
    has(
      out,
      /2 new ideas from the market \(1 from discovery, 1 from open-source projects\)/,
      new RegExp(`${a.id}  discovery  score 80  new`),
      /a real person wrote: "We retype every rate confirmation\."/,
      /Project acme\/tool: 1,000 stars, licence MIT \(permissive\)/,
    );
    assert.ok(out.indexOf(a.id) < out.indexOf(b.id), 'strongest evidence first');
    const repoOnly = await pivot('ideas', '--source', 'repo');
    assert.ok(repoOnly.includes(b.id) && !repoOnly.includes(a.id));
    await usage(['ideas', '--source', 'email']);

    assert.match(await pivot('idea', 'start', a.id, '--desk'), /Started a desk check from that idea/);
    const t = (await one<Test>('SELECT * FROM tests WHERE candidate_id = ?', a.id))!;
    assert.deepEqual([t.desk_only, t.parent_test_id], [1, source.id]);
    assert.match(await pivot('idea', 'start', a.id), /already started from that idea/);
    assert.match(await pivot('status', t.slug), /From      the discovery test heads-of-operations-at-us-freight, idea "Retyping carrier paperwork"/);
    assert.match(await pivot('status', source.slug), /1 idea came out of this discovery test/);

    assert.match(await pivot('idea', 'dismiss', b.id), /Dismissed/);
    assert.equal((await one<IdeaCandidate>('SELECT * FROM idea_candidates WHERE id = ?', b.id))!.status, 'dismissed');
    await usage(['idea', 'dismiss', b.id], ['idea', 'dismiss', a.id], ['idea', 'start', 'c_nope'], ['idea', 'start']);
    assert.match(await pivot('ideas'), /No ideas match/);
    assert.match(await pivot('ideas', '--all'), /dismissed/);
  });

  test('repos lists the index with licences in plain words; repos index queues one run', async () => {
    assert.match(await pivot('repos'), /No open-source projects indexed yet/);
    await mkRepo('acme/gap', { gtm_gap_score: 90, gtm_gap_reason: 'Loved, with no pricing page.', stars_per_day: 3.26, stars: 500, has_commercial_offering: 0 });
    await mkRepo('acme/big', { gtm_gap_score: 20, stars_per_day: 40, stars: 90000, license_spdx: 'AGPL-3.0', license_class: 'restricted', has_commercial_offering: 1 });
    await mkRepo('acme/bare', { license_spdx: null, license_class: 'none', stars: 2000 });

    const out = await pivot('repos');
    has(
      out,
      /3 projects indexed: 1 permissive, 1 restricted, 1 with no licence\. Sorted by go-to-market gap\./,
      /acme\/gap +500 +3\.3 +90 MIT \(permissive\) +no/,
      /Loved, with no pricing page\./,
      /acme\/big +90,000 +40 +20 AGPL-3\.0 \(restricted\) +yes/,
      /none: No licence: nobody has the right to use, change or sell this code/,
    );
    assert.ok(out.indexOf('acme/gap') < out.indexOf('acme/big'));
    const byStars = await pivot('repos', '--sort', 'stars');
    assert.ok(byStars.indexOf('acme/big') < byStars.indexOf('acme/bare') && byStars.indexOf('acme/bare') < byStars.indexOf('acme/gap'));
    const restricted = await pivot('repos', '--license', 'restricted');
    assert.ok(restricted.includes('acme/big') && !restricted.includes('acme/gap '));
    await usage(['repos', '--sort', 'forks'], ['repos', '--license', 'gpl'], ['repos', 'refresh']);

    assert.match(await pivot('repos', 'index'), /Queued a refresh[\s\S]*A worker must be running/);
    assert.match(await pivot('repos', 'index'), /already queued or running/);
    assert.equal(await n("jobs WHERE kind = 'system.repo_index'"), 1);
  });

  test('repo add reads one project; repo start makes one repo test and holds the licence rules', async () => {
    assert.match(await pivot('repo', 'add', 'https://github.com/Acme/New-Tool'), /Added acme\/new-tool: 1,234 stars, licence MIT \(permissive\)/);
    assert.deepEqual(added, ['acme/new-tool']);
    await usage(['repo', 'add', 'https://gitlab.com/acme/tool'], ['repo', 'add']);
    assert.equal(added.length, 1);

    has(await pivot('repo', 'start', 'acme/new-tool', '--desk'), /Started a desk check to take acme\/new-tool to market/, /independent of the project and its maintainers/);
    const t = await kindOf('repo');
    assert.equal(t.desk_only, 1);
    assert.match(await pivot('repo', 'start', 'acme/new-tool'), /already has a test here/);
    assert.equal(await n("tests WHERE kind = 'repo'"), 1);
    assert.match(await pivot('status', t.slug), /Kind      open-source project acme\/new-tool, licence MIT \(permissive\), desk check only/);
    assert.match(await pivot('list', '--kind', 'repo'), /repo/);
    await usage(['list', '--kind', 'survey']);

    await mkRepo('acme/bare', { license_spdx: null, license_class: 'none' });
    await mkRepo('acme/agpl', { license_spdx: 'AGPL-3.0', license_class: 'restricted' });
    await assert.rejects(pivot('repo', 'start', 'acme/bare', '--license-reviewed'), /no licence/);
    await assert.rejects(pivot('repo', 'start', 'acme/agpl'), /Read the licence/);
    assert.match(await pivot('repo', 'start', 'acme/agpl', '--license-reviewed'), /Started a test to take acme\/agpl to market/);
    await usage(['repo', 'start', 'acme/missing']);

    assert.match(await pivot('repo', 'dismiss', 'acme/bare'), /Dismissed acme\/bare/);
    assert.ok(!(await pivot('repos')).includes('acme/bare'));
  });

  test("sender show and set: the owner's own facts, kept as written", async () => {
    assert.match(await pivot('sender', 'show'), /No sender profile yet[\s\S]*Only you enter them/);
    // The second: no name yet.
    await usage(['sender', 'set'], ['sender', 'set', '--role', 'Founder'], ['sender', 'set', '--name', 'Jo', '--role', 'Founder', '--fact'], ['sender', 'set', 'Jo', '--role', 'Founder']);
    assert.equal(await n("settings WHERE key LIKE 'sender_profile%'"), 0);

    const out = await pivot('sender', 'set', '--name', 'Jo Park', '--role', 'Founder', '--company', 'Company in a Box Labs', '--fact', 'I ran dispatch at a regional freight broker for six years.', '--fact', 'I live in Austin, Texas.');
    has(out, /Saved\. Outreach is written as:/, /1\. I ran dispatch at a regional freight broker for six years\./, /2\. I live in Austin, Texas\./, /may be repeated to strangers as true/);

    // Flags left out keep their value; any --fact replaces all facts.
    await pivot('sender', 'set', '--role', 'Founder and CEO');
    has(await pivot('sender', 'show'), /Name     Jo Park/, /Role     Founder and CEO/, /2\. I live in Austin, Texas\./);
    await pivot('sender', 'set', '--fact', 'I started two logistics companies.');
    const shown = await pivot('sender', 'show');
    assert.match(shown, /1\. I started two logistics companies\./);
    assert.ok(!shown.includes('Austin'));

    // The sender module's own limits come back as a usage error, and nothing changes.
    await usage(['sender', 'set', '--fact', 'See https://example.com for more about me.']);
    assert.match(await pivot('sender', 'show'), /1\. I started two logistics companies\./);
    // Another workspace has its own.
    assert.match(await pivot('sender', 'show', '--workspace', 'ws_other'), /No sender profile yet/);
  });
});

describe('sending mailboxes', () => {
  test('senders: sync, list, assign, release, retire, and status says where a test sends from', async () => {
    await pivot('new', 'Bookkeeping for bands');
    const t = await theTest('bookkeeping-for-bands');
    const real = deps.syncIdentities;
    deps.syncIdentities = async () => {
      for (const email of ['ops@band-books.test', 'me@my-own-company.test']) {
        await insert('sending_identities', { id: newId('si'), workspace_id: 'ws_default', provider: 'instantly', email, domain: email.split('@')[1], status: 'ready', daily_limit: 20, warmup_score: 90, created_at: now() });
      }
      return { added: ['a', 'b'], updated: 0, missing: [], ready: 2 };
    };
    const saved = config.protectedDomains;
    config.protectedDomains = ['my-own-company.test'];
    try {
      assert.match(await pivot('senders'), /No mailboxes yet/);
      assert.match(await pivot('senders', 'sync'), /2 new, 2 ready\. Nothing was changed in Instantly/);
      has(await pivot('senders'), /Protected domains \(never send\): my-own-company\.test/, /me@my-own-company\.test\s+PROTECT/, /refused: a test without its own mailbox sends nothing/);

      assert.match(await pivot('status', t.slug), /Sends from NO MAILBOX/);
      await assert.rejects(pivot('senders', 'assign', t.slug, '--email', 'me@my-own-company.test'), /protected/);
      assert.match(await pivot('senders', 'assign', t.slug), /sends from ops@band-books\.test \(domain band-books\.test\)/);
      assert.match(await pivot('status', t.slug), /Sends from ops@band-books\.test \(this test's own mailbox, domain band-books\.test\), ready/);
      assert.match(await pivot('senders'), /ops@band-books\.test\s+ready\s+90\s+0\/20\s+bookkeeping-for-bands/);
      assert.match(await pivot('senders', 'release', t.slug), /no longer sends from ops@band-books\.test\. It sent nothing from it, so the domain is free now/);
      assert.match(await pivot('senders', 'retire', 'ops@band-books.test', '--reason', 'burned'), /Retired ops@band-books\.test/);
      await usage(['senders', 'frob'], ['senders', 'assign']);
    } finally {
      deps.syncIdentities = real;
      config.protectedDomains = saved;
    }
  });
});
