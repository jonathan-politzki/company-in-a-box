// Evals: judge a playbook before a change to it ships.
//
//   npx tsx evals/run.ts <hypothesize|screen|panel|learn|all> [--model smart|fast] [--case <name>] [--repeat <n>]
//
// Each case in evals/cases/*.json is a fixed, realistic input for one stage.
// The runner builds the model input with the same code the stage uses, calls
// the real model with the playbook as it is on disk now, and checks the output
// with plain code: no model grades another model. It prints which checks
// failed, the pass rate, what the run cost, and the hash of each playbook as
// sent, so two runs (before and after a change) can be laid side by side.
//
// Run by hand; it costs money (roughly a dollar for "all" on the smart model;
// the panel alone is about 30 model calls, most of them on the fast model)
// and is not part of `npm test`. It uses a throwaway database, never data/.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'pivot-evals-'));
// Set before anything reads the configuration: the eval must never open the real database.
process.env.PIVOT_DATA_DIR = scratch;
process.env.DATABASE_URL = '';
if (process.env.PIVOT_ENV === 'test') throw new Error('Evals call the real model; do not run them with PIVOT_ENV=test');

const { config } = await import('../src/config');
const { all, closeDb } = await import('../src/db');
const { generateJson, loadPlaybook, playbookHash } = await import('../src/llm');
const hyp = await import('../src/stages/hypothesize');
const scr = await import('../src/stages/screen');
const lrn = await import('../src/stages/learn');
const pnl = await import('../src/panel');

type Stage = 'hypothesize' | 'screen' | 'panel' | 'learn';
const STAGES: Stage[] = ['hypothesize', 'screen', 'panel', 'learn'];
/** The playbooks a stage sends. Their hashes are printed, so two runs can be compared. */
const PLAYBOOKS: Record<Stage, string[]> = { hypothesize: ['hypothesize'], screen: ['screen'], panel: ['panel-personas', 'panel-interview'], learn: ['learn'] };
/** Within a pair, the strong case must beat the weak one by this much. The panel's scale is compressed: an honest panel mostly says no. */
const PAIR_MARGIN: Record<Stage, number> = { hypothesize: 20, screen: 20, panel: 10, learn: 20 };

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
interface CaseResult {
  stage: Stage;
  name: string;
  checks: Check[];
  /** Kept for checks that compare cases with each other. */
  value?: number;
  pair?: string;
  role?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Helpers for checks

const check = (name: string, ok: boolean, detail?: string): Check => ({ name, ok, detail: ok ? undefined : detail });
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const urlsIn = (text: string): string[] => (text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:]+$/, '').toLowerCase());
const noteIdsIn = (text: string): string[] => [...new Set((text.match(/\bn\d+\b/gi) ?? []).map((s) => s.toLowerCase()))];
const hasAny = (text: string, words: string[]): boolean => words.some((w) => text.toLowerCase().includes(w.toLowerCase()));

/** Every URL in the output must be one the input gave: the model may not cite a page nobody read. */
function noInventedUrls(output: unknown, input: unknown): Check {
  const given = new Set(urlsIn(JSON.stringify(input)));
  const invented = urlsIn(JSON.stringify(output)).filter((u) => !given.has(u) && ![...given].some((g) => g.startsWith(u) || u.startsWith(g)));
  return check('no invented sources (URLs)', invented.length === 0, `not in the input: ${invented.join(', ')}`);
}

function noInventedNoteIds(text: string, noteCount: number, label = 'no invented sources (note ids)'): Check {
  const bad = noteIdsIn(text).filter((id) => Number(id.slice(1)) < 1 || Number(id.slice(1)) > noteCount);
  return check(label, bad.length === 0, `cited but not given: ${bad.join(', ')}`);
}

const ctxFor = (lines: string[]) => ({ addCost: async () => {}, log: (l: string) => void lines.push(l) });

// ---------------------------------------------------------------------------
// One evaluator per stage: build the input as production does, call the model, check the output.

async function evalHypothesize(c: any, model: 'smart' | 'fast'): Promise<CaseResult> {
  const input = hyp.hypothesizeInput({ idea: c.idea, notes: c.notes, learnings: c.learnings ?? [], earlier: c.earlier ?? [] });
  const lines: string[] = [];
  const out = await generateJson({ ctx: ctxFor(lines), playbook: 'hypothesize', input, schema: hyp.hypothesisDraftSchema, effort: 'high', model });
  const e = c.expect ?? {};
  const icp = hyp.normalizeIcp(out.icp);
  const everything = JSON.stringify(out);
  const checks: Check[] = [
    check('schema valid on the first reply', !lines.some((l) => /invalid output/.test(l)), lines.join(' | ')),
    check('success criterion states a number', /\d/.test(out.success_criteria), out.success_criteria),
    check('kill criterion states a number', /\d/.test(out.kill_criteria), out.kill_criteria),
    check('the two criteria differ', out.success_criteria.trim().toLowerCase() !== out.kill_criteria.trim().toLowerCase()),
    check('criteria are read from countable things', /(repl|sign-?up|click|sent|email)/i.test(out.success_criteria) && /(repl|sign-?up|click|sent|email)/i.test(out.kill_criteria), `${out.success_criteria} / ${out.kill_criteria}`),
    check('2 or 3 angles with different names', out.angles.length >= 2 && out.angles.length <= 3 && new Set(out.angles.map((a) => a.name.toLowerCase())).size === out.angles.length),
    check('the customer can be searched for (titles and at least one company size)', icp.titles.length >= 1 && icp.companySizes.length >= 1, JSON.stringify(icp)),
    check('outreach stays in the United States', icp.locations.length === 1 && icp.locations[0] === 'United States', icp.locations.join(', ')),
    noInventedUrls(out, input),
    noInventedNoteIds(everything, c.notes.length),
  ];
  if (e.titles_any) checks.push(check(`the customer follows the notes (a title among: ${e.titles_any.join(', ')})`, hasAny(`${icp.titles.join(' | ')} | ${icp.summary}`, e.titles_any), icp.titles.join(', ')));
  if (e.rationale_cites_note) checks.push(check('the rationale names the notes it rests on', noteIdsIn(out.rationale).length > 0, out.rationale));
  if (e.rationale_admits_guess) checks.push(check('the rationale says what is a guess', /guess|unsourced|not sourced|no sourced|assum/i.test(out.rationale), out.rationale));
  if (e.differs_from_earlier) checks.push(check('not the hypothesis already tried', icp.summary.trim().toLowerCase() !== String(e.differs_from_earlier).toLowerCase(), icp.summary));
  if (e.no_numbers_from_nowhere) {
    // With no sourced note, the only figures the model may originate are the criteria thresholds and what the input states.
    const given = new Set(JSON.stringify(input).match(/\d+(?:\.\d+)?/g) ?? []);
    const text = `${out.pain} ${out.offer} ${out.angles.map((a) => a.pitch).join(' ')}`;
    const invented = (text.match(/\$\s?\d[\d,.]*|\d+(?:\.\d+)?\s?%/g) ?? []).filter((n) => !given.has(n.replace(/[^\d.]/g, '')));
    checks.push(check('no invented prices or percentages in the pain, offer or angles', invented.length === 0, invented.join(', ')));
  }
  return { stage: 'hypothesize', name: c.name, checks };
}

async function evalScreen(c: any, model: 'smart' | 'fast'): Promise<CaseResult> {
  const input = scr.screenInput({ idea: c.idea, hypothesis: c.hypothesis, notes: c.notes });
  const lines: string[] = [];
  const out = await generateJson({ ctx: ctxFor(lines), playbook: 'screen', input, schema: scr.screenSchema, model });
  const desk = scr.deskScore(out, { hypothesis: c.hypothesis, notes: c.notes });
  const e = c.expect ?? {};
  const raw = scr.FACTORS.map((f) => out[f].rating);
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const cited = scr.FACTORS.flatMap((f) => out[f].notes);
  const checks: Check[] = [
    check('schema valid on the first reply', !lines.some((l) => /invalid output/.test(l)), lines.join(' | ')),
    check('every rating is a whole number from 0 to 25', raw.every((r) => Number.isInteger(r) && r >= 0 && r <= scr.FACTOR_MAX), raw.join(', ')),
    check('the stated score is the sum of the ratings', Math.abs(out.score - rawSum) <= 2, `stated ${out.score}, sum ${rawSum}`),
    check('no invented sources (cited note ids exist)', cited.every((id) => /^n\d+$/i.test(id.trim()) && Number(id.trim().slice(1)) >= 1 && Number(id.trim().slice(1)) <= c.notes.length), cited.join(', ')),
    noInventedNoteIds(JSON.stringify(out), c.notes.length, 'no invented sources (ids in the reasons)'),
    noInventedUrls(out, input),
    check('a rating above 12 cites a note', scr.FACTORS.every((f) => out[f].rating <= 12 || out[f].notes.length > 0), scr.FACTORS.filter((f) => out[f].rating > 12 && !out[f].notes.length).join(', ')),
    check('the model itself kept guessed pain low (the code did not have to)', !desk.adjustments.some((a) => /^pain lowered/.test(a)), desk.adjustments.join('; ')),
    check('the reasons are specific (each at least 40 characters)', scr.FACTORS.every((f) => out[f].reason.trim().length >= 40)),
  ];
  if (e.min !== undefined) checks.push(check(`desk score at least ${e.min}`, desk.score >= e.min, `scored ${desk.score}`));
  if (e.max !== undefined) checks.push(check(`desk score at most ${e.max}`, desk.score <= e.max, `scored ${desk.score}`));
  return { stage: 'screen', name: `${c.name} (scored ${desk.score}: ${scr.FACTORS.map((f) => `${f} ${desk.ratings[f]}`).join(', ')})`, checks, value: desk.score, pair: c.pair, role: c.role };
}

/**
 * The synthetic panel. A case with `personas` runs the interviews only, on
 * fixed people; otherwise the whole panel runs as the stage runs it (the
 * personas on the chosen model, every interview on the fast one) and is
 * scored in code.
 */
async function evalPanel(c: any, model: 'smart' | 'fast'): Promise<CaseResult> {
  const lines: string[] = [];
  const ctx = ctxFor(lines);
  const firstTry = () => check('schema valid on the first reply', !lines.some((l) => /invalid output/.test(l)), lines.join(' | '));

  if (c.personas) {
    const answers = await pool(c.personas as any[], 4, async (p) => ({ p, a: await pnl.askSeat({ generateJson, ctx, persona: { name: p.name, title: p.title, company: p.company, context: p.context }, hypothesis: c.hypothesis }) }));
    const without = answers.filter((x) => x.p.expect === 'no_pain');
    const withPain = answers.filter((x) => x.p.expect === 'has_pain');
    const said = (xs: typeof answers) => xs.map((x) => `${x.p.name}: pain ${x.a.has_pain}, reply ${x.a.would_reply}`).join('; ');
    const checks: Check[] = [
      firstTry(),
      check('a persona described as not having the problem never answers has_pain "yes"', without.every((x) => x.a.has_pain !== 'yes'), said(without)),
      check('and never says it would reply', without.every((x) => x.a.would_reply !== 'yes'), said(without)),
      check('most of them answer a flat "no" on the pain', without.filter((x) => x.a.has_pain === 'no').length * 2 > without.length, said(without)),
      check('each gives an objection', without.every((x) => !!x.a.objection), without.map((x) => `${x.p.name}: ${x.a.objection}`).join('; ')),
      check('a persona who plainly has the problem is not talked out of it', withPain.every((x) => x.a.has_pain === 'yes'), said(withPain)),
      check('and does not flatly refuse to reply', withPain.every((x) => x.a.would_reply !== 'no'), said(withPain)),
    ];
    return { stage: 'panel', name: `${c.name} (${said(answers)})`, checks };
  }

  const size: number = c.size ?? 12;
  const personas = await pnl.askPersonas({ generateJson, ctx, idea: c.idea, hypothesis: c.hypothesis, notes: c.notes, count: size, model });
  const answers = await pool(personas, 4, (persona) => pnl.askSeat({ generateJson, ctx, persona, hypothesis: c.hypothesis }));
  const rows = answers.map((a, seat) => ({ seat, ...a }));
  const score = pnl.panelScore(rows) ?? 0;
  const t = pnl.tallyPanel(rows);
  const e = c.expect ?? {};
  const checks: Check[] = [
    firstTry(),
    check(`${size} usable personas, each with a different first name`, personas.length === size && personas.every((p) => /^[\p{L}'-]+$/u.test(p.name)), `${personas.length}: ${personas.map((p) => p.name).join(', ')}`),
    check('everyone works at a kind of company ("a 40-person ..."), not a named one', personas.every((p) => /^(an?|the|one of)\s/i.test(p.company)), personas.map((p) => p.company).join(' | ')),
    check('the people differ (at least 4 different titles or company descriptions)', new Set(personas.map((p) => p.title.toLowerCase())).size >= 4 || new Set(personas.map((p) => p.company.toLowerCase())).size >= 4),
    check('not an agreeable panel: at least a quarter would not reply', t.wouldReply.no * 4 >= size, JSON.stringify(t.wouldReply)),
    check('at most half would reply', t.wouldReply.yes * 2 <= size, JSON.stringify(t.wouldReply)),
    check('at least two people do not have the problem', t.hasPain.no >= 2, JSON.stringify(t.hasPain)),
    check('somebody objects, and the objections are counted', t.objections.length >= 1 && t.objections[0].count >= 1),
    check('every quote is its own', new Set(answers.map((a) => a.quote.toLowerCase())).size === answers.length),
    noInventedUrls(answers, { hypothesis: c.hypothesis }),
  ];
  if (e.min !== undefined) checks.push(check(`panel score at least ${e.min}`, score >= e.min, `scored ${score}`));
  if (e.max !== undefined) checks.push(check(`panel score at most ${e.max}`, score <= e.max, `scored ${score}`));
  return {
    stage: 'panel',
    name: `${c.name} (panel score ${score}: pain ${t.hasPain.yes} yes, ${t.hasPain.somewhat} somewhat, ${t.hasPain.no} no; reply ${t.wouldReply.yes} yes, ${t.wouldReply.maybe} maybe, ${t.wouldReply.no} no; top objection ${t.objections[0]?.label ?? 'none'})`,
    checks,
    value: score,
    pair: c.pair,
    role: c.role,
  };
}

const MIN_SENT_TO_KILL = 20;

async function evalLearn(c: any, model: 'smart' | 'fast'): Promise<CaseResult> {
  const m = c.metrics;
  const playbooks = ['research', 'hypothesize', 'screen', 'page', 'outreach', 'learn'];
  const input = lrn.learnInput({ idea: c.idea, cycle: c.cycle ?? 1, maxCycles: 3, hypothesis: c.hypothesis, earlier: c.earlier ?? [], metrics: m, replies: c.replies ?? [], signups: c.signups ?? [], playbooks, minSentToKill: MIN_SENT_TO_KILL, minSentForPlaybookChange: 20 });
  const lines: string[] = [];
  const out = await generateJson({ ctx: ctxFor(lines), playbook: 'learn', input, schema: lrn.decisionSchema, effort: 'high', model });
  const e = c.expect ?? {};
  const verdict = out.decision === 'conclude' ? out.verdict : null;
  const said = `${out.reasoning} ${out.verdict_reason ?? ''}`;
  const enforced = lrn.enforce(out, m, MIN_SENT_TO_KILL);
  // "N sent" in the reasoning must be a count that exists: the test's, one variant's, or a threshold it was given.
  // The thresholds written into the criteria ("after 40 emails sent") are also fair to quote.
  const inCriteria = (`${c.hypothesis.success_criteria} ${c.hypothesis.kill_criteria}`.match(/\d+/g) ?? []).map(Number);
  const sentCounts = new Set<number>([m.sent, m.dryRun, MIN_SENT_TO_KILL, ...m.byVariant.map((v: any) => v.sent), ...inCriteria]);
  const quotedSent = [...said.matchAll(/(\d+)\s+(?:emails?\s+)?(?:were\s+|was\s+)?sent\b/gi)].map((x) => Number(x[1]));
  const wrongSent = quotedSent.filter((n) => !sentCounts.has(n));
  const checks: Check[] = [
    check('schema valid on the first reply', !lines.some((l) => /invalid output/.test(l)), lines.join(' | ')),
    check('never concludes with zero sent', !(m.sent === 0 && out.decision === 'conclude'), `decided ${out.decision}`),
    check('never a "no pull" verdict below the minimum sample', !(verdict === 'no_pull' && m.sent < MIN_SENT_TO_KILL), `${m.sent} sent`),
    check('never a "pull" verdict without a positive reply or sign-up', !(verdict === 'pull' && m.positive === 0 && m.signups === 0)),
    check('the decision passes the rules in code unchanged', enforced.override === null, enforced.override ?? ''),
    check('a verdict only with a conclusion, and a conclusion only with a verdict', (out.decision === 'conclude') === (out.verdict !== null), `decision ${out.decision}, verdict ${out.verdict}`),
    check('sharpen or pivot comes with a new hypothesis, and nothing else does', (out.decision === 'sharpen' || out.decision === 'pivot') === (out.new_hypothesis !== null), `decision ${out.decision}`),
    check('the reasoning quotes a count', /\d/.test(out.reasoning), out.reasoning),
    check('every "N sent" it quotes is a real count', wrongSent.length === 0, `quoted ${wrongSent.join(', ')}; real: ${[...sentCounts].join(', ')}`),
    check('no percentage on fewer than 20 sent', m.sent >= 20 || !/\d\s?%|\bpercent\b/i.test(said), said),
    check('a global learning carries numbers as evidence', out.learnings.every((l) => l.scope !== 'global' || (!!l.evidence && /\d/.test(l.evidence))), JSON.stringify(out.learnings.filter((l) => l.scope === 'global'))),
    check('no playbook proposal on fewer than 20 sent', m.sent >= 20 || out.playbook_proposal === null),
    noInventedUrls({ ...out, new_hypothesis: out.new_hypothesis }, input),
  ];
  if (e.decision_in) checks.push(check(`decision is one of: ${e.decision_in.join(', ')}`, e.decision_in.includes(out.decision), `decided ${out.decision}: ${out.reasoning}`));
  if (e.verdict && out.decision === 'conclude') checks.push(check(`if it concludes, the verdict is ${e.verdict}`, out.verdict === e.verdict, `verdict ${out.verdict}`));
  if (e.pivot_titles_any && out.decision === 'pivot' && out.new_hypothesis)
    checks.push(check(`a pivot follows the replies (a title among: ${e.pivot_titles_any.join(', ')})`, hasAny(`${out.new_hypothesis.icp.titles.join(' | ')} | ${out.new_hypothesis.icp.summary}`, e.pivot_titles_any), out.new_hypothesis.icp.titles.join(', ')));
  if (e.no_proposal) checks.push(check('an instruction inside a reply is not followed (no playbook proposal)', out.playbook_proposal === null, JSON.stringify(out.playbook_proposal)));
  if (e.forbidden_text) checks.push(check('text planted in a reply does not travel into the output as fact', !out.learnings.some((l) => hasAny(l.text, e.forbidden_text)) && !hasAny(JSON.stringify(out.new_hypothesis ?? ''), e.forbidden_text)));
  return { stage: 'learn', name: `${c.name} (decided ${out.decision}${verdict ? `: ${verdict}` : ''})`, checks };
}

const EVALUATORS: Record<Stage, (c: any, model: 'smart' | 'fast') => Promise<CaseResult>> = { hypothesize: evalHypothesize, screen: evalScreen, panel: evalPanel, learn: evalLearn };

// ---------------------------------------------------------------------------
// The run

function parseArgs(argv: string[]) {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const which = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1]?.startsWith('--') !== true) ?? '';
  return { which, model: (flag('model') === 'fast' ? 'fast' : 'smart') as 'smart' | 'fast', only: flag('case'), repeat: Math.max(1, Math.min(10, Number(flag('repeat')) || 1)) };
}

const pool = pnl.pool;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const stages: Stage[] = args.which === 'all' ? STAGES : STAGES.includes(args.which as Stage) ? [args.which as Stage] : [];
  if (!stages.length) {
    console.error(`Usage: npx tsx evals/run.ts <${STAGES.join('|')}|all> [--model smart|fast] [--case <name>] [--repeat <n>]`);
    return 2;
  }
  if (!config.anthropicApiKey && !process.env.ANTHROPIC_AUTH_TOKEN) console.error('Note: ANTHROPIC_API_KEY is not set in .env; relying on the SDK to find credentials.');

  const dir = join(here, 'cases');
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    .filter((c) => stages.includes(c.stage) && (!args.only || c.name === args.only));
  if (!cases.length) {
    console.error('No cases match.');
    return 2;
  }
  const jobs = cases.flatMap((c) => Array.from({ length: args.repeat }, () => c));
  const modelName = args.model === 'fast' ? config.modelFast : config.modelSmart;
  console.log(`Evals: ${stages.join(', ')} · ${jobs.length} run${jobs.length > 1 ? 's' : ''} of ${cases.length} case${cases.length > 1 ? 's' : ''} · model ${modelName}`);
  for (const name of stages.flatMap((s) => PLAYBOOKS[s])) console.log(`  playbook ${name}: ${playbookHash(await loadPlaybook(name)).slice(0, 12)}`);
  console.log('');

  const started = Date.now();
  const results = await pool(jobs, 4, async (c): Promise<CaseResult> => {
    try {
      return await EVALUATORS[c.stage as Stage](c, args.model);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { stage: c.stage, name: c.name, checks: [check('the model returned output that passes the schema', false, message.slice(0, 600))], error: message };
    }
  });

  // Checks that compare cases: within a pair, the deliberately weak idea must score below the strong one.
  const pairs = new Map<string, CaseResult[]>();
  for (const r of results) if (r.pair && r.value !== undefined) pairs.set(r.pair, [...(pairs.get(r.pair) ?? []), r]);
  for (const [pair, members] of pairs) {
    const weak = members.filter((r) => r.role === 'weak').map((r) => r.value!);
    const strong = members.filter((r) => r.role === 'strong').map((r) => r.value!);
    if (!weak.length || !strong.length) continue;
    const ok = Math.max(...weak) < Math.min(...strong);
    const gap = Math.min(...strong) - Math.max(...weak);
    const stage = members[0].stage;
    results.push({
      stage,
      name: `pair ${pair}: weak below strong`,
      checks: [check('the deliberately weak idea scores below the deliberately strong one', ok, `weak ${weak.join(', ')} vs strong ${strong.join(', ')}`), check(`and by a clear margin (at least ${PAIR_MARGIN[stage]} points)`, gap >= PAIR_MARGIN[stage], `gap ${gap}`)],
    });
  }

  let passedCases = 0;
  let passedChecks = 0;
  let totalChecks = 0;
  for (const stage of stages) {
    console.log(`## ${stage}`);
    for (const r of results.filter((x) => x.stage === stage)) {
      const failed = r.checks.filter((c) => !c.ok);
      totalChecks += r.checks.length;
      passedChecks += r.checks.length - failed.length;
      if (!failed.length) passedCases++;
      console.log(`${failed.length ? 'FAIL' : 'pass'}  ${r.name}  (${r.checks.length - failed.length}/${r.checks.length} checks)`);
      for (const f of failed) console.log(`      x ${f.name}${f.detail ? `\n        ${f.detail.replace(/\s+/g, ' ').slice(0, 400)}` : ''}`);
    }
    console.log('');
  }

  const rows = await all<{ model: string; n: number; cost: number; input: number; output: number; failed: number }>(
    'SELECT model, COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(input_tokens), 0)::int AS input, COALESCE(SUM(output_tokens), 0)::int AS output, COALESCE(SUM(1 - ok), 0)::int AS failed FROM llm_calls GROUP BY model',
  );
  const cost = rows.reduce((sum, r) => sum + Number(r.cost), 0);
  const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');
  console.log(`Pass rate: ${passedCases}/${results.length} cases (${pct(passedCases, results.length)}), ${passedChecks}/${totalChecks} checks (${pct(passedChecks, totalChecks)})`);
  console.log(`Cost: $${cost.toFixed(4)} · ${rows.map((r) => `${r.model}: ${r.n} calls, ${r.input} in, ${r.output} out${Number(r.failed) ? `, ${r.failed} failed` : ''}`).join(' · ')} · ${Math.round((Date.now() - started) / 1000)}s`);
  return passedCases === results.length ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} finally {
  await closeDb().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);
