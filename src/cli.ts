// The `pivot` command. Run as: npm run pivot -- <command>
// Processes that stay up (api, public, worker, serve) and one-shot commands that read or change the database and exit.
// A one-shot command never runs a stage itself: `pivot run` queues the job; a worker does the work.

import { companyYaml, readPlan, planSchema } from './company/runs/company-plan';
import { launchCompanies } from './company/runs/companies';
import { decomposeBrainDump } from './company/architect';
import { exportOpenSourceCompanyRepo, forkOpenSourceCompany, listExampleCompanyTemplates } from './company/genome';
import { serveMcpStdio } from './company/mcp-server';
import { launchMiniCompanyFromWedge, runPopulationHunt } from './company/population';
import { buildExecutiveDigest } from './company/swipe-and-digest';
import { studyModeLive } from './market/studies';
import { generateJson } from './model/llm';
import { memoNow, QUESTIONS, recommendationName } from './market/memo';
import { intakeOf, linksIn } from './market/intake';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createToken, DEFAULT_WORKSPACE, ensureWorkspace, listTokens, revokeToken, type Principal } from './access/auth';
import { config } from './core/config';
import { allowSending, sendingStopped } from './core/control';
import { all, closeDb, initDb, one } from './core/db';
import { resolveEffect, type EffectRow } from './core/effects';
import { createTest, createTests, ensureSystemJobs, HANDLERS, pauseTest, resumeTest, runNow } from './core/engine';
import { decide } from './core/gate';
import { graduate } from './company/runs/graduate';
import { resetBreaker } from './core/http';
import { queueStats } from './core/jobs';
import { log } from './core/log';
import { installNotifications } from './core/notify';
import { preflight, type Role } from './core/preflight';
import { KINDS, scoreboard, SORTS, type Sort } from './portfolio/scoreboard';
import { addMailboxSteps, DOMAIN_COOLDOWN_DAYS, READY_WARMUP_SCORE, senderLine } from './sending/senders';
import {
  activateDomain, addRepoByRef, assignByPerson, releaseByPerson, resumeMailbox, retireMailbox, sendingMailboxes, ApiError,
  approvalDetail, attachDomain, breakers, concludeByPerson, createApp, createPublicEdgeApp, deadJobs, deps as serverDeps,
  deskReportFor, detachDomain, dismissIdea, findTest, forgetPerson, ideaList, LICENSE_MEANING, needRepo, pendingIn,
  playbookDetail, playbookSummaries, promoteByPerson, queueRepoIndex, readSenderProfile, REPO_SORTS, repoList, rollBack,
  saveSenderProfile, startIdea, startRepoTest, startServer, startTest, statusReport, stopEverything, suppressAddress,
  systemReport, testDetail, whatToCheck, type DeskReportView, type Listening,
} from './server';
import { startWorker, type Worker } from './core/worker';
import type { Approval, Learning, Stage, Test, TestKind, TestStatus, Verdict } from './core/types';

export const HELP = `pivot: test business ideas against real people

Four ways in  (docs/PATHS.md)
  pivot new "<idea>" [--budget N]           an idea, taken to market: research, score, page, people, outreach you approve.
                                            The idea can be a sentence, a rough note, links you saw, or all of it:
                                            Company in a Box reads the links and restates the idea first
  pivot check "<idea>" [--budget N]         a desk check only: research, hypothesis, synthetic panel, score.
                                            Costs cents, sends nothing, and stops for you to read the report
  pivot discover "<who to ask>" [--budget N]
                                            no idea yet: ask a kind of person what their problems are.
                                            Their answers come back as ideas (pivot ideas)
  pivot repo start <owner/name> [--desk] [--license-reviewed]
                                            take an open-source project to market as its own company

Ideas and tests
  pivot import <file> [--budget N] [--desk] start a test for every line of a file (one idea per line)
  pivot list [--needs] [--takeoff] [--status S] [--stage S] [--kind idea|discovery|repo] [--q text] [--sort S] [--page N]
                                            the scoreboard: takeoffs first, then what waits on you
  pivot memo <test>                         the decision memo: go, reshape or kill, the seven questions answered with
                                            their sources, the strongest version of the idea, and the next step
  pivot report <test>                       the desk report: verdict, reasons, competitors, the buyer, the synthetic panel
  pivot promote <test>                      send a finished desk check on to the market
  pivot status <test>                       one test in detail
  pivot run <test>                          queue the test's next stage to run now (a worker must be running)
  pivot pause <test> [reason]               stop a test until you resume it
  pivot resume <test> [--add-budget N]      resume a paused test, optionally with more budget
  pivot conclude <test> <pull|no_pull|inconclusive> "<reason>"
  pivot graduate <test> [--out dir]         export a test as a company workspace
  pivot domain add <test> <hostname>        attach a custom domain (recorded as pending)
  pivot domain activate <test> <hostname>   say its DNS points here: serve the page on it
  pivot domain list [test]
  pivot domain remove <test> <hostname>

Ideas from the market
  pivot ideas [--source discovery|repo] [--status new|started|dismissed|all]
                                            problems people named and projects worth selling, with the evidence
  pivot idea start <id> [--desk] [--budget N] [--license-reviewed]
                                            start a test from one (--desk: a desk check only)
  pivot idea dismiss <id>
  pivot repos [--sort growth|gap|stars] [--license permissive|restricted|none] [--min-stars N] [--limit N]
                                            the index of open-source projects
  pivot repos index                         queue a refresh of the index (a worker must be running)
  pivot repo add <owner/name|url>           add one project to the index (reads GitHub)
  pivot repo dismiss <owner/name>           take a project out of the index

Who outreach comes from
  pivot sender show
  pivot sender set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]
                                            Facts are your own true statements about yourself, in your words.
                                            Outreach may repeat them to strangers as written and may claim
                                            nothing about you that is not here. Only you enter them.
                                            Flags you leave out keep their value; any --fact replaces all facts.

Sending mailboxes (one per test, one test per domain; docs/RUNBOOK.md)
  pivot senders                             every mailbox: domain, status, warm-up, the test holding it, sends today
  pivot senders sync                        read the mailboxes in Instantly (changes nothing there)
  pivot senders assign <test> [--email ..]  give a test its own mailbox: the best free one, or the one named
  pivot senders release <test>              take it back (a domain that sent cools down first)
  pivot senders retire <email> [--reason ..]
                                            take a mailbox out of use for good (a burned domain)
  pivot senders resume <email>              lift Company in a Box's own pause on a mailbox (after the safety governor)

Decisions
  pivot approvals                           what is waiting for your decision
  pivot approve <approval-id> [--note ..]   approve a batch or a playbook change
  pivot reject <approval-id> [--note ..]    reject it; held emails are cancelled
  pivot learnings                           what Company in a Box has learned across tests

Outside actions and the system
  pivot effects [--uncertain] [--test <test>]   the ledger of what Company in a Box did outside
  pivot resolve <key> done|failed [--response <json>]
                                            settle an action whose outcome was unknown, after checking the provider
  pivot queue                               waiting, running and dead jobs
  pivot breakers                            circuit breakers per provider
  pivot breaker reset <provider>            close a breaker after fixing the cause
  pivot stop "<reason>"                     stop ALL sending, everywhere, now, and pause running campaigns
  pivot start                               allow sending again
  pivot playbook list                       the prompt for each stage, and whether it has been changed
  pivot playbook history <name>             every version of one playbook, newest first
  pivot playbook rollback <name> [--to <version-id>]
                                            go back one version (or to a named one; "shipped" is the file)

People
  pivot suppress <email> [--reason manual|unsubscribe|bounce|replied]
                                            never contact this address again
  pivot forget <email>                      never contact it again AND remove what Company in a Box holds about that person

Access
  pivot token create <label> [--workspace ws_id]   print a new API token once (only its hash is stored)
  pivot token list
  pivot token revoke <token-id>

Processes & Company in a Box
  pivot company templates                   list built-in forkable open-source company templates
  pivot company export <test> [--out dir]   export a Mini-Company as a forkable, Dockerized Git repo (company.yaml)
  pivot company fork <path-or-template> [--localize city] [--budget N] [--desk]
                                            fork an Open-Source Company into a live Mini-Company
  pivot company dump "<brain dump>" [--max N]
                                            decompose a messy note/transcript into 1..10 Mini-Companies
  pivot population "<who>" [--geo city] [--max N] [--launch]
                                            run the Population-Backwards ("Follow the Money") needle funnel
  pivot digest                              print the 08:45 Above-the-Line daily executive digest
  pivot mcp                                 run the Company in a Box MCP server over stdio (Claude Desktop / Cursor)
  pivot fork <company.yaml> [--localize city] [--budget N]    start a fresh desk check from a local plan
  pivot publish <test> --out <folder>       stage a local company.yaml for review (no upload)
  pivot serve                               API, dashboard, public edge and a worker in one process (local use)
  pivot api                                 the dashboard and its API only           (PORT)
  pivot public                              the public edge only                     (PUBLIC_PORT)
  pivot worker                              job workers only
  pivot migrate                             connect, apply migrations, exit

<test> is a test's id or slug. Most commands take --workspace ws_id (default ${DEFAULT_WORKSPACE}).
`;

export class UsageError extends Error {}

/** Flags that never take a value. */
const BOOLEAN_FLAGS = new Set(['uncertain', 'needs', 'takeoff', 'all', 'help', 'desk', 'license-reviewed', 'launch']);

/** Splits argv into positionals and --flags. A flag takes the next word as its value, unless it is a yes/no flag. */
export function parseArgs(argv: string[]): { args: string[]; flags: Record<string, string> } {
  const args: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith('--') || a.length === 2) {
      args.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (eq > 0) flags[name] = a.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(name)) flags[name] = 'true';
    else flags[name] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : '';
  }
  return { args, flags };
}

/** Every value given for a flag that may be repeated (--fact "a" --fact "b"), in order. parseArgs keeps only the last. */
export function repeated(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    const a = argv[i];
    if (a === `--${name}`) {
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out.push(argv[++i]);
    } else if (a.startsWith(`--${name}=`)) out.push(a.slice(name.length + 3));
  }
  return out;
}

/** One idea per line. Blank lines and lines starting with # are skipped; a leading list marker is dropped. */
export function parseIdeas(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, '').trim())
    .filter(Boolean);
}

export interface Io {
  out: (line: string) => void;
}

function dollars(flag: string | undefined, name: string): number | undefined {
  if (flag === undefined) return undefined;
  const n = Number(flag);
  if (flag === '' || !Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} needs a dollar amount above 0`);
  return n;
}

const money = (n: number) => `$${n.toFixed(2)}`;
const pad = (s: unknown, w: number) => String(s).padEnd(w);
const padL = (s: unknown, w: number) => String(s).padStart(w);
const clip = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const indent = (s: string, by = '    ') => s.split('\n').map((l) => by + l).join('\n');
/** Break a paragraph into lines of at most `width` characters, at spaces. */
const wrap = (s: string, width = 100): string => {
  const lines: string[] = [];
  let line = '';
  for (const word of s.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join('\n');
};
const when = (iso: string | null) => (iso ? iso.replace('T', ' ').slice(0, 16) + ' UTC' : '-');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (x: number | null) => (x == null ? '-' : `${x * 100 < 9.95 ? Number((x * 100).toFixed(1)) : Math.round(x * 100)}%`);
const round = (x: number | null | undefined) => (x == null ? '-' : Math.round(x));
const of100 = (x: number | null | undefined, none: string) => (x == null ? none : `${Math.round(x)} of 100`);
const licence = (r: { license_spdx: string | null; license_class: string }) => `${r.license_spdx ?? 'none'} (${r.license_class})`;
const named = (t: { slug: string; id: string }) => `${t.slug}  (${t.id})`;
/** Said when a test starts from a long note or links: what happens to it, and that its name will change. */
const DROP_NOTE = (t: { id: string; dropped: string | null }) => {
  const n = linksIn(t.dropped ?? '').length;
  return `That is more than a short idea${n ? ` (${n} link${n === 1 ? '' : 's'})` : ''}, so Company in a Box first reads it${n ? ' and the links' : ''} and restates the idea in a few sentences. The test is then renamed after the idea; its id, ${t.id}, stays the same.`;
};
const words = (verdict: string) => verdict.replace('_', ' ');
/** One table row: a positive width pads the end, a negative one the start, none leaves the cell as is. A tail follows two spaces. */
const cols = (widths: number[], cells: unknown[], tail?: string) =>
  cells.map((c, i) => (widths[i] > 0 ? pad(c, widths[i]) : widths[i] < 0 ? padL(c, -widths[i]) : String(c))).join(' ') + (tail === undefined ? '' : `  ${tail}`);

function modeLine(): string {
  return config.sendMode === 'instantly'
    ? 'Send mode: LIVE (instantly). Approving a batch sends real email to real people.'
    : 'Send mode: dry run. Approving a batch records it and sends nothing.';
}

const WORKER_NOTE = 'A worker must be running for anything to happen: `pivot worker`, or `pivot serve` for everything in one process.';

/** The desk report as plain text. Everything from the synthetic panel is under one heading that says so. */
export function printDeskReport(out: (...lines: string[]) => void, t: Test, r: DeskReportView): void {
  const source = (c: { url: string | null; sourceTitle: string | null; guess: boolean }) =>
    c.guess || !c.url ? '[guess: no page backs this]' : `[${c.sourceTitle ? `${flat(c.sourceTitle)}, ` : ''}${c.url}]`;
  out(`Desk report: ${named(t)}`, indent(t.idea, '  '), '');
  if (!r.finished) out(`NOT FINISHED: the desk check is still at "${t.stage}". What follows is what is known so far.`);
  if (!r.available) out(`The report could not be read: ${r.unavailableReason ?? 'unknown reason'}  Below is what the stored rows say, with no verdict.`);
  out(`VERDICT   ${r.verdict ? `${r.verdictName!.toUpperCase()}   (a desk verdict: no real person has been asked)` : 'none yet'}`);
  for (const reason of r.reasons) out(`  - ${flat(reason)}`);
  out(`\nDesk score  ${of100(r.desk.score, 'not scored yet')}${r.desk.summary ? `: ${flat(r.desk.summary)}` : ''}`);
  for (const f of r.desk.factors) out(`  ${pad(f.factor, 9)} ${f.rating} of ${f.max}  ${flat(f.reason)}`);
  if (!r.desk.forActiveHypothesis) out('  (written for an earlier version of the hypothesis)');
  if (r.buyer) {
    const b = r.buyer;
    out(`\nThe buyer   ${b.summary ?? 'not written yet'}`);
    if (b.titles.length) out(`  Titles      ${b.titles.join(', ')}`);
    if (b.industries.length) out(`  Industries  ${b.industries.join(', ')}`);
    if (b.pain) out(`  What hurts  ${flat(b.pain)}`);
    if (b.offer) out(`  The offer   ${flat(b.offer)}`);
    for (const n of b.notes) out(`  - ${flat(n.claim)}  ${source(n)}`);
  }
  out(`\nUp against  ${r.competitors.length ? plural(r.competitors.length, 'competitor or substitute', 'competitors or substitutes') : 'nothing found by research'}`);
  for (const c of r.competitors) out(`  - ${flat(c.claim)}${c.charges ? `  (charges: ${c.charges})` : ''}  ${source(c)}`);
  out('');
  const p = r.panel;
  if (p) {
    const n = p.size;
    out('=== SYNTHETIC PANEL: made-up respondents played by a model. Not market evidence. ===');
    out(`  ${plural(n, 'synthetic respondent')}.  Synthetic score ${of100(p.score, 'none')}.`);
    out(`  Has the pain (synthetic)          yes ${p.hasPain.yes}, somewhat ${p.hasPain.somewhat}, no ${p.hasPain.no}   of ${n}`);
    out(`  Would reply to a cold email (synthetic)  yes ${p.wouldReply.yes}, maybe ${p.wouldReply.maybe}, no ${p.wouldReply.no}   of ${n}`);
    if (p.angles.length) out(`  Angle that landed (synthetic)     ${p.angles.map((a) => `${a.angle} ${a.count}`).join(', ')}`);
    if (p.objections.length) out('  Objections (synthetic)');
    for (const o of p.objections) {
      out(`    - ${o.label ? `${o.label} (${o.count} of ${n})${o.example ? ': ' : ''}` : ''}${o.example ? `"${clip(flat(o.example), 200)}"` : ''}`);
    }
    if (p.quotes.length) out('  In their words (synthetic, written by a model)');
    for (const q of p.quotes) {
      out(`    "${clip(flat(q.text), 300)}"  [synthetic: ${[q.name, q.title, q.company].filter(Boolean).join(', ') || 'a made-up respondent'}]`);
    }
    out('=== end of synthetic panel ===');
  } else out('Synthetic panel  not asked.');
  if (r.marketTest) {
    out('\nWhat a real market test would have to show', `  Proves it  ${r.marketTest.successCriteria ?? '-'}`);
    out(`  Kills it   ${r.marketTest.killCriteria ?? '-'}`, `  ${r.marketTest.note}`);
  }
  out('');
  if (t.stage === 'desk_done') out(`Nothing was sent. To get real evidence:  pivot promote ${t.slug}   To drop it:  pivot conclude ${t.slug} no_pull "<reason>"`);
  else if (!r.finished) out(WORKER_NOTE);
}

// ---------- one-shot commands ----------

type Handler = () => Promise<void>;
const own = <T>(table: Record<string, T>, key: string | undefined): T | undefined => (key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined);

/** Run one one-shot command. What the API refuses (ApiError) is a usage error here. */
async function command(name: string, args: string[], flags: Record<string, string>, io: Io, raw: string[]): Promise<void> {
  const out = (...lines: string[]) => lines.forEach((l) => io.out(l));
  const workspaceId = flags.workspace || DEFAULT_WORKSPACE;
  const who: Principal = { workspaceId, via: 'loopback', operator: true };
  const text = () => args.join(' ').trim();
  const budget = () => dollars(flags.budget, 'budget');
  const yes = (flag: string) => flags[flag] === 'true';

  const needTest = async (ref: string | undefined): Promise<Test> => {
    if (!ref) throw new UsageError('Which test? Give its id or slug (see: pivot list)');
    const test = await findTest(workspaceId, ref);
    if (!test) throw new UsageError(`No test "${ref}" (see: pivot list)`);
    return test;
  };
  const needApproval = async (id: string | undefined): Promise<Approval> => {
    if (!id) throw new UsageError('Which approval? Give its id (see: pivot approvals)');
    const a = await one<Approval>('SELECT * FROM approvals WHERE id = ? AND workspace_id = ?', id, workspaceId);
    if (!a) throw new UsageError(`No approval "${id}" (see: pivot approvals)`);
    return a;
  };
  const liveTest = async (ref: string | undefined) => {
    const t = await needTest(ref);
    if (t.status === 'concluded') throw new UsageError('That test is concluded.');
    return t;
  };
  const stoppedLine = async () => {
    const reason = await sendingStopped();
    if (reason !== null) out(`ALL SENDING IS STOPPED: ${reason}  (allow it again with: pivot start)`);
  };
  /** Dispatch on the first positional (or `dflt` when there is none); `needRef`: the second positional is required. */
  const sub = (usage: string, table: Record<string, Handler>, opts: { dflt?: string; needRef?: boolean } = {}) => {
    const fn = own(table, args[0] ?? opts.dflt);
    if (!fn || (opts.needRef && !args[1])) throw new UsageError(usage);
    return fn();
  };

  const showSender = (p: NonNullable<Awaited<ReturnType<typeof readSenderProfile>>>) => {
    out(`Name     ${p.name}`, `Role     ${p.role}`, `Company  ${p.company || '(none)'}`);
    out(p.facts.length ? 'Facts    your own true statements; outreach may repeat them as written and add nothing to them' : 'Facts    none. Outreach will say nothing about your background.');
    p.facts.forEach((f, i) => out(`  ${i + 1}. ${f}`));
  };

  const list: Handler = async () => {
    if (flags.sort && !SORTS.includes(flags.sort as Sort)) throw new UsageError(`--sort is one of: ${SORTS.join(', ')}`);
    if (flags.status && !['active', 'paused', 'concluded'].includes(flags.status)) throw new UsageError('--status is active, paused or concluded');
    if (flags.kind && !KINDS.includes(flags.kind as TestKind)) throw new UsageError(`--kind is one of: ${KINDS.join(', ')}`);
    const board = await scoreboard({
      workspaceId,
      page: Number(flags.page) || 1,
      pageSize: Number(flags.limit) || 50,
      sort: flags.sort as Sort | undefined,
      status: flags.status as TestStatus | undefined,
      stage: flags.stage as Stage | 'desk' | 'market' | undefined,
      kind: flags.kind as TestKind | undefined,
      needsMe: yes('needs'),
      takeoff: yes('takeoff'),
      q: flags.q,
    });
    const t = board.totals;
    if (!t.ideas) return out('No tests yet. Start one:  pivot new "<idea>"   a desk check only:  pivot check "<idea>"   or many:  pivot import <file>');
    await stoppedLine();
    out(`${plural(t.ideas, 'idea')}: ${t.atDesk} being scored, ${t.awaitingCapacity} scored and waiting, ${t.inMarket} of ${t.maxInMarket} in the market, ${t.takenOff} taken off, ${t.concluded} concluded.`);
    if (t.deskDone) out(`${plural(t.deskDone, 'desk check')} finished and waiting for you to read:  pivot list --stage desk_done   then  pivot report <test>`);
    if (t.needsMe) out(`${plural(t.needsMe, 'test')} waiting on you:  pivot list --needs`);
    out('');
    if (!board.rows.length) return out('No tests match.');
    const widths = [12, 30, 9, 18, 22, -4, -6, -6, -5, -4, -6];
    out(cols(widths, ['ID', 'TEST', 'KIND', 'STAGE', 'STATE', 'DESK', 'PANEL*', 'SIGNAL', 'SENT', 'POS', 'SIGNUP'], 'SPEND'));
    for (const r of board.rows) {
      const needs =
        r.needsReason === 'approval' ? 'approval'
        : r.needsReason === 'uncertain_effect' ? 'resolve'
        : r.status === 'paused' ? 'paused'
        : r.needsReason === 'desk_done' ? 'read report'
        : null;
      const state =
        r.status === 'concluded' ? `concluded${r.verdict ? `: ${words(r.verdict)}` : ''}`
        : r.takeoff_at ? 'TAKEOFF'
        : needs ? `NEEDS YOU: ${needs}`
        : r.running ? 'running'
        : 'active';
      const m = r.metrics;
      const cells = [r.id, clip(r.slug, 30), r.kind, r.stage, state, round(r.desk_score), round(r.panel_score), percent(r.signal_score), m.sent, m.positive, m.signups];
      out(cols(widths, cells, `${money(r.spent_usd)} / ${money(r.budget_usd)}`));
    }
    out('');
    if (board.rows.some((r) => r.panel_score != null)) out("* PANEL is the synthetic panel's read, 0 to 100: made-up respondents played by a model. It is never market evidence.");
    if (board.pages > 1) out(`Page ${board.page} of ${board.pages} (${board.total} tests).  Next:  pivot list --page ${Math.min(board.pages, board.page + 1)}`);
    out(modeLine());
  };

  const decideCmd: Handler = async () => {
    const decision = name === 'approve' ? 'approved' : 'rejected';
    const a = await needApproval(args[0]);
    if (a.status !== 'pending') throw new UsageError(`That approval was already ${a.status}.`);
    if(a.kind==='spend' && decision==='approved' && !studyModeLive()) throw new UsageError('Set PIVOT_STUDY_MODE=live to recruit real people.');
    const d = await approvalDetail(await decide(a.id, decision, flags.note?.trim() || undefined));
    if (decision === 'rejected') return out(d.batch ? 'Rejected. The held emails were cancelled; the test pauses so you can resume it to redraft.' : 'Rejected. Nothing was changed.');
    if (d.batch) {
      const n = plural(d.batch.messages.length, 'email');
      out(config.sendMode === 'instantly' ? `Approved. ${n} will be SENT FOR REAL when a worker runs the send stage.` : `Approved. Dry run: ${n} will be recorded as a dry run and nothing is sent.`);
      await stoppedLine();
    } else if ('spend' in d) out('Jean recruitment approved. A worker will recheck the price before spending.');
    else if (d.playbookChange) out(`Approved. playbooks/${d.playbookChange.playbook}.md was updated.`);
  };

  const commands: Record<string, Handler> = {
    fork:async()=>{
      if(!args[0])throw new UsageError('Provide a local company.yaml from a repository you reviewed.');
      const plan=readPlan(readFileSync(resolve(args[0]),'utf8'));
      if(flags.localize){
        plan.name=(flags.localize+' · '+plan.name).slice(0,80);
        plan.idea+='\nAdapt the geography of this offer and the research to '+flags.localize+' instead of its original market.';
      }
      const [id]=await launchCompanies(workspaceId,{plans:[planSchema.parse(plan)],deskOnly:true,budgetUsd:budget()??config.testBudgetUsd});
      out('Forked as a desk check: '+id);
    },
    publish:async()=>{
      const t=await needTest(args[0]);
      const row=await one<{plan_json:string}>('SELECT plan_json FROM company_runs WHERE test_id=?',t.id);
      if(!row||!flags.out)throw new UsageError('Use pivot publish <company run> --out <new folder>.');
      const plan=readPlan(row.plan_json);
      if(/@|https?:|(?:sk|pk|ghp)[_-]|\d{3}[-. ]\d{3}[-. ]\d{4}/i.test(plan.idea+plan.name))throw new UsageError('Remove links and possible private information before sharing. Use the plan editor to make a clean copy.');
      const dir=resolve(flags.out);
      mkdirSync(dir,{mode:0o700});
      writeFileSync(join(dir,'company.yaml'),companyYaml(plan),{flag:'wx'});
      writeFileSync(join(dir,'.gitignore'),'private/\n.env*\ndata/\n',{flag:'wx'});
      writeFileSync(join(dir,'README.md'),'# Company plan\n\nReview company.yaml, then run pivot fork company.yaml in your own installation. Evidence and permissions start empty.\n',{flag:'wx'});
      out('Staged locally. Review the original note for private information before publishing. Nothing was uploaded.');
    },
    new: async () => {
      const idea = text();
      if (!idea) throw new UsageError('Describe the idea:  pivot new "<idea>" [--budget N]');
      const t = await createTest(idea, { budgetUsd: budget(), workspaceId });
      out(`Started test ${named(t)}, budget ${money(t.budget_usd)}. Its first stage is queued.`, WORKER_NOTE);
      if (t.dropped) out(DROP_NOTE(t));
    },

    check: async () => {
      const idea = text();
      if (!idea) throw new UsageError('Describe the idea:  pivot check "<idea>" [--budget N]');
      const t = await startTest(workspaceId, { idea, deskOnly: true, budgetUsd: budget() });
      out(`Started a desk check: ${named(t)}, budget ${money(t.budget_usd)}. Its first stage is queued.`);
      out('It researches the space, writes a hypothesis, asks a synthetic panel and scores the idea. It costs cents and sends nothing to anyone.');
      if (t.dropped) out(DROP_NOTE(t));
      out(WORKER_NOTE, `When it is done, read it:  pivot report ${t.slug}   then, if you want real evidence:  pivot promote ${t.slug}`);
    },

    discover: async () => {
      const whoToAsk = text();
      if (!whoToAsk) throw new UsageError('Say who to ask:  pivot discover "<a role, at a kind of company>" [--budget N]');
      const t = await startTest(workspaceId, { idea: whoToAsk, kind: 'discovery', budgetUsd: budget() });
      out(`Started a discovery test: ${named(t)}, budget ${money(t.budget_usd)}. Its first stage is queued.`);
      out('It works out who to ask and what to ask them, finds those people, and drafts short emails that ask about their problems. Nothing is sent until you approve it.');
      const s = await readSenderProfile(workspaceId);
      out(
        s
          ? `The emails are written as ${s.name}, ${s.role}${s.company ? ` at ${s.company}` : ''}, using only the ${plural(s.facts.length, 'fact')} you entered.`
          : 'No sender profile is set, so the emails can say nothing about who is asking. Set one:  pivot sender set --name ".." --role ".." --fact ".."',
      );
      out(WORKER_NOTE, 'The problems people name come back as ideas:  pivot ideas --source discovery');
    },

    report: async () => {
      const t = await needTest(args[0]);
      printDeskReport(out, t, await deskReportFor(t));
    },

    memo: async () => {
      const t = await needTest(args[0]);
      const made = await memoNow(t.id, { generateJson });
      if (!made) throw new UsageError('There is nothing to write a memo from yet: the test needs a hypothesis and a desk score first.');
      const m = made.memo;
      out(`Memo: ${named(t)}`, indent(t.idea, '  '), '');
      out(`${recommendationName(m.recommendation).toUpperCase()}: ${m.headline}`, '', wrap(m.why), '');
      out(`Of ${QUESTIONS.length} questions: ${m.ledger.answered} answered, ${m.ledger.partly} partly, ${m.ledger.open} open.`, '');
      for (const [i, a] of m.answers.entries()) {
        out(`${i + 1}. ${a.question}  [${a.state}${a.sourced || a.state === 'open' ? '' : ', rests on guesses'}]`);
        out(indent(wrap(`${a.answer}${a.notes.length ? ` [${a.notes.join(', ')}]` : ''}`, 96), '   '));
        if (a.still_open) out(indent(wrap(`Still open: ${a.still_open}`, 96), '   '));
        out('');
      }
      const s = m.strongest_version;
      out(`The strongest version${s.differs_from_hypothesis ? ' (differs from the hypothesis in force)' : ''}`);
      out(indent(wrap(`For: ${s.customer}`, 96), '  '), indent(wrap(`Offer: ${s.offer}`, 96), '  '), indent(wrap(`Why: ${s.why_this_one}`, 96), '  '), '');
      out('The next step', indent(wrap(m.next_step.do, 96), '  '), indent(wrap(`Proves it: ${m.next_step.proves_it}`, 96), '  '), indent(wrap(`Kills it: ${m.next_step.kills_it}`, 96), '  '), '');
      if (m.risks.length) out('Risks', ...m.risks.map((r, i) => indent(wrap(`${i + 1}. ${r.risk}`, 96), '  ')), '');
      if (m.sources.length) out('Sources', ...m.sources.map((x) => `  ${x.id}  ${x.guess || !x.url ? '(guess)' : x.url}`), '');
      out(wrap(m.standing));
    },

    promote: async () => {
      const after = await promoteByPerson(await needTest(args[0]));
      out(`Promoted ${after.slug}. It is waiting for a place in the market (up to ${config.maxInMarket} tests at once), then builds a page, finds people and drafts outreach.`);
      out('Nothing is sent until you approve the batch.', WORKER_NOTE);
    },

    ideas: async () => {
      const status = yes('all') ? 'all' : flags.status || 'new';
      const { ideas, totals } = await ideaList(workspaceId, { status, source: flags.source || undefined, limit: Number(flags.limit) || 100 });
      if (!ideas.length) {
        return out(
          totals.new + totals.started + totals.dismissed === 0
            ? 'No ideas from the market yet. Ask people:  pivot discover "<who to ask>"   or index open-source projects:  pivot repos index'
            : 'No ideas match.',
        );
      }
      out(`${plural(totals.new, 'new idea')} from the market (${totals.bySource.discovery} from discovery, ${totals.bySource.repo} from open-source projects); ${totals.started} started, ${totals.dismissed} dismissed.`);
      for (const c of ideas) {
        out(`\n${c.id}  ${c.source === 'repo' ? 'open source' : 'discovery'}  score ${round(c.score)}  ${c.status}${c.test ? `: ${c.test.slug}` : ''}`);
        out(`  ${flat(c.title)}`, indent(clip(flat(c.idea), 400), '  '));
        if (c.sourceTest) out(`  From the discovery test ${c.sourceTest.slug}`);
        if (c.repo) out(`  Project ${c.repo.full_name}: ${c.repo.stars.toLocaleString('en-US')} stars, licence ${licence(c.repo)}`);
        for (const e of c.evidence.slice(0, 5)) {
          const said = clip(flat(e.text), 240);
          out(`    ${e.kind === 'reply' ? `a real person wrote: "${said}"` : `fact: ${said}`}`);
        }
        if (c.evidence.length > 5) out(`    and ${c.evidence.length - 5} more`);
        if (c.status === 'new') out(`  pivot idea start ${c.id} [--desk]   or   pivot idea dismiss ${c.id}`);
      }
    },

    idea: () => {
      const id = args[1];
      return sub(
        'Usage:  pivot idea start <id> [--desk] [--budget N] | dismiss <id>   (ids: pivot ideas)',
        {
          start: async () => {
            const opts = { deskOnly: yes('desk'), budgetUsd: budget(), licenseReviewed: yes('license-reviewed') };
            const { test: t, already } = await startIdea(workspaceId, id, opts);
            if (already) return out(`A test was already started from that idea: ${named(t)}.`);
            out(`Started ${t.desk_only ? 'a desk check' : 'a test'} from that idea: ${named(t)}, budget ${money(t.budget_usd)}.`);
            out(t.desk_only ? `It sends nothing. When it is done:  pivot report ${t.slug}` : 'Nothing is sent until you approve it.');
            out(WORKER_NOTE);
          },
          dismiss: async () => {
            await dismissIdea(workspaceId, id);
            out(`Dismissed ${id}. It is out of the inbox; the evidence is kept.`);
          },
        },
        { needRef: true },
      );
    },

    repos: async () => {
      if (args[0] === 'index') {
        const r = await queueRepoIndex();
        out(r.queued ? 'Queued a refresh of the index of open-source projects. This command does not run it.' : r.message);
        if (r.queued) out(WORKER_NOTE);
        return;
      }
      if (args.length) throw new UsageError('Usage:  pivot repos [--sort growth|gap|stars] [--license permissive|restricted|none] [--min-stars N]   or   pivot repos index');
      if (flags.sort && !(REPO_SORTS as readonly string[]).includes(flags.sort)) throw new UsageError(`--sort is one of: ${REPO_SORTS.join(', ')}`);
      const list = await repoList(workspaceId, { sort: flags.sort || 'gap', licenseClass: flags.license || undefined, minStars: flags['min-stars'], limit: flags.limit || 50 });
      if (!list.repos.length) {
        return out(list.totals.indexed === 0 ? 'No open-source projects indexed yet. Refresh the index:  pivot repos index   or add one:  pivot repo add <owner/name>' : 'No projects match.');
      }
      const by = list.totals.byLicense;
      const sortedBy = list.sort === 'gap' ? 'go-to-market gap' : list.sort === 'growth' ? 'growth' : 'stars';
      out(`${plural(list.totals.indexed, 'project')} indexed: ${by.permissive} permissive, ${by.restricted} restricted, ${by.none} with no licence. Sorted by ${sortedBy}.`);
      out('');
      const widths = [36, -8, -7, -4, 24, 8];
      out(cols(widths, ['PROJECT', 'STARS', '/DAY', 'GAP', 'LICENCE', 'SELLS', 'STATE']));
      for (const r of list.repos) {
        const sells = r.has_commercial_offering == null ? 'unknown' : r.has_commercial_offering ? 'yes' : 'no';
        const state = r.candidate?.testSlug ? `test: ${r.candidate.testSlug}` : r.candidate ? `idea ${r.candidate.status}` : '';
        const perDay = r.stars_per_day == null ? '-' : Number(r.stars_per_day.toFixed(1));
        out(cols(widths, [clip(r.full_name, 36), r.stars.toLocaleString('en-US'), perDay, round(r.gtm_gap_score), clip(licence(r), 24), sells, state]));
        if (r.gtm_gap_reason) out(`    ${clip(flat(r.gtm_gap_reason), 150)}`);
      }
      out('\nGAP is 0 to 100: strong pull for the product, weak go-to-market. SELLS: whether the project already has a commercial offering.');
      for (const k of ['permissive', 'restricted', 'none'] as const) out(`${k}: ${LICENSE_MEANING[k]}`);
      out('Start a test:  pivot repo start <owner/name> [--desk]');
    },

    repo: () => {
      const ref = args[1];
      return sub(
        'Usage:  pivot repo add <owner/name|url> | start <owner/name> [--desk] [--license-reviewed] | dismiss <owner/name>   (see: pivot repos)',
        {
          add: async () => {
            const r = await addRepoByRef(ref);
            out(`Added ${r.full_name}: ${r.stars.toLocaleString('en-US')} stars, licence ${licence(r)}.`, LICENSE_MEANING[r.license_class]);
            if (r.license_class !== 'none') out(`Start a test:  pivot repo start ${r.full_name} [--desk]${r.license_class === 'restricted' ? ' --license-reviewed' : ''}`);
          },
          start: async () => {
            const r = await needRepo(ref);
            const opts = { deskOnly: yes('desk'), budgetUsd: budget(), licenseReviewed: yes('license-reviewed') };
            const { test: t, already } = await startRepoTest(workspaceId, r, opts);
            if (already) return out(`${r.full_name} already has a test here: ${named(t)}.`);
            out(`Started ${t.desk_only ? 'a desk check' : 'a test'} to take ${r.full_name} to market: ${named(t)}, budget ${money(t.budget_usd)}.`);
            out(`Licence ${licence(r)}. ${LICENSE_MEANING[r.license_class]}`);
            out('Outreach will say plainly that this is independent of the project and its maintainers. Nothing is sent until you approve it.');
            out(WORKER_NOTE);
          },
          dismiss: async () => {
            const r = await needRepo(ref);
            await serverDeps.dismissRepo(r.id);
            out(`Dismissed ${r.full_name}. It is out of the index and its unstarted idea went with it.`);
          },
        },
        { needRef: true },
      );
    },

    sender: () =>
      sub(
        'Usage:  pivot sender show | set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]',
        {
          show: async () => {
            const p = await readSenderProfile(workspaceId);
            if (p) return showSender(p);
            out('No sender profile yet. Outreach can say nothing about who is writing until you set one:');
            out('  pivot sender set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]');
            out('Facts are your own true statements about yourself. Only you enter them.');
          },
          set: async () => {
            if (args.length > 1) throw new UsageError(`Unexpected "${args[1]}". Put each value in quotes after its flag:  pivot sender set --name ".." --role ".." --fact ".."`);
            const facts = repeated(raw, 'fact');
            if (flags.fact !== undefined && (!facts.length || facts.some((f) => !f.trim()))) throw new UsageError('--fact needs a sentence after it.');
            if (flags.name === undefined && flags.role === undefined && flags.company === undefined && !facts.length) {
              throw new UsageError('Nothing to set. Usage:  pivot sender set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]');
            }
            const before = await readSenderProfile(workspaceId);
            const saved = await saveSenderProfile(workspaceId, {
              name: flags.name ?? before?.name ?? '',
              role: flags.role ?? before?.role ?? '',
              company: flags.company ?? before?.company ?? '',
              facts: facts.length ? facts : (before?.facts ?? []),
            });
            out('Saved. Outreach is written as:');
            showSender(saved);
            out('Every fact above may be repeated to strangers as true. Remove any that is not:  pivot sender set --fact ".." (replaces all facts)');
          },
        },
        { dflt: 'show' },
      ),

    import: async () => {
      const file = args[0];
      if (!file) throw new UsageError('Which file?  pivot import <file> [--budget N]   (one idea per line)');
      if (!existsSync(file)) throw new UsageError(`No file ${file}`);
      const lines = parseIdeas(readFileSync(file, 'utf8'));
      if (!lines.length) throw new UsageError(`${file} has no ideas in it. Put one idea on each line.`);
      const tooLong = lines.findIndex((l) => l.length > 4000);
      if (tooLong >= 0) throw new UsageError(`Idea ${tooLong + 1} is longer than 4000 characters. Nothing was imported.`);
      const budgetUsd = budget();
      const deskOnly = yes('desk');
      // createTests skips repeats within one call; keep it to one call per chunk so a long file shows progress.
      const seen = new Set<string>();
      const unique = lines.filter((l) => !seen.has(l.toLowerCase()) && !!seen.add(l.toLowerCase()));
      let made = 0;
      for (let i = 0; i < unique.length; i += 200) {
        made += (await createTests(unique.slice(i, i + 200), { budgetUsd, workspaceId, deskOnly })).length;
        if (unique.length > 200) out(`  ${made} of ${unique.length} started`);
      }
      out(`Started ${plural(made, 'test')} from ${file}${lines.length > unique.length ? ` (${plural(lines.length - unique.length, 'repeat')} skipped)` : ''}.`);
      out(
        deskOnly
          ? 'Each is a desk check: researched, put to a synthetic panel and scored. Nothing is sent; promote the ones you want in the market.'
          : `Each is researched and scored first. The best ${config.maxInMarket} at a time go to market; the rest wait for a place.`,
      );
      out(WORKER_NOTE);
    },

    list,
    ls: list,

    status: async () => {
      const t = await needTest(args[0]);
      const d = await testDetail(who, t);
      const { metrics: m, origin: o } = d;
      out(named(t), indent(t.idea, '  '), '');
      const repoKind = `open-source project${o.repo ? ` ${o.repo.full_name}, licence ${licence(o.repo)}` : ''}`;
      const kind = t.kind === 'discovery' ? 'discovery: asks people what their problems are' : t.kind === 'repo' ? repoKind : 'idea';
      out(`Kind      ${kind}${t.desk_only ? ', desk check only' : ''}`);
      if (t.dropped) {
        const intake = intakeOf(t);
        const links = linksIn(t.dropped).length;
        out(`Dropped   ${t.dropped.length} characters${links ? `, ${links} link${links === 1 ? '' : 's'}` : ''}. ${intake ? 'The idea above is Company in a Box\'s restatement of it.' : 'Not read yet: the idea above is the start of what was dropped.'}`);
        for (const l of intake?.links ?? []) out(`          ${l.read ? 'read    ' : 'NOT READ'}  ${flat(l.url)}${l.what_it_is ? `: ${clip(flat(l.what_it_is), 200)}` : ''}`);
        for (const a of intake?.assumptions ?? []) out(`          assumed, to be checked: ${clip(flat(a), 200)}`);
      }
      if (o.parent) out(`From      the discovery test ${o.parent.slug}${o.candidate ? `, idea "${clip(flat(o.candidate.title), 80)}"` : ''}`);
      out(`State     ${t.status}${t.takeoff_at ? `, TOOK OFF ${when(t.takeoff_at)}` : ''}${t.pause_reason ? `  (${t.pause_reason})` : ''}`);
      out(`Stage     ${t.stage}, cycle ${t.cycle}`);
      if (t.verdict) out(`Verdict   ${words(t.verdict)}: ${t.verdict_reason ?? ''}`);
      out(`Spend     ${money(t.spent_usd)} of ${money(t.budget_usd)}`);
      out(`Desk      ${of100(t.desk_score, 'not scored yet')}${t.desk_score_reason ? `: ${flat(t.desk_score_reason)}` : ''}`);
      if (d.panel) {
        const size = d.panel.size ? `, ${plural(d.panel.size, 'made-up respondent')}` : '';
        out(`Panel     SYNTHETIC, not market evidence: ${of100(d.panel.score, 'not scored')}${size}.  pivot report ${t.slug}`);
      }
      out(`Signal    ${d.portfolio.signal.text}`);
      if (d.waiting) out(`Now       ${d.waiting}`);
      if (d.job) out(`Job       ${d.job.status}, due ${when(d.job.runAt)}, attempt ${d.job.attempts} of ${d.job.maxAttempts}`);

      const active = d.hypotheses.filter((h) => h.status === 'active').pop() ?? d.hypotheses.at(-1);
      if (active) {
        out(`\nHypothesis v${active.version} (${active.status})`, `  Customer  ${active.icp?.summary ?? ''}`, `  Pain      ${active.pain}`);
        out(`  Offer     ${active.offer}`, `  Proves it ${active.success_criteria}`, `  Kills it  ${active.kill_criteria}`);
        if (d.hypotheses.length > 1) {
          out('  Path');
          for (const h of d.hypotheses) out(`    v${h.version} ${pad(h.status, 8)} ${clip(flat(h.rationale), 90)}`);
        }
      }
      const sf = d.sendsFrom;
      const ownBox = sf.sender && !sf.sender.shared ? `, ${sf.status}, warm-up ${sf.warmupScore ?? '-'}, ${sf.sentToday} of ${sf.dailyLimit} today` : '';
      out(`Sends from ${sf.sender ? senderLine(sf.sender) : 'NO MAILBOX of its own: nothing can be sent'}${ownBox}`);
      if (sf.problem) out(`          ${sf.problem}`);
      if (d.page) out(`\nPage      ${d.page.url}  (${d.page.status})`);
      for (const dom of d.domains) out(`Domain    ${dom.hostname}  (${dom.status})`);
      for (const r of d.repos) {
        const role = r.relation === 'subject' ? 'the project being sold' : 'could be built on';
        out(`Project   ${r.repo.full_name}  (${role}; licence ${r.repo.license_spdx ?? 'none'}, ${r.repo.license_class})${r.reason ? `: ${clip(flat(r.reason), 120)}` : ''}`);
      }
      if (d.candidates.length) out(`\n${plural(d.candidates.length, 'idea')} came out of this discovery test:  pivot ideas --source discovery`);

      out(`\nProspects ${m.prospects}   Sent ${m.sent}   Dry run ${m.dryRun}   Clicks ${m.linkClicks}   Page views ${m.pageViews}   Sign-ups ${m.signups}`);
      out(`Replies   ${m.replies}  (positive ${m.positive}, neutral ${m.neutral}, negative ${m.negative})   Unsubscribes ${m.unsubscribes}   Bounces ${m.bounces}`);
      if (m.byVariant.length) {
        const widths = [4, 24, -5, -4, -5, -4, -5, -6];
        out(`\n  ${cols(widths, ['VAR', 'ANGLE', 'SENT', 'DRY', 'REPLY', 'POS', 'CLICK', 'SIGNUP'], 'SUBJECT')}`);
        for (const v of m.byVariant) {
          out(`  ${cols(widths, [v.label, clip(v.angle, 24), v.sent, v.dryRun, v.replies, v.positive, v.linkClicks, v.signups], clip(v.subject, 50))}`);
        }
      }
      if (d.runs.length) {
        out('\nRecent runs');
        for (const r of d.runs.slice(0, 8)) out(`  ${when(r.started_at)}  ${pad(r.stage, 12)} ${pad(r.status, 9)} ${money(r.cost_usd)}  ${clip(flat(r.error ?? r.summary ?? ''), 80)}`);
      }
      const uncertain = d.effects.filter((e) => e.uncertain).length;
      if (uncertain) out(`\n${plural(uncertain, 'outside action')} with an unknown outcome:  pivot effects --uncertain`);
      if (d.test.pendingApprovals) out(`\n${plural(d.test.pendingApprovals, 'approval')} waiting for you:  pivot approvals`);
    },

    run: async () => {
      const t = await needTest(args[0]);
      try {
        await runNow(t.id);
      } catch (e) {
        throw new UsageError(e instanceof Error ? e.message : String(e));
      }
      out(`Queued the ${t.stage} stage of ${t.slug} to run now. This command does not run it.`, WORKER_NOTE, `Watch it:  pivot status ${t.slug}`);
    },

    senders: () => {
      const ref = args[1];
      return sub(
        'Usage:  pivot senders [list] | sync | assign <test> [--email ..] | release <test> | retire <email> [--reason ..] | resume <email>',
        {
          list: async () => {
            const { mailboxes, rules } = await sendingMailboxes(workspaceId);
            out(`A mailbox is ready at warm-up ${READY_WARMUP_SCORE} or more. One test per domain; a domain a test sent from cools down ${DOMAIN_COOLDOWN_DAYS} days after it is let go.`);
            out(`Protected domains (never send): ${rules.protectedDomains.length ? rules.protectedDomains.join(', ') : 'NONE SET. Set PIVOT_PROTECTED_DOMAINS to your own domains.'}`);
            const shared = `allowed (PIVOT_SHARED_SENDER=allow${rules.sharedSet ? '' : ', but INSTANTLY_SENDING_ACCOUNT is not set'})`;
            out(`Shared mailbox fallback: ${rules.sharedSender === 'allow' ? shared : 'refused: a test without its own mailbox sends nothing'}`);
            out('');
            if (!mailboxes.length) return out('No mailboxes yet. Add one in Instantly, warm it up, then:  pivot senders sync');
            const widths = [34, 8, -4, -7];
            out(cols(widths, ['MAILBOX', 'STATUS', 'WARM', 'TODAY'], 'HELD BY'));
            for (const m of mailboxes) {
              const held = m.heldBy ? m.heldBy.slug : m.unavailable ? `- (${clip(flat(m.unavailable), 70)})` : '- free';
              out(cols(widths, [clip(m.email, 34), m.protected ? 'PROTECT' : m.status, m.warmupScore ?? '-', `${m.sentToday}/${m.dailyLimit}`], held));
              if (m.pauseReason) out(`    paused by Company in a Box: ${clip(flat(m.pauseReason), 120)}`);
            }
          },
          sync: async () => {
            const r = await serverDeps.syncIdentities(workspaceId);
            out(`Read ${plural(r.added.length + r.updated, 'mailbox', 'mailboxes')} from Instantly: ${r.added.length} new, ${r.ready} ready. Nothing was changed in Instantly.`);
            if (r.missing.length) out(`No longer in Instantly, so paused here: ${r.missing.join(', ')}`);
            out('See them:  pivot senders');
          },
          assign: async () => {
            const t = await needTest(ref);
            const m = await assignByPerson(t, flags.email || undefined);
            out(`${t.slug} sends from ${m.email} (domain ${m.domain}). No other test will be given ${m.domain} while it holds it.`);
          },
          release: async () => {
            const t = await needTest(ref);
            const r = await releaseByPerson(t, flags.reason);
            if (!r.released) return out(`${t.slug} held no mailbox.`);
            const cooled = r.cooldownUntil ? ` It sent from it, so its domain cools down until ${r.cooldownUntil.slice(0, 10)}.` : ' It sent nothing from it, so the domain is free now.';
            out(`${t.slug} no longer sends from ${r.email}.${cooled}`, `It sends nothing until it has another:  ${addMailboxSteps(t.slug)}`);
          },
          retire: async () => {
            const r = await retireMailbox(workspaceId, ref, flags.reason);
            out(`Retired ${r.email}. It is never given to a test again.${r.releasedFrom ? ' The test that held it no longer has a mailbox.' : ''}`);
          },
          resume: async () => {
            const r = await resumeMailbox(workspaceId, ref);
            out(`Lifted Company in a Box's pause on ${r.email}. Run  pivot senders sync  so Instantly's status and warm-up decide whether it is ready.`);
          },
        },
        { dflt: 'list' },
      );
    },

    approvals: async () => {
      const pending = await pendingIn(workspaceId, 50);
      if (!pending.length) return out('Nothing is waiting for you.');
      await stoppedLine();
      out(modeLine());
      for (const a of pending) {
        const d = await approvalDetail(a);
        out('\n' + '='.repeat(72));
        out(`${d.id}   ${d.kind === 'spend' ? 'Recruit people through Jean' : d.kind === 'send_batch' ? 'Send a batch of email' : 'Change a playbook'}   asked ${when(d.created_at)}`);
        if (d.test) out(`Test: ${d.test.slug}  (${clip(flat(d.test.idea), 80)})`);
        out(d.summary);
        const b = d.batch;
        if (b) {
          out(b.sender ? `From:    ${senderLine(b.sender)}` : 'From:    NO SENDING MAILBOX. Approving sends nothing until the test has one.');
          if (b.page) out(`Page the emails link to: ${b.page.url}`);
          b.messages.forEach((m, i) => {
            const r = m.recipient;
            const to = r ? `${r.name ?? '(no name)'}${r.title ? `, ${r.title}` : ''}${r.company ? ` at ${r.company}` : ''}${r.email ? ` <${r.email}>` : ''}` : '(unknown recipient)';
            out(`\n--- Email ${i + 1} of ${b.messages.length}${m.variant ? `, variant ${m.variant.label} (${m.variant.angle})` : ''}${m.status !== 'held' ? `  [${m.status}]` : ''}`);
            out(`To:      ${to}`, `Subject: ${m.subject ?? ''}`, '', indent(m.body));
          });
        }
        if('spend' in d)out(...d.spend.questions);
        const pc = d.playbookChange;
        if (pc) out(`Playbook: ${pc.playbook}.md`, `Why: ${pc.reason}`, '\n--- Now', indent(pc.before || '(no such playbook yet)'), '\n--- Proposed', indent(pc.after));
        out(`\nDecide:  pivot approve ${d.id} [--note "..."]   or   pivot reject ${d.id} [--note "..."]`);
      }
    },

    approve: decideCmd,
    reject: decideCmd,

    pause: async () => {
      const t = await liveTest(args[0]);
      await pauseTest(t.id, args.slice(1).join(' ').trim() || flags.reason || 'Paused by you.');
      out(`Paused ${t.slug}. Resume it with:  pivot resume ${t.slug}`);
    },

    resume: async () => {
      const t = await liveTest(args[0]);
      const uncertain = await all<EffectRow>("SELECT * FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id);
      if (uncertain.length) throw new UsageError(`${t.slug} has an outside action whose outcome is unknown. Resolve it first:  pivot effects --uncertain --test ${t.slug}`);
      const after = await resumeTest(t.id, { addBudgetUsd: dollars(flags['add-budget'], 'add-budget') });
      out(`Resumed ${after.slug}. Budget ${money(after.budget_usd)}, spent ${money(after.spent_usd)}.`);
    },

    conclude: async () => {
      const t = await needTest(args[0]);
      const verdict = args[1] as Verdict;
      if (!['pull', 'no_pull', 'inconclusive'].includes(verdict)) throw new UsageError('The verdict must be pull, no_pull or inconclusive.');
      const reason = args.slice(2).join(' ').trim();
      if (!reason) throw new UsageError('Give the reason:  pivot conclude <test> <verdict> "<reason>"');
      if (t.status === 'concluded') throw new UsageError('That test is already concluded.');
      await concludeByPerson(t, verdict, reason);
      out(`Concluded ${t.slug}: ${words(verdict)}. Anything waiting to be sent was cancelled.`);
    },

    learnings: async () => {
      const rows = await all<Learning & { test_slug: string | null }>(
        'SELECT l.*, t.slug AS test_slug FROM learnings l LEFT JOIN tests t ON t.id = l.test_id WHERE l.workspace_id = ? ORDER BY l.topic, l.created_at DESC LIMIT 500',
        workspaceId,
      );
      if (!rows.length) return out('Nothing learned yet. Learnings are written when a test finishes a cycle.');
      let topic = '';
      for (const l of rows) {
        if (l.topic !== topic) out(`\n${l.topic.toUpperCase()}`);
        topic = l.topic;
        out(`  - ${l.text}`);
        if (l.evidence) out(`      evidence: ${l.evidence}`);
        out(`      ${l.scope === 'global' ? 'applies to all tests' : `from ${l.test_slug ?? 'a test'}`}, ${l.created_at.slice(0, 10)}`);
      }
    },

    effects: async () => {
      const test = flags.test ? await needTest(flags.test) : null;
      const onlyUncertain = yes('uncertain');
      const rows = await all<EffectRow & { test_slug: string | null }>(
        `SELECT e.*, t.slug AS test_slug FROM effects e LEFT JOIN tests t ON t.id = e.test_id
          WHERE (t.workspace_id = ? OR e.test_id IS NULL)
            AND (? = '' OR e.test_id = ?) AND (? = 0 OR e.status = 'uncertain')
          ORDER BY e.created_at DESC, e.id LIMIT ?`,
        workspaceId,
        test?.id ?? '',
        test?.id ?? '',
        onlyUncertain ? 1 : 0,
        Number(flags.limit) || 100,
      );
      if (!rows.length) return out(onlyUncertain ? 'No outside action has an unknown outcome.' : 'Nothing in the ledger yet.');
      for (const e of rows) {
        out(`${when(e.created_at)}  ${pad(e.status.toUpperCase(), 9)} ${pad(e.kind, 28)} ${pad(e.test_slug ?? '-', 24)} ${e.cost_usd ? money(e.cost_usd) : ''}`);
        out(`    key: ${e.idempotency_key}`);
        if (e.error) out(`    ${clip(flat(e.error), 200)}`);
        if (e.status === 'uncertain') {
          const k = e.idempotency_key;
          out(indent(whatToCheck(e)), `    pivot resolve '${k}' done [--response '<json>']   or   pivot resolve '${k}' failed`);
        }
      }
    },

    resolve: async () => {
      const [key, outcome] = args;
      if (!key || (outcome !== 'done' && outcome !== 'failed')) throw new UsageError("Usage:  pivot resolve <key> done|failed [--response '<json>']   (keys: pivot effects --uncertain)");
      let response: unknown;
      if (flags.response !== undefined) {
        if (outcome === 'failed') throw new UsageError('--response only goes with "done": it is what the action produced.');
        try {
          response = JSON.parse(flags.response);
        } catch {
          throw new UsageError('--response must be valid JSON, for example  --response \'{"id":"abc"}\'');
        }
      }
      const e = await one<EffectRow & { ws: string | null; test_slug: string | null }>(
        'SELECT e.*, t.workspace_id AS ws, t.slug AS test_slug FROM effects e LEFT JOIN tests t ON t.id = e.test_id WHERE e.idempotency_key = ?',
        key,
      );
      if (!e || (e.ws !== null && e.ws !== workspaceId)) throw new UsageError(`No effect with key ${key}  (see: pivot effects --uncertain)`);
      if (e.status !== 'uncertain') throw new UsageError(`That effect is ${e.status}, not uncertain. There is nothing to resolve.`);
      await resolveEffect(key, outcome, response);
      out(outcome === 'done' ? 'Recorded: it happened. Company in a Box will not do it again.' : 'Recorded: it did not happen. Company in a Box will do it again when the test runs.');
      if (e.test_slug) out(`The test is still paused. Resume it:  pivot resume ${e.test_slug}`);
    },

    queue: async () => {
      const q = await queueStats();
      out(`Waiting   ${q.queued}  (${q.due} due now)`, `Running   ${q.running}`, `Dead      ${q.dead}`);
      out(`Oldest due job has waited ${Math.round(q.oldestDueSeconds)}s${q.oldestDueSeconds > 60 ? '  <- is a worker running?' : ''}`);
      const dead = await deadJobs(20);
      if (dead.length) out('\nDead jobs (each one paused its test; resume the test to try again)');
      for (const j of dead) out(`  ${when(j.finished_at)}  ${pad(j.kind, 16)} ${pad(j.test_slug ?? '-', 28)} ${clip(flat(j.last_error ?? ''), 90)}`);
    },

    breakers: async () => {
      const list = await breakers();
      if (!list.length) return out('No provider has failed recently. Every circuit breaker is closed.');
      for (const b of list) {
        out(`${pad(b.provider, 14)} ${b.open ? `OPEN until ${when(b.openUntil)}   (pivot breaker reset ${b.provider})` : `closed, ${plural(b.recentFailures, 'recent failure')}`}`);
      }
    },

    breaker: async () => {
      const provider = args[1];
      if (args[0] !== 'reset' || !provider) throw new UsageError('Usage:  pivot breaker reset <provider>   (see: pivot breakers)');
      out((await resetBreaker(provider)) ? `Reset the circuit breaker for ${provider}. Calls to it are allowed again.` : `There was no circuit breaker for ${provider}.`);
    },

    graduate: async () => {
      const t = await needTest(args[0]);
      const outDir = flags.out ? resolve(flags.out) : t.workspace_id === DEFAULT_WORKSPACE ? undefined : join(config.root, 'companies', t.workspace_id, t.slug);
      const result = await graduate(t.id, { outDir });
      out(`Graduated ${t.slug} to ${result.dir}`);
      for (const f of result.files) out(`  ${f}`);
      out('Contacts and replies are in private/, which is git-ignored. Nothing was bought, deployed or sent.');
    },

    domain: () => {
      const [, ref, hostname] = args;
      return sub('Usage:  pivot domain add <test> <hostname> | activate <test> <hostname> | list [test] | remove <test> <hostname>', {
        list: async () => {
          const sql = 'SELECT d.hostname, d.status, t.slug FROM domains d JOIN tests t ON t.id = d.test_id WHERE';
          const rows = ref
            ? await all<{ hostname: string; status: string; slug: string }>(`${sql} t.id = ? ORDER BY d.hostname`, (await needTest(ref)).id)
            : await all<{ hostname: string; status: string; slug: string }>(`${sql} t.workspace_id = ? ORDER BY d.hostname`, workspaceId);
          if (!rows.length) out('No custom domains.');
          for (const r of rows) out(`${pad(r.hostname, 40)} ${pad(r.status, 8)} ${r.slug}`);
        },
        add: async () => {
          const d = await attachDomain(await needTest(ref), hostname);
          out(`Attached ${d.hostname} to ${ref} as ${d.status}. Nothing is served on it yet.`, `Point its DNS at Company in a Box's public edge, then:  pivot domain activate ${ref} ${d.hostname}`);
        },
        activate: async () => {
          const d = await activateDomain(await needTest(ref), hostname);
          out(`${d.hostname} is active: the public edge serves this test's page on it.`);
        },
        remove: async () => {
          await detachDomain(await needTest(ref), hostname);
          out(`Removed ${hostname} from ${ref}.`);
        },
      });
    },

    token: () => {
      const rest = args.slice(1);
      return sub('Usage:  pivot token create <label> [--workspace ws_id] | list | revoke <token-id>', {
        create: async () => {
          const label = rest.join(' ').trim();
          if (!label) throw new UsageError('Give the token a label:  pivot token create <label> [--workspace ws_id]');
          if (workspaceId !== DEFAULT_WORKSPACE) await ensureWorkspace(workspaceId, flags['workspace-name']);
          const made = await createToken(label, workspaceId);
          out(`Token ${made.id} for workspace ${made.workspaceId} ("${made.label}"):`, `\n  ${made.token}`);
          out('\nThis is the only time it is shown; only its hash is stored. Send it as:  Authorization: Bearer <token>');
          out('It can read and change only the tests, approvals and learnings of that workspace.');
        },
        list: async () => {
          const rows = await listTokens(flags.workspace ? workspaceId : undefined);
          if (!rows.length) out('No API tokens. Make one:  pivot token create <label>');
          for (const r of rows) out(cols([16, 20, 20], [r.id, r.workspace_id, r.revoked_at ? `revoked ${r.revoked_at.slice(0, 10)}` : 'live', r.created_at.slice(0, 10)], r.label));
        },
        revoke: async () => {
          const id = rest[0];
          if (!id) throw new UsageError('Which token?  pivot token revoke <token-id>   (see: pivot token list)');
          if (!(await revokeToken(id))) throw new UsageError(`No live token ${id}  (see: pivot token list)`);
          out(`Revoked ${id}. Requests using it are refused from now on.`);
        },
      });
    },

    stop: async () => {
      const reason = text() || flags.reason?.trim();
      if (!reason) throw new UsageError('Say why, so everyone who sees it knows:  pivot stop "<reason>"');
      const done = await stopEverything(reason);
      out(`ALL SENDING IS STOPPED: ${done.reason}`);
      out('No send stage runs on any worker. A test that reaches its send stage is paused with this reason. Nothing is lost.');
      out(`Campaigns already running at the sending provider: ${plural(done.campaigns.paused, 'campaign')} paused.`);
      const failed = done.campaigns.failed;
      if (failed.length) {
        out(`${plural(failed.length, 'campaign')} could NOT be paused. Pause ${failed.length === 1 ? 'it' : 'them'} at the provider by hand, now:`);
        for (const f of failed) out(`  - ${f}`);
      }
      out('Allow sending again with:  pivot start');
    },

    playbook: () => {
      const name = args[1];
      return sub('Usage:  pivot playbook list | history <name> | rollback <name> [--to <version-id>]', {
        list: async () => {
          for (const p of await playbookSummaries()) {
            const since = p.current.createdAt ? ` since ${when(p.current.createdAt)}` : '';
            out(`${pad(p.name, 14)} ${p.changes === 0 ? 'as shipped' : `${plural(p.changes, 'change')}, in force: ${p.current.id}${since}${p.asShipped ? ' (same text as shipped)' : ''}`}`);
          }
        },
        history: async () => {
          if (!name) throw new UsageError('Which playbook?  pivot playbook history <name>   (see: pivot playbook list)');
          const d = await playbookDetail(name);
          out(`${name}: ${plural(d.versions.length, 'version')}, newest first`);
          for (const v of d.versions) {
            const at = pad(v.createdAt ? when(v.createdAt) : 'the shipped file', 22);
            out(`  ${pad(v.id, 16)} ${at} ${v.inForce ? 'IN FORCE  ' : '          '}${v.content.split('\n').length} lines  ${clip(flat(v.note ?? ''), 70)}`);
          }
          if (d.versions.length > 1) out(`Go back one version:  pivot playbook rollback ${name}     To a named one:  pivot playbook rollback ${name} --to <version-id>`);
        },
        rollback: async () => {
          if (!name) throw new UsageError('Which playbook?  pivot playbook rollback <name> [--to <version-id>]');
          const made = await rollBack(name, flags.to || undefined);
          out(`${name} ${made.note ?? 'rolled back'}. That text is in force now for every test, as version ${made.id}.`);
          out(`The history only grows: the version you left is still there.  pivot playbook history ${name}`);
        },
      });
    },

    suppress: async () => {
      if (!args[0] || args.length > 1) throw new UsageError('Usage:  pivot suppress <email> [--reason manual|unsubscribe|bounce|replied]');
      const r = await suppressAddress(workspaceId, args[0], flags.reason || 'manual');
      out(r.added ? 'Added to the never-contact list. Company in a Box will not write to that address from this workspace again.' : 'That address was already on the never-contact list.');
    },

    forget: async () => {
      if (!args[0] || args.length > 1) throw new UsageError('Usage:  pivot forget <email>');
      const r = await forgetPerson(workspaceId, args[0]);
      out('Forgotten. In this workspace:');
      out(`  ${plural(r.prospects, 'contact record')} emptied (name, title, address and profile removed; the row is kept so counts stay true)`);
      out(`  ${plural(r.repliesRemoved, 'message')} from them: text removed`);
      out(`  ${plural(r.sentRemoved, 'message')} to them: text removed`, `  ${plural(r.signupsRemoved, 'sign-up')} deleted`);
      out(r.suppressed ? 'The address was added to the never-contact list.' : 'The address was already on the never-contact list.');
      out('The address itself stays on that list: that is how "never again" is kept. Folders already graduated to companies/ are not touched.');
    },

    start: async () => {
      const was = await sendingStopped();
      await allowSending();
      out(was === null ? 'Sending was not stopped.' : 'Sending is allowed again.');
      if (was !== null) out('Tests paused by the stop stay paused. Resume each one you want to continue:  pivot list --needs');
    },

    system: async () => {
      const s = await systemReport(who);
      out(s.stop.stopped ? `ALL SENDING IS STOPPED: ${s.stop.reason}` : modeLine());
      out(`Sent today ${s.sends.today} of ${s.sends.cap}.  Spend today ${money(s.spend.todayUsd)}, in total ${money(s.spend.totalUsd)}.  Model calls ${s.llm.calls} (${money(s.llm.costUsd)}).`);
      if (s.queue) out(`Queue: ${s.queue.queued} waiting (${s.queue.due} due), ${s.queue.running} running, ${s.queue.dead} dead.`);
      out(`Outside actions with an unknown outcome: ${s.uncertain.length}.  Open circuit breakers: ${s.breakers?.filter((b) => b.open).length ?? 0}.`);
    },

    digest: async () => {
      const d = await buildExecutiveDigest(who.workspaceId);
      out(d.markdown);
    },

    mcp: async () => {
      await serveMcpStdio(who.workspaceId);
    },

    population: async () => {
      const query = args.join(' ').trim();
      if (!query) throw new UsageError('Usage:  pivot population "<population to study>" [--geo "Chicago, IL"] [--max 10] [--launch]');
      const hunt = await runPopulationHunt(who.workspaceId, {
        populationQuery: query,
        geography: flags.geo,
        maxEntities: flags.max ? Number(flags.max) : undefined,
      });
      out(`Population hunt "${hunt.name}" finished: ${hunt.needles_count} verified needles across ${hunt.entity_count} entities.`);
      for (const [i, w] of hunt.wedges.entries()) {
        out(`  ${i + 1}. ${w.name} (blatancy ${w.blatancyAvg}, deliverability ${w.deliverabilityAvg}): ${w.tagline}`);
      }
      if (flags.launch && hunt.wedges.length > 0) {
        const launched = await launchMiniCompanyFromWedge(who.workspaceId, hunt.id, 0);
        out(`Launched Mini-Company "${launched.wedgeName}" (${launched.slug}) with ${launched.seededNeedles} Grade-A signals.`);
      }
    },

    company: async () => {
      const [sub, ...subArgs] = args;
      if (sub === 'templates' || !sub) {
        const list = listExampleCompanyTemplates();
        if (!list.length) return out('No open-source company templates found in examples/.');
        for (const t of list) out(`  ${t.id.padEnd(28)} ${t.displayName} — ${t.tagline} (${t.agentsCount} agents)`);
        return;
      }
      if (sub === 'export') {
        if (!subArgs[0]) throw new UsageError('Usage:  pivot company export <test-id-or-slug> [--out <folder>]');
        const t = await findTest(who.workspaceId, subArgs[0]);
        if (!t) throw new UsageError(`No company ${subArgs[0]}`);
        const exp = await exportOpenSourceCompanyRepo(t.id, { outDir: flags.out ? resolve(flags.out) : undefined, overwrite: true });
        out(`Exported forkable Open-Source Company "${exp.genome.displayName}" to ${exp.dir} (${exp.files.length} files, Docker-ready).`);
        return;
      }
      if (sub === 'fork') {
        if (!subArgs[0]) throw new UsageError('Usage:  pivot company fork <template-or-path> [--localize "City/Niche"] [--budget N] [--desk]');
        const forked = await forkOpenSourceCompany(who.workspaceId, subArgs[0], {
          localize: flags.localize,
          displayName: flags.name,
          budgetUsd: flags.budget ? Number(flags.budget) : undefined,
          deskOnly: flags.desk ? true : undefined,
        });
        out(`Forked "${forked.displayName}" (${forked.slug}) from ${forked.forkedFrom}.`);
        return;
      }
      if (sub === 'dump') {
        const raw = subArgs.join(' ').trim();
        if (!raw) throw new UsageError('Usage:  pivot company dump "<raw brain dump>" [--max 5]');
        const res = await decomposeBrainDump(who.workspaceId, raw, {
          maxCompanies: flags.max ? Number(flags.max) : undefined,
          budgetUsdEach: flags.budget ? Number(flags.budget) : undefined,
          deskOnly: true,
        });
        out(res.summary);
        for (const c of res.companies) out(`  - ${c.displayName} (${c.slug}, ${c.buildMode}): ${c.tagline}`);
        return;
      }
      throw new UsageError('Usage:  pivot company templates | export <test> | fork <source> | dump "<note>"');
    },
  };

  const run = own(commands, name);
  if (!run) throw new UsageError(`Unknown command "${name}".\n\n${HELP}`);
  try {
    await run();
  } catch (e) {
    throw e instanceof ApiError ? new UsageError(e.message) : e;
  }
}

// ---------- processes ----------

const PROCESS_ROLES: Record<string, Role> = { api: 'api', public: 'public', worker: 'worker', serve: 'serve' };

export const publicPort = (): number => {
  const v = Number(process.env.PUBLIC_PORT);
  return process.env.PUBLIC_PORT && Number.isInteger(v) && v >= 0 ? v : 4748;
};

export interface Running {
  role: Role;
  servers: Listening[];
  worker: Worker | null;
  /** Stop accepting work, let the worker finish or release what it holds, close the servers, close the database. */
  shutdown: (graceMs?: number) => Promise<void>;
}

/**
 * Start one of the long-running processes. The database comes first so a bad one fails fast, then configuration,
 * then servers, then the worker (so a port that is taken stops the process before it claims any job).
 */
export async function startProcess(role: Role, opts: { apiPort?: number; publicPort?: number; host?: string } = {}): Promise<Running> {
  await initDb();
  await preflight(role);
  const withWorker = role === 'worker' || role === 'serve';
  if (withWorker) installNotifications();

  const servers: Listening[] = [];
  if (role === 'api' || role === 'serve') servers.push(await startServer({ app: createApp({ mode: role }), port: opts.apiPort ?? config.port, host: opts.host }));
  if (role === 'public') {
    servers.push(await startServer({ app: createPublicEdgeApp(), port: opts.publicPort ?? publicPort(), host: opts.host ?? process.env.PUBLIC_HOST?.trim() ?? undefined }));
  }

  let worker: Worker | null = null;
  if (withWorker) {
    await ensureSystemJobs();
    worker = startWorker({ handlers: HANDLERS });
  }
  log.info('started', { role, worker: worker?.id, listening: servers.map((s) => s.url) });

  let closing: Promise<void> | null = null;
  return {
    role,
    servers,
    worker,
    shutdown: (graceMs = Number(process.env.PIVOT_SHUTDOWN_GRACE_MS) || 30_000) =>
      (closing ??= (async () => {
        await Promise.all([worker?.stop(graceMs), ...servers.map((s) => s.close(Math.min(graceMs, 10_000)))]);
        await closeDb();
      })()),
  };
}

/** SIGTERM or SIGINT: shut down cleanly and exit 0. A second signal exits at once. */
function handleSignals(running: Running, release: () => void): void {
  let stopping = false;
  const exit = (code: number): never => {
    release();
    return process.exit(code);
  };
  const on = (signal: string) => {
    if (stopping) {
      log.warn('second signal: exiting now', { signal });
      exit(1);
    }
    stopping = true;
    log.info('stopping', { signal, role: running.role });
    running.shutdown().then(
      () => {
        log.info('stopped', { role: running.role });
        exit(0);
      },
      (e) => {
        log.error('shutdown failed', { error: e instanceof Error ? e.message : String(e) });
        exit(1);
      },
    );
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => on(signal));
}

// The embedded database can be opened by one process only. A long-running process leaves a note saying it holds it,
// so a second command says so plainly instead of damaging the files.
const lockFile = () => join(config.dataDir, 'pivot.pid');
const embedded = () => !config.databaseUrl && !config.isTest;

function refuseIfEmbeddedHeld(): void {
  if (!embedded() || !existsSync(lockFile())) return;
  const pid = Number(readFileSync(lockFile(), 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return;
  }
  throw new UsageError(
    `Company in a Box is already running (process ${pid}) on the embedded database, which only one process can open.\n` +
      'Use the dashboard while it runs, or stop it first. To run commands and several processes side by side, set DATABASE_URL to a Postgres server.',
  );
}

function holdEmbedded(): () => void {
  if (!embedded()) return () => {};
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(lockFile(), String(process.pid));
  return () => {
    try {
      if (readFileSync(lockFile(), 'utf8').trim() === String(process.pid)) rmSync(lockFile());
    } catch {
      /* already gone */
    }
  };
}

async function runProcess(role: Role, io: Io): Promise<void> {
  refuseIfEmbeddedHeld();
  const release = holdEmbedded();
  let running: Running;
  try {
    running = await startProcess(role);
  } catch (e) {
    release();
    throw e;
  }
  handleSignals(running, release);

  if (role === 'serve') {
    // Local use: say in plain lines where things are and what mode this is.
    const s = await statusReport();
    const missingKeys = Object.entries(s.keys).filter(([, set]) => !set).map(([k]) => k);
    io.out(`Company in a Box dashboard: ${running.servers[0].url}`);
    io.out(s.sendingStopped !== null ? `ALL SENDING IS STOPPED: ${s.sendingStopped}  (pivot start allows it again)` : modeLine());
    io.out(`Daily send cap ${s.limits.dailySendCap}, sent today ${s.sentToday}. Up to ${s.limits.maxInMarket} tests in the market at once.`);
    if (missingKeys.length) io.out(`Keys not set: ${missingKeys.join(', ')}. Run: npm run keys`);
    if (s.live && s.sending.missing.length) io.out(`Live sending is on but these are not set: ${s.sending.missing.join(', ')}`);
    io.out(process.env.PIVOT_DASHBOARD_TOKEN?.trim() ? 'The dashboard API requires PIVOT_DASHBOARD_TOKEN.' : 'The dashboard API only answers this machine. Set PIVOT_DASHBOARD_TOKEN to use it from elsewhere.');
    io.out('Database: ' + (config.databaseUrl ? 'Postgres (DATABASE_URL)' : `embedded, under ${config.dataDir}`) + '. Stop with Ctrl-C.');
  }
  // Stays up until a signal arrives.
  await new Promise<never>(() => {});
}

// ---------- entry ----------

/** Run one command. Returns the process exit code. One-shot commands leave the database open; main() closes it. */
export async function cli(argv: string[], io: Io = { out: (l) => console.log(l) }): Promise<number> {
  const [name, ...rest] = argv;
  const { args, flags } = parseArgs(rest);
  if (name === undefined || name === 'help' || name === '--help' || name === '-h' || flags.help) {
    io.out(HELP);
    return 0;
  }
  const role = own(PROCESS_ROLES, name);
  if (role) {
    await runProcess(role, io);
    return 0;
  }
  refuseIfEmbeddedHeld();
  await initDb();
  if (name === 'migrate') {
    await preflight('migrate');
    const applied = await all<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
    io.out(`The database is up to date: ${plural(applied.length, 'migration')} applied (${applied.map((m) => m.name).join(', ')}).`);
  } else await command(name, args, flags, io, rest);
  return 0;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let code = 0;
  try {
    code = await cli(argv);
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : `Error: ${err instanceof Error ? err.message : String(err)}`);
    code = 1;
  }
  await closeDb().catch(() => {});
  process.exit(code);
}

const isEntry = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isEntry) void main();
