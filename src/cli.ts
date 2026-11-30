// The `pivot` command. Run as: npm run pivot -- <command>
//
// Two kinds of command:
//   - processes that stay up: api, public, worker, serve (all three in one)
//   - one-shot commands that read or change the database and exit
//
// A one-shot command never runs a stage itself. `pivot run` queues the job;
// a worker does the work.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createToken, DEFAULT_WORKSPACE, ensureWorkspace, listTokens, revokeToken, type Principal } from './auth';
import { config } from './config';
import { allowSending, sendingStopped } from './control';
import { all, closeDb, initDb, one } from './db';
import { resolveEffect, type EffectRow } from './effects';
import { createTest, createTests, ensureSystemJobs, HANDLERS, pauseTest, resumeTest, runNow } from './engine';
import { decide } from './gate';
import { graduate } from './graduate';
import { resetBreaker } from './http';
import { queueStats } from './jobs';
import { KINDS } from './scoreboard';
import { log } from './log';
import { installNotifications } from './notify';
import { preflight, type Role } from './preflight';
import { scoreboard, SORTS, type Sort } from './scoreboard';
import { addMailboxSteps, DOMAIN_COOLDOWN_DAYS, READY_WARMUP_SCORE, senderLine } from './senders';
import {
  activateDomain,
  addRepoByRef,
  assignByPerson,
  releaseByPerson,
  resumeMailbox,
  retireMailbox,
  sendingMailboxes,
  ApiError,
  approvalDetail,
  attachDomain,
  breakers,
  concludeByPerson,
  createApp,
  createPublicEdgeApp,
  deadJobs,
  deps as serverDeps,
  deskReportFor,
  detachDomain,
  dismissIdea,
  findTest,
  forgetPerson,
  ideaList,
  LICENSE_MEANING,
  needRepo,
  pendingIn,
  playbookDetail,
  playbookSummaries,
  promoteByPerson,
  queueRepoIndex,
  readSenderProfile,
  REPO_SORTS,
  repoList,
  rollBack,
  saveSenderProfile,
  startIdea,
  startRepoTest,
  startServer,
  startTest,
  statusReport,
  stopEverything,
  suppressAddress,
  systemReport,
  testDetail,
  whatToCheck,
  type DeskReportView,
  type Listening,
} from './server';
import { startWorker, type Worker } from './worker';
import type { Approval, Learning, Stage, Test, TestKind, TestStatus, Verdict } from './types';

export const HELP = `pivot: test business ideas against real people

Four ways in  (docs/PATHS.md)
  pivot new "<idea>" [--budget N]           an idea, taken to market: research, score, page, people, outreach you approve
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
  pivot senders resume <email>              lift Pivot's own pause on a mailbox (after the safety governor)

Decisions
  pivot approvals                           what is waiting for your decision
  pivot approve <approval-id> [--note ..]   approve a batch or a playbook change
  pivot reject <approval-id> [--note ..]    reject it; held emails are cancelled
  pivot learnings                           what Pivot has learned across tests

Outside actions and the system
  pivot effects [--uncertain] [--test <test>]   the ledger of what Pivot did outside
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
  pivot forget <email>                      never contact it again AND remove what Pivot holds about that person

Access
  pivot token create <label> [--workspace ws_id]   print a new API token once (only its hash is stored)
  pivot token list
  pivot token revoke <token-id>

Processes
  pivot serve                               API, dashboard, public edge and a worker in one process (local use)
  pivot api                                 the dashboard and its API only           (PORT)
  pivot public                              the public edge only                     (PUBLIC_PORT)
  pivot worker                              job workers only
  pivot migrate                             connect, apply migrations, exit

<test> is a test's id or slug. Most commands take --workspace ws_id (default ${DEFAULT_WORKSPACE}).
`;

export class UsageError extends Error {}

/** Flags that never take a value. */
const BOOLEAN_FLAGS = new Set(['uncertain', 'needs', 'takeoff', 'all', 'help', 'desk', 'license-reviewed']);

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
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (BOOLEAN_FLAGS.has(name)) flags[name] = 'true';
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[name] = argv[++i];
      else flags[name] = '';
    } else args.push(a);
  }
  return { args, flags };
}

/** Every value given for a flag that may be repeated (--fact "a" --fact "b"), in order. parseArgs keeps only the last. */
export function repeated(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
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
const pad = (s: string | number, w: number) => String(s).padEnd(w);
const padL = (s: string | number, w: number) => String(s).padStart(w);
const clip = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const indent = (s: string, by = '    ') => s.split('\n').map((l) => by + l).join('\n');
const when = (iso: string | null) => (iso ? iso.replace('T', ' ').slice(0, 16) + ' UTC' : '-');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const percent = (x: number | null) => (x == null ? '-' : `${x * 100 < 9.95 ? Number((x * 100).toFixed(1)) : Math.round(x * 100)}%`);

function modeLine(): string {
  return config.sendMode === 'instantly'
    ? 'Send mode: LIVE (instantly). Approving a batch sends real email to real people.'
    : 'Send mode: dry run. Approving a batch records it and sends nothing.';
}

const WORKER_NOTE = 'A worker must be running for anything to happen: `pivot worker`, or `pivot serve` for everything in one process.';

/** The desk report as plain text. Everything from the synthetic panel is under one heading that says so. */
export function printDeskReport(out: (line: string) => void, t: Test, r: DeskReportView): void {
  const source = (c: { url: string | null; sourceTitle: string | null; guess: boolean }) => (c.guess || !c.url ? '[guess: no page backs this]' : `[${c.sourceTitle ? `${flat(c.sourceTitle)}, ` : ''}${c.url}]`);
  out(`Desk report: ${t.slug}  (${t.id})`);
  out(indent(t.idea, '  '));
  out('');
  if (!r.finished) out(`NOT FINISHED: the desk check is still at "${t.stage}". What follows is what is known so far.`);
  if (!r.available) out(`The report could not be read: ${r.unavailableReason ?? 'unknown reason'}  Below is what the stored rows say, with no verdict.`);
  out(`VERDICT   ${r.verdict ? r.verdictName!.toUpperCase() : 'none yet'}${r.verdict ? '   (a desk verdict: no real person has been asked)' : ''}`);
  for (const reason of r.reasons) out(`  - ${flat(reason)}`);
  out('');
  out(`Desk score  ${r.desk.score == null ? 'not scored yet' : `${Math.round(r.desk.score)} of 100`}${r.desk.summary ? `: ${flat(r.desk.summary)}` : ''}`);
  for (const f of r.desk.factors) out(`  ${pad(f.factor, 9)} ${f.rating} of ${f.max}  ${flat(f.reason)}`);
  if (!r.desk.forActiveHypothesis) out('  (written for an earlier version of the hypothesis)');
  if (r.buyer) {
    out('');
    out(`The buyer   ${r.buyer.summary ?? 'not written yet'}`);
    if (r.buyer.titles.length) out(`  Titles      ${r.buyer.titles.join(', ')}`);
    if (r.buyer.industries.length) out(`  Industries  ${r.buyer.industries.join(', ')}`);
    if (r.buyer.pain) out(`  What hurts  ${flat(r.buyer.pain)}`);
    if (r.buyer.offer) out(`  The offer   ${flat(r.buyer.offer)}`);
    for (const n of r.buyer.notes) out(`  - ${flat(n.claim)}  ${source(n)}`);
  }
  out('');
  out(`Up against  ${r.competitors.length ? plural(r.competitors.length, 'competitor or substitute', 'competitors or substitutes') : 'nothing found by research'}`);
  for (const c of r.competitors) out(`  - ${flat(c.claim)}${c.charges ? `  (charges: ${c.charges})` : ''}  ${source(c)}`);
  out('');
  if (r.panel) {
    const p = r.panel;
    const n = p.size;
    out('=== SYNTHETIC PANEL: made-up respondents played by a model. Not market evidence. ===');
    out(`  ${plural(n, 'synthetic respondent')}.  Synthetic score ${p.score == null ? 'none' : `${Math.round(p.score)} of 100`}.`);
    out(`  Has the pain (synthetic)          yes ${p.hasPain.yes}, somewhat ${p.hasPain.somewhat}, no ${p.hasPain.no}   of ${n}`);
    out(`  Would reply to a cold email (synthetic)  yes ${p.wouldReply.yes}, maybe ${p.wouldReply.maybe}, no ${p.wouldReply.no}   of ${n}`);
    if (p.angles.length) out(`  Angle that landed (synthetic)     ${p.angles.map((a) => `${a.angle} ${a.count}`).join(', ')}`);
    if (p.objections.length) out('  Objections (synthetic)');
    for (const o of p.objections) out(`    - ${o.label ? `${o.label} (${o.count} of ${n})${o.example ? ': ' : ''}` : ''}${o.example ? `"${clip(flat(o.example), 200)}"` : ''}`);
    if (p.quotes.length) out('  In their words (synthetic, written by a model)');
    for (const q of p.quotes) out(`    "${clip(flat(q.text), 300)}"  [synthetic: ${[q.name, q.title, q.company].filter(Boolean).join(', ') || 'a made-up respondent'}]`);
    out('=== end of synthetic panel ===');
  } else out('Synthetic panel  not asked.');
  if (r.marketTest) {
    out('');
    out('What a real market test would have to show');
    out(`  Proves it  ${r.marketTest.successCriteria ?? '-'}`);
    out(`  Kills it   ${r.marketTest.killCriteria ?? '-'}`);
    out(`  ${r.marketTest.note}`);
  }
  out('');
  if (t.stage === 'desk_done') out(`Nothing was sent. To get real evidence:  pivot promote ${t.slug}   To drop it:  pivot conclude ${t.slug} no_pull "<reason>"`);
  else if (!r.finished) out(WORKER_NOTE);
}

// ---------- one-shot commands ----------

async function command(command: string | undefined, args: string[], flags: Record<string, string>, io: Io, raw: string[] = []): Promise<void> {
  const out = io.out;
  /** Run something the API also does; what it refuses is a usage error here. */
  const asked = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ApiError) throw new UsageError(e.message);
      throw e;
    }
  };
  const workspaceId = flags.workspace || DEFAULT_WORKSPACE;
  const who: Principal = { workspaceId, via: 'loopback', operator: true };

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
  const stoppedLine = async () => {
    const reason = await sendingStopped();
    if (reason !== null) out(`ALL SENDING IS STOPPED: ${reason}  (allow it again with: pivot start)`);
  };

  switch (command) {
    case 'new': {
      const idea = args.join(' ').trim();
      if (!idea) throw new UsageError('Describe the idea:  pivot new "<idea>" [--budget N]');
      const t = await createTest(idea, { budgetUsd: dollars(flags.budget, 'budget'), workspaceId });
      out(`Started test ${t.slug}  (${t.id}), budget ${money(t.budget_usd)}. Its first stage is queued.`);
      out(WORKER_NOTE);
      return;
    }

    case 'check': {
      const idea = args.join(' ').trim();
      if (!idea) throw new UsageError('Describe the idea:  pivot check "<idea>" [--budget N]');
      const t = await asked(() => startTest(workspaceId, { idea, deskOnly: true, budgetUsd: dollars(flags.budget, 'budget') }));
      out(`Started a desk check: ${t.slug}  (${t.id}), budget ${money(t.budget_usd)}. Its first stage is queued.`);
      out('It researches the space, writes a hypothesis, asks a synthetic panel and scores the idea. It costs cents and sends nothing to anyone.');
      out(WORKER_NOTE);
      out(`When it is done, read it:  pivot report ${t.slug}   then, if you want real evidence:  pivot promote ${t.slug}`);
      return;
    }
    case 'discover': {
      const whoToAsk = args.join(' ').trim();
      if (!whoToAsk) throw new UsageError('Say who to ask:  pivot discover "<a role, at a kind of company>" [--budget N]');
      const t = await asked(() => startTest(workspaceId, { idea: whoToAsk, kind: 'discovery', budgetUsd: dollars(flags.budget, 'budget') }));
      out(`Started a discovery test: ${t.slug}  (${t.id}), budget ${money(t.budget_usd)}. Its first stage is queued.`);
      out('It works out who to ask and what to ask them, finds those people, and drafts short emails that ask about their problems. Nothing is sent until you approve it.');
      const sender = await readSenderProfile(workspaceId);
      out(sender ? `The emails are written as ${sender.name}, ${sender.role}${sender.company ? ` at ${sender.company}` : ''}, using only the ${plural(sender.facts.length, 'fact')} you entered.` : 'No sender profile is set, so the emails can say nothing about who is asking. Set one:  pivot sender set --name ".." --role ".." --fact ".."');
      out(WORKER_NOTE);
      out('The problems people name come back as ideas:  pivot ideas --source discovery');
      return;
    }
    case 'report': {
      const t = await needTest(args[0]);
      printDeskReport(out, t, await deskReportFor(t));
      return;
    }
    case 'promote': {
      const t = await needTest(args[0]);
      const after = await asked(() => promoteByPerson(t));
      out(`Promoted ${after.slug}. It is waiting for a place in the market (up to ${config.maxInMarket} tests at once), then builds a page, finds people and drafts outreach.`);
      out('Nothing is sent until you approve the batch.');
      out(WORKER_NOTE);
      return;
    }
    case 'ideas': {
      const status = flags.all === 'true' ? 'all' : flags.status || 'new';
      const { ideas, totals } = await asked(() => ideaList(workspaceId, { status, source: flags.source || undefined, limit: Number(flags.limit) || 100 }));
      if (!ideas.length) {
        out(totals.new + totals.started + totals.dismissed === 0 ? 'No ideas from the market yet. Ask people:  pivot discover "<who to ask>"   or index open-source projects:  pivot repos index' : 'No ideas match.');
        return;
      }
      out(`${plural(totals.new, 'new idea')} from the market (${totals.bySource.discovery} from discovery, ${totals.bySource.repo} from open-source projects); ${totals.started} started, ${totals.dismissed} dismissed.`);
      for (const c of ideas) {
        out('');
        out(`${c.id}  ${c.source === 'repo' ? 'open source' : 'discovery'}  score ${c.score == null ? '-' : Math.round(c.score)}  ${c.status}${c.test ? `: ${c.test.slug}` : ''}`);
        out(`  ${flat(c.title)}`);
        out(indent(clip(flat(c.idea), 400), '  '));
        if (c.sourceTest) out(`  From the discovery test ${c.sourceTest.slug}`);
        if (c.repo) out(`  Project ${c.repo.full_name}: ${c.repo.stars.toLocaleString('en-US')} stars, licence ${c.repo.license_spdx ?? 'none'} (${c.repo.license_class})`);
        for (const e of c.evidence.slice(0, 5)) out(`    ${e.kind === 'reply' ? 'a real person wrote' : 'fact'}: ${e.kind === 'reply' ? `"${clip(flat(e.text), 240)}"` : clip(flat(e.text), 240)}`);
        if (c.evidence.length > 5) out(`    and ${c.evidence.length - 5} more`);
        if (c.status === 'new') out(`  pivot idea start ${c.id} [--desk]   or   pivot idea dismiss ${c.id}`);
      }
      return;
    }
    case 'idea': {
      const [sub, id] = args;
      if (sub === 'start' && id) {
        const { test: t, already } = await asked(() => startIdea(workspaceId, id, { deskOnly: flags.desk === 'true', budgetUsd: dollars(flags.budget, 'budget'), licenseReviewed: flags['license-reviewed'] === 'true' }));
        if (already) {
          out(`A test was already started from that idea: ${t.slug}  (${t.id}).`);
          return;
        }
        out(`Started ${t.desk_only ? 'a desk check' : 'a test'} from that idea: ${t.slug}  (${t.id}), budget ${money(t.budget_usd)}.`);
        out(t.desk_only ? `It sends nothing. When it is done:  pivot report ${t.slug}` : 'Nothing is sent until you approve it.');
        out(WORKER_NOTE);
        return;
      }
      if (sub === 'dismiss' && id) {
        await asked(() => dismissIdea(workspaceId, id));
        out(`Dismissed ${id}. It is out of the inbox; the evidence is kept.`);
        return;
      }
      throw new UsageError('Usage:  pivot idea start <id> [--desk] [--budget N] | dismiss <id>   (ids: pivot ideas)');
    }
    case 'repos': {
      if (args[0] === 'index') {
        const r = await queueRepoIndex();
        out(r.queued ? 'Queued a refresh of the index of open-source projects. This command does not run it.' : r.message);
        if (r.queued) out(WORKER_NOTE);
        return;
      }
      if (args.length) throw new UsageError('Usage:  pivot repos [--sort growth|gap|stars] [--license permissive|restricted|none] [--min-stars N]   or   pivot repos index');
      if (flags.sort && !(REPO_SORTS as readonly string[]).includes(flags.sort)) throw new UsageError(`--sort is one of: ${REPO_SORTS.join(', ')}`);
      const list = await asked(() => repoList(workspaceId, { sort: flags.sort || 'gap', licenseClass: flags.license || undefined, minStars: flags['min-stars'], limit: flags.limit || 50 }));
      if (!list.repos.length) {
        out(list.totals.indexed === 0 ? 'No open-source projects indexed yet. Refresh the index:  pivot repos index   or add one:  pivot repo add <owner/name>' : 'No projects match.');
        return;
      }
      const by = list.totals.byLicense;
      out(`${plural(list.totals.indexed, 'project')} indexed: ${by.permissive} permissive, ${by.restricted} restricted, ${by.none} with no licence. Sorted by ${list.sort === 'gap' ? 'go-to-market gap' : list.sort === 'growth' ? 'growth' : 'stars'}.`);
      out('');
      out(`${pad('PROJECT', 36)} ${padL('STARS', 8)} ${padL('/DAY', 7)} ${padL('GAP', 4)} ${pad('LICENCE', 24)} ${pad('SELLS', 8)} STATE`);
      for (const r of list.repos) {
        const sells = r.has_commercial_offering == null ? 'unknown' : r.has_commercial_offering ? 'yes' : 'no';
        const state = r.candidate?.testSlug ? `test: ${r.candidate.testSlug}` : r.candidate ? `idea ${r.candidate.status}` : '';
        out(
          `${pad(clip(r.full_name, 36), 36)} ${padL(r.stars.toLocaleString('en-US'), 8)} ${padL(r.stars_per_day == null ? '-' : Number(r.stars_per_day.toFixed(1)), 7)} ${padL(r.gtm_gap_score == null ? '-' : Math.round(r.gtm_gap_score), 4)} ${pad(clip(`${r.license_spdx ?? 'none'} (${r.license_class})`, 24), 24)} ${pad(sells, 8)} ${state}`,
        );
        if (r.gtm_gap_reason) out(`    ${clip(flat(r.gtm_gap_reason), 150)}`);
      }
      out('');
      out('GAP is 0 to 100: strong pull for the product, weak go-to-market. SELLS: whether the project already has a commercial offering.');
      for (const k of ['permissive', 'restricted', 'none'] as const) out(`${k}: ${LICENSE_MEANING[k]}`);
      out('Start a test:  pivot repo start <owner/name> [--desk]');
      return;
    }
    case 'repo': {
      const [sub, ref] = args;
      if (sub === 'add' && ref) {
        const r = await asked(() => addRepoByRef(ref));
        out(`Added ${r.full_name}: ${r.stars.toLocaleString('en-US')} stars, licence ${r.license_spdx ?? 'none'} (${r.license_class}).`);
        out(LICENSE_MEANING[r.license_class]);
        if (r.license_class !== 'none') out(`Start a test:  pivot repo start ${r.full_name} [--desk]${r.license_class === 'restricted' ? ' --license-reviewed' : ''}`);
        return;
      }
      if (sub === 'start' && ref) {
        const r = await asked(() => needRepo(ref));
        const { test: t, already } = await asked(() => startRepoTest(workspaceId, r, { deskOnly: flags.desk === 'true', budgetUsd: dollars(flags.budget, 'budget'), licenseReviewed: flags['license-reviewed'] === 'true' }));
        if (already) {
          out(`${r.full_name} already has a test here: ${t.slug}  (${t.id}).`);
          return;
        }
        out(`Started ${t.desk_only ? 'a desk check' : 'a test'} to take ${r.full_name} to market: ${t.slug}  (${t.id}), budget ${money(t.budget_usd)}.`);
        out(`Licence ${r.license_spdx ?? 'none'} (${r.license_class}). ${LICENSE_MEANING[r.license_class]}`);
        out('Outreach will say plainly that this is independent of the project and its maintainers. Nothing is sent until you approve it.');
        out(WORKER_NOTE);
        return;
      }
      if (sub === 'dismiss' && ref) {
        const r = await asked(() => needRepo(ref));
        await serverDeps.dismissRepo(r.id);
        out(`Dismissed ${r.full_name}. It is out of the index and its unstarted idea went with it.`);
        return;
      }
      throw new UsageError('Usage:  pivot repo add <owner/name|url> | start <owner/name> [--desk] [--license-reviewed] | dismiss <owner/name>   (see: pivot repos)');
    }
    case 'sender': {
      const [sub] = args;
      const show = (p: NonNullable<Awaited<ReturnType<typeof readSenderProfile>>>) => {
        out(`Name     ${p.name}`);
        out(`Role     ${p.role}`);
        out(`Company  ${p.company || '(none)'}`);
        out(p.facts.length ? 'Facts    your own true statements; outreach may repeat them as written and add nothing to them' : 'Facts    none. Outreach will say nothing about your background.');
        p.facts.forEach((f, i) => out(`  ${i + 1}. ${f}`));
      };
      if (sub === 'show' || sub === undefined) {
        const p = await readSenderProfile(workspaceId);
        if (!p) {
          out('No sender profile yet. Outreach can say nothing about who is writing until you set one:');
          out('  pivot sender set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]');
          out('Facts are your own true statements about yourself. Only you enter them.');
          return;
        }
        show(p);
        return;
      }
      if (sub === 'set') {
        if (args.length > 1) throw new UsageError(`Unexpected "${args[1]}". Put each value in quotes after its flag:  pivot sender set --name ".." --role ".." --fact ".."`);
        const facts = repeated(raw, 'fact');
        if (flags.fact !== undefined && facts.some((f) => !f.trim())) throw new UsageError('--fact needs a sentence after it.');
        if (flags.fact !== undefined && !facts.length) throw new UsageError('--fact needs a sentence after it.');
        if (flags.name === undefined && flags.role === undefined && flags.company === undefined && !facts.length) {
          throw new UsageError('Nothing to set. Usage:  pivot sender set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]');
        }
        const before = await readSenderProfile(workspaceId);
        const saved = await asked(() =>
          saveSenderProfile(workspaceId, {
            name: flags.name ?? before?.name ?? '',
            role: flags.role ?? before?.role ?? '',
            company: flags.company ?? before?.company ?? '',
            facts: facts.length ? facts : (before?.facts ?? []),
          }),
        );
        out('Saved. Outreach is written as:');
        show(saved);
        out('Every fact above may be repeated to strangers as true. Remove any that is not:  pivot sender set --fact ".." (replaces all facts)');
        return;
      }
      throw new UsageError('Usage:  pivot sender show | set --name ".." --role ".." [--company ".."] --fact ".." [--fact ".."]');
    }
    case 'import': {
      const file = args[0];
      if (!file) throw new UsageError('Which file?  pivot import <file> [--budget N]   (one idea per line)');
      if (!existsSync(file)) throw new UsageError(`No file ${file}`);
      const lines = parseIdeas(readFileSync(file, 'utf8'));
      if (!lines.length) throw new UsageError(`${file} has no ideas in it. Put one idea on each line.`);
      const tooLong = lines.findIndex((l) => l.length > 4000);
      if (tooLong >= 0) throw new UsageError(`Idea ${tooLong + 1} is longer than 4000 characters. Nothing was imported.`);
      const budgetUsd = dollars(flags.budget, 'budget');
      const deskOnly = flags.desk === 'true';
      // createTests skips repeats within one call; keep it to one call per chunk so a long file shows progress.
      const seen = new Set<string>();
      const unique = lines.filter((l) => !seen.has(l.toLowerCase()) && !!seen.add(l.toLowerCase()));
      let made = 0;
      for (let i = 0; i < unique.length; i += 200) {
        made += (await createTests(unique.slice(i, i + 200), { budgetUsd, workspaceId, deskOnly })).length;
        if (unique.length > 200) out(`  ${made} of ${unique.length} started`);
      }
      out(`Started ${plural(made, 'test')} from ${file}${lines.length > unique.length ? ` (${plural(lines.length - unique.length, 'repeat')} skipped)` : ''}.`);
      out(deskOnly ? 'Each is a desk check: researched, put to a synthetic panel and scored. Nothing is sent; promote the ones you want in the market.' : `Each is researched and scored first. The best ${config.maxInMarket} at a time go to market; the rest wait for a place.`);
      out(WORKER_NOTE);
      return;
    }

    case 'list':
    case 'ls': {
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
        needsMe: flags.needs === 'true',
        takeoff: flags.takeoff === 'true',
        q: flags.q,
      });
      const t = board.totals;
      if (!t.ideas) {
        out('No tests yet. Start one:  pivot new "<idea>"   a desk check only:  pivot check "<idea>"   or many:  pivot import <file>');
        return;
      }
      await stoppedLine();
      out(
        `${plural(t.ideas, 'idea')}: ${t.atDesk} being scored, ${t.awaitingCapacity} scored and waiting, ${t.inMarket} of ${t.maxInMarket} in the market, ${t.takenOff} taken off, ${t.concluded} concluded.`,
      );
      if (t.deskDone) out(`${plural(t.deskDone, 'desk check')} finished and waiting for you to read:  pivot list --stage desk_done   then  pivot report <test>`);
      if (t.needsMe) out(`${plural(t.needsMe, 'test')} waiting on you:  pivot list --needs`);
      out('');
      if (!board.rows.length) {
        out('No tests match.');
        return;
      }
      out(`${pad('ID', 12)} ${pad('TEST', 30)} ${pad('KIND', 9)} ${pad('STAGE', 18)} ${pad('STATE', 22)} ${padL('DESK', 4)} ${padL('PANEL*', 6)} ${padL('SIGNAL', 6)} ${padL('SENT', 5)} ${padL('POS', 4)} ${padL('SIGNUP', 6)}  SPEND`);
      for (const r of board.rows) {
        const state =
          r.status === 'concluded'
            ? `concluded${r.verdict ? `: ${r.verdict.replace('_', ' ')}` : ''}`
            : r.takeoff_at
              ? 'TAKEOFF'
              : r.needsReason === 'approval'
                ? 'NEEDS YOU: approval'
                : r.needsReason === 'uncertain_effect'
                  ? 'NEEDS YOU: resolve'
                  : r.status === 'paused'
                    ? 'NEEDS YOU: paused'
                    : r.needsReason === 'desk_done'
                      ? 'NEEDS YOU: read report'
                    : r.running
                      ? 'running'
                      : 'active';
        out(
          `${pad(r.id, 12)} ${pad(clip(r.slug, 30), 30)} ${pad(r.kind, 9)} ${pad(r.stage, 18)} ${pad(state, 22)} ${padL(r.desk_score == null ? '-' : Math.round(r.desk_score), 4)} ${padL(r.panel_score == null ? '-' : Math.round(r.panel_score), 6)} ${padL(percent(r.signal_score), 6)} ${padL(r.metrics.sent, 5)} ${padL(r.metrics.positive, 4)} ${padL(r.metrics.signups, 6)}  ${money(r.spent_usd)} / ${money(r.budget_usd)}`,
        );
      }
      out('');
      if (board.rows.some((r) => r.panel_score != null)) out('* PANEL is the synthetic panel\'s read, 0 to 100: made-up respondents played by a model. It is never market evidence.');
      if (board.pages > 1) out(`Page ${board.page} of ${board.pages} (${board.total} tests).  Next:  pivot list --page ${Math.min(board.pages, board.page + 1)}`);
      out(modeLine());
      return;
    }

    case 'status': {
      const t = await needTest(args[0]);
      const d = await testDetail(who, t);
      const m = d.metrics;
      out(`${t.slug}  (${t.id})`);
      out(indent(t.idea, '  '));
      out('');
      const o = d.origin;
      out(`Kind      ${t.kind === 'discovery' ? 'discovery: asks people what their problems are' : t.kind === 'repo' ? `open-source project${o.repo ? ` ${o.repo.full_name}, licence ${o.repo.license_spdx ?? 'none'} (${o.repo.license_class})` : ''}` : 'idea'}${t.desk_only ? ', desk check only' : ''}`);
      if (o.parent) out(`From      the discovery test ${o.parent.slug}${o.candidate ? `, idea "${clip(flat(o.candidate.title), 80)}"` : ''}`);
      out(`State     ${t.status}${t.takeoff_at ? `, TOOK OFF ${when(t.takeoff_at)}` : ''}${t.pause_reason ? `  (${t.pause_reason})` : ''}`);
      out(`Stage     ${t.stage}, cycle ${t.cycle}`);
      if (t.verdict) out(`Verdict   ${t.verdict.replace('_', ' ')}: ${t.verdict_reason ?? ''}`);
      out(`Spend     ${money(t.spent_usd)} of ${money(t.budget_usd)}`);
      out(`Desk      ${t.desk_score == null ? 'not scored yet' : `${Math.round(t.desk_score)} of 100`}${t.desk_score_reason ? `: ${flat(t.desk_score_reason)}` : ''}`);
      if (d.panel) out(`Panel     SYNTHETIC, not market evidence: ${d.panel.score == null ? 'not scored' : `${Math.round(d.panel.score)} of 100`}${d.panel.size ? `, ${plural(d.panel.size, 'made-up respondent')}` : ''}.  pivot report ${t.slug}`);
      out(`Signal    ${d.portfolio.signal.text}`);
      if (d.waiting) out(`Now       ${d.waiting}`);
      if (d.job) out(`Job       ${d.job.status}, due ${when(d.job.runAt)}, attempt ${d.job.attempts} of ${d.job.maxAttempts}`);

      const active = d.hypotheses.filter((h) => h.status === 'active').pop() ?? d.hypotheses[d.hypotheses.length - 1];
      if (active) {
        out('');
        out(`Hypothesis v${active.version} (${active.status})`);
        out(`  Customer  ${active.icp?.summary ?? ''}`);
        out(`  Pain      ${active.pain}`);
        out(`  Offer     ${active.offer}`);
        out(`  Proves it ${active.success_criteria}`);
        out(`  Kills it  ${active.kill_criteria}`);
        if (d.hypotheses.length > 1) {
          out('  Path');
          for (const h of d.hypotheses) out(`    v${h.version} ${pad(h.status, 8)} ${clip(flat(h.rationale), 90)}`);
        }
      }
      const sf = d.sendsFrom;
      out(`Sends from ${sf.sender ? senderLine(sf.sender) : 'NO MAILBOX of its own: nothing can be sent'}${sf.sender && !sf.sender.shared ? `, ${sf.status}, warm-up ${sf.warmupScore ?? '-'}, ${sf.sentToday} of ${sf.dailyLimit} today` : ''}`);
      if (sf.problem) out(`          ${sf.problem}`);
      if (d.page) out(`\nPage      ${d.page.url}  (${d.page.status})`);
      for (const dom of d.domains) out(`Domain    ${dom.hostname}  (${dom.status})`);
      for (const r of d.repos) out(`Project   ${r.repo.full_name}  (${r.relation === 'subject' ? 'the project being sold' : 'could be built on'}; licence ${r.repo.license_spdx ?? 'none'}, ${r.repo.license_class})${r.reason ? `: ${clip(flat(r.reason), 120)}` : ''}`);
      if (d.candidates.length) out(`\n${plural(d.candidates.length, 'idea')} came out of this discovery test:  pivot ideas --source discovery`);

      out('');
      out(`Prospects ${m.prospects}   Sent ${m.sent}   Dry run ${m.dryRun}   Clicks ${m.linkClicks}   Page views ${m.pageViews}   Sign-ups ${m.signups}`);
      out(`Replies   ${m.replies}  (positive ${m.positive}, neutral ${m.neutral}, negative ${m.negative})   Unsubscribes ${m.unsubscribes}   Bounces ${m.bounces}`);
      if (m.byVariant.length) {
        out('');
        out(`  ${pad('VAR', 4)} ${pad('ANGLE', 24)} ${padL('SENT', 5)} ${padL('DRY', 4)} ${padL('REPLY', 5)} ${padL('POS', 4)} ${padL('CLICK', 5)} ${padL('SIGNUP', 6)}  SUBJECT`);
        for (const v of m.byVariant) {
          out(`  ${pad(v.label, 4)} ${pad(clip(v.angle, 24), 24)} ${padL(v.sent, 5)} ${padL(v.dryRun, 4)} ${padL(v.replies, 5)} ${padL(v.positive, 4)} ${padL(v.linkClicks, 5)} ${padL(v.signups, 6)}  ${clip(v.subject, 50)}`);
        }
      }
      if (d.runs.length) {
        out('\nRecent runs');
        for (const r of d.runs.slice(0, 8)) out(`  ${when(r.started_at)}  ${pad(r.stage, 12)} ${pad(r.status, 9)} ${money(r.cost_usd)}  ${clip(flat(r.error ?? r.summary ?? ''), 80)}`);
      }
      const uncertain = d.effects.filter((e) => e.uncertain);
      if (uncertain.length) out(`\n${plural(uncertain.length, 'outside action')} with an unknown outcome:  pivot effects --uncertain`);
      if (d.test.pendingApprovals) out(`\n${plural(d.test.pendingApprovals, 'approval')} waiting for you:  pivot approvals`);
      return;
    }

    case 'run': {
      const t = await needTest(args[0]);
      try {
        await runNow(t.id);
      } catch (e) {
        throw new UsageError(e instanceof Error ? e.message : String(e));
      }
      out(`Queued the ${t.stage} stage of ${t.slug} to run now. This command does not run it.`);
      out(WORKER_NOTE);
      out(`Watch it:  pivot status ${t.slug}`);
      return;
    }

    case 'senders': {
      const [sub, ref] = args;
      try {
        if (!sub || sub === 'list') {
          const { mailboxes, rules } = await sendingMailboxes(workspaceId);
          out(`A mailbox is ready at warm-up ${READY_WARMUP_SCORE} or more. One test per domain; a domain a test sent from cools down ${DOMAIN_COOLDOWN_DAYS} days after it is let go.`);
          out(`Protected domains (never send): ${rules.protectedDomains.length ? rules.protectedDomains.join(', ') : 'NONE SET. Set PIVOT_PROTECTED_DOMAINS to your own domains.'}`);
          out(`Shared mailbox fallback: ${rules.sharedSender === 'allow' ? `allowed (PIVOT_SHARED_SENDER=allow${rules.sharedSet ? '' : ', but INSTANTLY_SENDING_ACCOUNT is not set'})` : 'refused: a test without its own mailbox sends nothing'}`);
          if (!mailboxes.length) {
            out('');
            out('No mailboxes yet. Add one in Instantly, warm it up, then:  pivot senders sync');
            return;
          }
          out('');
          out(`${pad('MAILBOX', 34)} ${pad('STATUS', 8)} ${padL('WARM', 4)} ${padL('TODAY', 7)}  HELD BY`);
          for (const m of mailboxes) {
            out(
              `${pad(clip(m.email, 34), 34)} ${pad(m.protected ? 'PROTECT' : m.status, 8)} ${padL(m.warmupScore ?? '-', 4)} ${padL(`${m.sentToday}/${m.dailyLimit}`, 7)}  ${m.heldBy ? m.heldBy.slug : m.unavailable ? `- (${clip(flat(m.unavailable), 70)})` : '- free'}`,
            );
            if (m.pauseReason) out(`    paused by Pivot: ${clip(flat(m.pauseReason), 120)}`);
          }
          return;
        }
        if (sub === 'sync') {
          const r = await serverDeps.syncIdentities(workspaceId);
          out(`Read ${plural(r.added.length + r.updated, 'mailbox', 'mailboxes')} from Instantly: ${r.added.length} new, ${r.ready} ready. Nothing was changed in Instantly.`);
          if (r.missing.length) out(`No longer in Instantly, so paused here: ${r.missing.join(', ')}`);
          out('See them:  pivot senders');
          return;
        }
        if (sub === 'assign') {
          const t = await needTest(ref);
          const m = await assignByPerson(t, flags.email || undefined);
          out(`${t.slug} sends from ${m.email} (domain ${m.domain}). No other test will be given ${m.domain} while it holds it.`);
          return;
        }
        if (sub === 'release') {
          const t = await needTest(ref);
          const r = await releaseByPerson(t, flags.reason);
          if (!r.released) out(`${t.slug} held no mailbox.`);
          else out(`${t.slug} no longer sends from ${r.email}.${r.cooldownUntil ? ` It sent from it, so its domain cools down until ${r.cooldownUntil.slice(0, 10)}.` : ' It sent nothing from it, so the domain is free now.'}`);
          if (r.released) out(`It sends nothing until it has another:  ${addMailboxSteps(t.slug)}`);
          return;
        }
        if (sub === 'retire') {
          const r = await retireMailbox(workspaceId, ref, flags.reason);
          out(`Retired ${r.email}. It is never given to a test again.${r.releasedFrom ? ' The test that held it no longer has a mailbox.' : ''}`);
          return;
        }
        if (sub === 'resume') {
          const r = await resumeMailbox(workspaceId, ref);
          out(`Lifted Pivot's pause on ${r.email}. Run  pivot senders sync  so Instantly's status and warm-up decide whether it is ready.`);
          return;
        }
      } catch (e) {
        if (e instanceof ApiError) throw new UsageError(e.message);
        throw e;
      }
      throw new UsageError('Usage:  pivot senders [list] | sync | assign <test> [--email ..] | release <test> | retire <email> [--reason ..] | resume <email>');
    }

    case 'approvals': {
      const pending = await pendingIn(workspaceId, 50);
      if (!pending.length) {
        out('Nothing is waiting for you.');
        return;
      }
      await stoppedLine();
      out(modeLine());
      for (const a of pending) {
        const d = await approvalDetail(a);
        out('\n' + '='.repeat(72));
        out(`${d.id}   ${d.kind === 'send_batch' ? 'Send a batch of email' : 'Change a playbook'}   asked ${when(d.created_at)}`);
        if (d.test) out(`Test: ${d.test.slug}  (${clip(flat(d.test.idea), 80)})`);
        out(d.summary);
        if (d.batch) {
          out(d.batch.sender ? `From:    ${senderLine(d.batch.sender)}` : 'From:    NO SENDING MAILBOX. Approving sends nothing until the test has one.');
          if (d.batch.page) out(`Page the emails link to: ${d.batch.page.url}`);
          d.batch.messages.forEach((m, i) => {
            const r = m.recipient;
            const whoTo = r ? `${r.name ?? '(no name)'}${r.title ? `, ${r.title}` : ''}${r.company ? ` at ${r.company}` : ''}${r.email ? ` <${r.email}>` : ''}` : '(unknown recipient)';
            out(`\n--- Email ${i + 1} of ${d.batch!.messages.length}${m.variant ? `, variant ${m.variant.label} (${m.variant.angle})` : ''}${m.status !== 'held' ? `  [${m.status}]` : ''}`);
            out(`To:      ${whoTo}`);
            out(`Subject: ${m.subject ?? ''}`);
            out('');
            out(indent(m.body));
          });
        }
        if (d.playbookChange) {
          out(`Playbook: ${d.playbookChange.playbook}.md`);
          out(`Why: ${d.playbookChange.reason}`);
          out('\n--- Now');
          out(indent(d.playbookChange.before || '(no such playbook yet)'));
          out('\n--- Proposed');
          out(indent(d.playbookChange.after));
        }
        out(`\nDecide:  pivot approve ${d.id} [--note "..."]   or   pivot reject ${d.id} [--note "..."]`);
      }
      return;
    }

    case 'approve':
    case 'reject': {
      const decision = command === 'approve' ? 'approved' : 'rejected';
      const a = await needApproval(args[0]);
      if (a.status !== 'pending') throw new UsageError(`That approval was already ${a.status}.`);
      const d = await approvalDetail(await decide(a.id, decision, flags.note?.trim() || undefined));
      if (decision === 'approved') {
        if (d.batch) {
          const n = plural(d.batch.messages.length, 'email');
          out(config.sendMode === 'instantly' ? `Approved. ${n} will be SENT FOR REAL when a worker runs the send stage.` : `Approved. Dry run: ${n} will be recorded as a dry run and nothing is sent.`);
          await stoppedLine();
        } else if (d.playbookChange) out(`Approved. playbooks/${d.playbookChange.playbook}.md was updated.`);
      } else {
        out(d.batch ? 'Rejected. The held emails were cancelled; the test pauses so you can resume it to redraft.' : 'Rejected. Nothing was changed.');
      }
      return;
    }

    case 'pause': {
      const t = await needTest(args[0]);
      if (t.status === 'concluded') throw new UsageError('That test is concluded.');
      await pauseTest(t.id, args.slice(1).join(' ').trim() || flags.reason || 'Paused by you.');
      out(`Paused ${t.slug}. Resume it with:  pivot resume ${t.slug}`);
      return;
    }

    case 'resume': {
      const t = await needTest(args[0]);
      if (t.status === 'concluded') throw new UsageError('That test is concluded.');
      const uncertain = await all<EffectRow>("SELECT * FROM effects WHERE test_id = ? AND status = 'uncertain'", t.id);
      if (uncertain.length) throw new UsageError(`${t.slug} has an outside action whose outcome is unknown. Resolve it first:  pivot effects --uncertain --test ${t.slug}`);
      const after = await resumeTest(t.id, { addBudgetUsd: dollars(flags['add-budget'], 'add-budget') });
      out(`Resumed ${after.slug}. Budget ${money(after.budget_usd)}, spent ${money(after.spent_usd)}.`);
      return;
    }

    case 'conclude': {
      const t = await needTest(args[0]);
      const verdict = args[1] as Verdict;
      if (!['pull', 'no_pull', 'inconclusive'].includes(verdict)) throw new UsageError('The verdict must be pull, no_pull or inconclusive.');
      const reason = args.slice(2).join(' ').trim();
      if (!reason) throw new UsageError('Give the reason:  pivot conclude <test> <verdict> "<reason>"');
      if (t.status === 'concluded') throw new UsageError('That test is already concluded.');
      await concludeByPerson(t, verdict, reason);
      out(`Concluded ${t.slug}: ${verdict.replace('_', ' ')}. Anything waiting to be sent was cancelled.`);
      return;
    }

    case 'learnings': {
      const rows = await all<Learning & { test_slug: string | null }>(
        'SELECT l.*, t.slug AS test_slug FROM learnings l LEFT JOIN tests t ON t.id = l.test_id WHERE l.workspace_id = ? ORDER BY l.topic, l.created_at DESC LIMIT 500',
        workspaceId,
      );
      if (!rows.length) {
        out('Nothing learned yet. Learnings are written when a test finishes a cycle.');
        return;
      }
      let topic = '';
      for (const l of rows) {
        if (l.topic !== topic) {
          topic = l.topic;
          out(`\n${topic.toUpperCase()}`);
        }
        out(`  - ${l.text}`);
        if (l.evidence) out(`      evidence: ${l.evidence}`);
        out(`      ${l.scope === 'global' ? 'applies to all tests' : `from ${l.test_slug ?? 'a test'}`}, ${l.created_at.slice(0, 10)}`);
      }
      return;
    }

    case 'effects': {
      const test = flags.test ? await needTest(flags.test) : null;
      const onlyUncertain = flags.uncertain === 'true';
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
      if (!rows.length) {
        out(onlyUncertain ? 'No outside action has an unknown outcome.' : 'Nothing in the ledger yet.');
        return;
      }
      for (const e of rows) {
        out(`${when(e.created_at)}  ${pad(e.status.toUpperCase(), 9)} ${pad(e.kind, 28)} ${pad(e.test_slug ?? '-', 24)} ${e.cost_usd ? money(e.cost_usd) : ''}`);
        out(`    key: ${e.idempotency_key}`);
        if (e.error) out(`    ${clip(flat(e.error), 200)}`);
        if (e.status === 'uncertain') {
          out(indent(whatToCheck(e)));
          out(`    pivot resolve '${e.idempotency_key}' done [--response '<json>']   or   pivot resolve '${e.idempotency_key}' failed`);
        }
      }
      return;
    }

    case 'resolve': {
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
      out(outcome === 'done' ? 'Recorded: it happened. Pivot will not do it again.' : 'Recorded: it did not happen. Pivot will do it again when the test runs.');
      if (e.test_slug) out(`The test is still paused. Resume it:  pivot resume ${e.test_slug}`);
      return;
    }

    case 'queue': {
      const q = await queueStats();
      out(`Waiting   ${q.queued}  (${q.due} due now)`);
      out(`Running   ${q.running}`);
      out(`Dead      ${q.dead}`);
      out(`Oldest due job has waited ${Math.round(q.oldestDueSeconds)}s${q.oldestDueSeconds > 60 ? '  <- is a worker running?' : ''}`);
      const dead = await deadJobs(20);
      if (dead.length) {
        out('\nDead jobs (each one paused its test; resume the test to try again)');
        for (const j of dead) out(`  ${when(j.finished_at)}  ${pad(j.kind, 16)} ${pad(j.test_slug ?? '-', 28)} ${clip(flat(j.last_error ?? ''), 90)}`);
      }
      return;
    }

    case 'breakers': {
      const list = await breakers();
      if (!list.length) {
        out('No provider has failed recently. Every circuit breaker is closed.');
        return;
      }
      for (const b of list) out(`${pad(b.provider, 14)} ${b.open ? `OPEN until ${when(b.openUntil)}   (pivot breaker reset ${b.provider})` : `closed, ${plural(b.recentFailures, 'recent failure')}`}`);
      return;
    }

    case 'breaker': {
      if (args[0] !== 'reset' || !args[1]) throw new UsageError('Usage:  pivot breaker reset <provider>   (see: pivot breakers)');
      const removed = await resetBreaker(args[1]);
      out(removed ? `Reset the circuit breaker for ${args[1]}. Calls to it are allowed again.` : `There was no circuit breaker for ${args[1]}.`);
      return;
    }

    case 'graduate': {
      const t = await needTest(args[0]);
      const outDir = flags.out ? resolve(flags.out) : t.workspace_id === DEFAULT_WORKSPACE ? undefined : join(config.root, 'companies', t.workspace_id, t.slug);
      const result = await graduate(t.id, { outDir });
      out(`Graduated ${t.slug} to ${result.dir}`);
      for (const f of result.files) out(`  ${f}`);
      out('Contacts and replies are in private/, which is git-ignored. Nothing was bought, deployed or sent.');
      return;
    }

    case 'domain': {
      const [sub, ref, hostname] = args;
      try {
        if (sub === 'list') {
          const rows = ref
            ? (await all<{ hostname: string; status: string; slug: string }>('SELECT d.hostname, d.status, t.slug FROM domains d JOIN tests t ON t.id = d.test_id WHERE t.id = ? ORDER BY d.hostname', (await needTest(ref)).id))
            : await all<{ hostname: string; status: string; slug: string }>('SELECT d.hostname, d.status, t.slug FROM domains d JOIN tests t ON t.id = d.test_id WHERE t.workspace_id = ? ORDER BY d.hostname', workspaceId);
          if (!rows.length) out('No custom domains.');
          for (const r of rows) out(`${pad(r.hostname, 40)} ${pad(r.status, 8)} ${r.slug}`);
          return;
        }
        if (sub === 'add') {
          const d = await attachDomain(await needTest(ref), hostname);
          out(`Attached ${d.hostname} to ${ref} as ${d.status}. Nothing is served on it yet.`);
          out(`Point its DNS at Pivot's public edge, then:  pivot domain activate ${ref} ${d.hostname}`);
          return;
        }
        if (sub === 'activate') {
          const d = await activateDomain(await needTest(ref), hostname);
          out(`${d.hostname} is active: the public edge serves this test's page on it.`);
          return;
        }
        if (sub === 'remove') {
          await detachDomain(await needTest(ref), hostname);
          out(`Removed ${hostname} from ${ref}.`);
          return;
        }
      } catch (e) {
        if (e instanceof ApiError) throw new UsageError(e.message);
        throw e;
      }
      throw new UsageError('Usage:  pivot domain add <test> <hostname> | activate <test> <hostname> | list [test] | remove <test> <hostname>');
    }

    case 'token': {
      const [sub, ...rest] = args;
      if (sub === 'create') {
        const label = rest.join(' ').trim();
        if (!label) throw new UsageError('Give the token a label:  pivot token create <label> [--workspace ws_id]');
        if (workspaceId !== DEFAULT_WORKSPACE) await ensureWorkspace(workspaceId, flags['workspace-name']);
        const made = await createToken(label, workspaceId);
        out(`Token ${made.id} for workspace ${made.workspaceId} ("${made.label}"):`);
        out('');
        out(`  ${made.token}`);
        out('');
        out('This is the only time it is shown; only its hash is stored. Send it as:  Authorization: Bearer <token>');
        out('It can read and change only the tests, approvals and learnings of that workspace.');
        return;
      }
      if (sub === 'list') {
        const rows = await listTokens(flags.workspace ? workspaceId : undefined);
        if (!rows.length) out('No API tokens. Make one:  pivot token create <label>');
        for (const r of rows) out(`${pad(r.id, 16)} ${pad(r.workspace_id, 20)} ${pad(r.revoked_at ? `revoked ${r.revoked_at.slice(0, 10)}` : 'live', 20)} ${r.created_at.slice(0, 10)}  ${r.label}`);
        return;
      }
      if (sub === 'revoke') {
        if (!rest[0]) throw new UsageError('Which token?  pivot token revoke <token-id>   (see: pivot token list)');
        if (!(await revokeToken(rest[0]))) throw new UsageError(`No live token ${rest[0]}  (see: pivot token list)`);
        out(`Revoked ${rest[0]}. Requests using it are refused from now on.`);
        return;
      }
      throw new UsageError('Usage:  pivot token create <label> [--workspace ws_id] | list | revoke <token-id>');
    }

    case 'stop': {
      const reason = args.join(' ').trim() || flags.reason?.trim();
      if (!reason) throw new UsageError('Say why, so everyone who sees it knows:  pivot stop "<reason>"');
      const done = await stopEverything(reason);
      out(`ALL SENDING IS STOPPED: ${done.reason}`);
      out('No send stage runs on any worker. A test that reaches its send stage is paused with this reason. Nothing is lost.');
      out(`Campaigns already running at the sending provider: ${plural(done.campaigns.paused, 'campaign')} paused.`);
      if (done.campaigns.failed.length) {
        out(`${plural(done.campaigns.failed.length, 'campaign')} could NOT be paused. Pause ${done.campaigns.failed.length === 1 ? 'it' : 'them'} at the provider by hand, now:`);
        for (const f of done.campaigns.failed) out(`  - ${f}`);
      }
      out('Allow sending again with:  pivot start');
      return;
    }

    case 'playbook': {
      const [sub, name] = args;
      try {
        if (sub === 'list') {
          for (const p of await playbookSummaries()) {
            out(`${pad(p.name, 14)} ${p.changes === 0 ? 'as shipped' : `${plural(p.changes, 'change')}, in force: ${p.current.id}${p.current.createdAt ? ` since ${when(p.current.createdAt)}` : ''}${p.asShipped ? ' (same text as shipped)' : ''}`}`);
          }
          return;
        }
        if (sub === 'history') {
          if (!name) throw new UsageError('Which playbook?  pivot playbook history <name>   (see: pivot playbook list)');
          const d = await playbookDetail(name);
          out(`${name}: ${plural(d.versions.length, 'version')}, newest first`);
          for (const v of d.versions) {
            out(`  ${pad(v.id, 16)} ${pad(v.createdAt ? when(v.createdAt) : 'the shipped file', 22)} ${v.inForce ? 'IN FORCE  ' : '          '}${v.content.split('\n').length} lines  ${clip(flat(v.note ?? ''), 70)}`);
          }
          if (d.versions.length > 1) out(`Go back one version:  pivot playbook rollback ${name}     To a named one:  pivot playbook rollback ${name} --to <version-id>`);
          return;
        }
        if (sub === 'rollback') {
          if (!name) throw new UsageError('Which playbook?  pivot playbook rollback <name> [--to <version-id>]');
          const made = await rollBack(name, flags.to || undefined);
          out(`${name} ${made.note ?? 'rolled back'}. That text is in force now for every test, as version ${made.id}.`);
          out('The history only grows: the version you left is still there.  pivot playbook history ' + name);
          return;
        }
      } catch (e) {
        if (e instanceof ApiError) throw new UsageError(e.message);
        throw e;
      }
      throw new UsageError('Usage:  pivot playbook list | history <name> | rollback <name> [--to <version-id>]');
    }

    case 'suppress': {
      if (!args[0] || args.length > 1) throw new UsageError('Usage:  pivot suppress <email> [--reason manual|unsubscribe|bounce|replied]');
      try {
        const r = await suppressAddress(workspaceId, args[0], flags.reason || 'manual');
        out(r.added ? 'Added to the never-contact list. Pivot will not write to that address from this workspace again.' : 'That address was already on the never-contact list.');
      } catch (e) {
        if (e instanceof ApiError) throw new UsageError(e.message);
        throw e;
      }
      return;
    }

    case 'forget': {
      if (!args[0] || args.length > 1) throw new UsageError('Usage:  pivot forget <email>');
      try {
        const r = await forgetPerson(workspaceId, args[0]);
        out('Forgotten. In this workspace:');
        out(`  ${plural(r.prospects, 'contact record')} emptied (name, title, address and profile removed; the row is kept so counts stay true)`);
        out(`  ${plural(r.repliesRemoved, 'message')} from them: text removed`);
        out(`  ${plural(r.sentRemoved, 'message')} to them: text removed`);
        out(`  ${plural(r.signupsRemoved, 'sign-up')} deleted`);
        out(r.suppressed ? 'The address was added to the never-contact list.' : 'The address was already on the never-contact list.');
        out('The address itself stays on that list: that is how "never again" is kept. Folders already graduated to companies/ are not touched.');
      } catch (e) {
        if (e instanceof ApiError) throw new UsageError(e.message);
        throw e;
      }
      return;
    }

    case 'start': {
      const was = await sendingStopped();
      await allowSending();
      out(was === null ? 'Sending was not stopped.' : 'Sending is allowed again.');
      if (was !== null) out('Tests paused by the stop stay paused. Resume each one you want to continue:  pivot list --needs');
      return;
    }

    case 'system': {
      const s = await systemReport(who);
      out(s.stop.stopped ? `ALL SENDING IS STOPPED: ${s.stop.reason}` : modeLine());
      out(`Sent today ${s.sends.today} of ${s.sends.cap}.  Spend today ${money(s.spend.todayUsd)}, in total ${money(s.spend.totalUsd)}.  Model calls ${s.llm.calls} (${money(s.llm.costUsd)}).`);
      if (s.queue) out(`Queue: ${s.queue.queued} waiting (${s.queue.due} due), ${s.queue.running} running, ${s.queue.dead} dead.`);
      out(`Outside actions with an unknown outcome: ${s.uncertain.length}.  Open circuit breakers: ${s.breakers?.filter((b) => b.open).length ?? 0}.`);
      return;
    }

    default:
      throw new UsageError(`Unknown command "${command}".\n\n${HELP}`);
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
 * Start one of the long-running processes. The database comes first so a bad
 * one fails fast, then configuration, then servers, then the worker (so a
 * port that is taken stops the process before it claims any job).
 */
export async function startProcess(role: Role, opts: { apiPort?: number; publicPort?: number; host?: string } = {}): Promise<Running> {
  await initDb();
  await preflight(role);
  const withWorker = role === 'worker' || role === 'serve';
  if (withWorker) installNotifications();

  const servers: Listening[] = [];
  if (role === 'api' || role === 'serve') servers.push(await startServer({ app: createApp({ mode: role }), port: opts.apiPort ?? config.port, host: opts.host }));
  if (role === 'public') servers.push(await startServer({ app: createPublicEdgeApp(), port: opts.publicPort ?? publicPort(), host: opts.host ?? process.env.PUBLIC_HOST?.trim() ?? undefined }));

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
  const on = (signal: string) => {
    if (stopping) {
      log.warn('second signal: exiting now', { signal });
      release();
      process.exit(1);
    }
    stopping = true;
    log.info('stopping', { signal, role: running.role });
    running.shutdown().then(
      () => {
        log.info('stopped', { role: running.role });
        release();
        process.exit(0);
      },
      (e) => {
        log.error('shutdown failed', { error: e instanceof Error ? e.message : String(e) });
        release();
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => on('SIGTERM'));
  process.on('SIGINT', () => on('SIGINT'));
}

// The embedded database can be opened by one process only. A long-running
// process leaves a note saying it holds it, so a second command says so
// plainly instead of damaging the files.
const lockFile = () => join(config.dataDir, 'pivot.pid');

function embeddedHolder(): number | null {
  if (config.databaseUrl || config.isTest || !existsSync(lockFile())) return null;
  const pid = Number(readFileSync(lockFile(), 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? pid : null;
  }
}

function refuseIfEmbeddedHeld(): void {
  const pid = embeddedHolder();
  if (pid === null) return;
  throw new UsageError(
    `Pivot is already running (process ${pid}) on the embedded database, which only one process can open.\n` +
      'Use the dashboard while it runs, or stop it first. To run commands and several processes side by side, set DATABASE_URL to a Postgres server.',
  );
}

function holdEmbedded(): () => void {
  if (config.databaseUrl || config.isTest) return () => {};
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
    io.out(`Pivot dashboard: ${running.servers[0].url}`);
    io.out(s.sendingStopped !== null ? `ALL SENDING IS STOPPED: ${s.sendingStopped}  (pivot start allows it again)` : modeLine());
    io.out(`Daily send cap ${s.limits.dailySendCap}, sent today ${s.sentToday}. Up to ${s.limits.maxInMarket} tests in the market at once.`);
    const missingKeys = Object.entries(s.keys).filter(([, set]) => !set).map(([k]) => k);
    if (missingKeys.length) io.out(`Keys not set: ${missingKeys.join(', ')}. Run: npm run keys`);
    if (s.live && s.sending.missing.length) io.out(`Live sending is on but these are not set: ${s.sending.missing.join(', ')}`);
    io.out(process.env.PIVOT_DASHBOARD_TOKEN?.trim() ? 'The dashboard API requires PIVOT_DASHBOARD_TOKEN.' : 'The dashboard API only answers this machine. Set PIVOT_DASHBOARD_TOKEN to use it from elsewhere.');
    io.out('Database: ' + (config.databaseUrl ? 'Postgres (DATABASE_URL)' : `embedded, under ${config.dataDir}`) + '. Stop with Ctrl-C.');
  }
  // Stays up until a signal arrives.
  await new Promise<never>(() => {});
}

// ---------- entry ----------

/**
 * Run one command. Returns the process exit code. One-shot commands leave the
 * database open; main() closes it.
 */
export async function cli(argv: string[], io: Io = { out: (l) => console.log(l) }): Promise<number> {
  const [name, ...rest] = argv;
  const { args, flags } = parseArgs(rest);
  if (name === undefined || name === 'help' || name === '--help' || name === '-h' || flags.help) {
    io.out(HELP);
    return 0;
  }
  if (name in PROCESS_ROLES) {
    await runProcess(PROCESS_ROLES[name], io);
    return 0;
  }
  refuseIfEmbeddedHeld();
  if (name === 'migrate') {
    await initDb();
    await preflight('migrate');
    const applied = await all<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
    io.out(`The database is up to date: ${plural(applied.length, 'migration')} applied (${applied.map((m) => m.name).join(', ')}).`);
    return 0;
  }
  await initDb();
  await command(name, args, flags, io, rest);
  return 0;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let code = 0;
  try {
    code = await cli(argv);
  } catch (err) {
    if (err instanceof UsageError) console.error(err.message);
    else console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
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
