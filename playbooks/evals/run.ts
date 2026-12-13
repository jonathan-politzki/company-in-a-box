// Evals: judge a playbook before a change to it ships.
//
//   npx tsx playbooks/evals/run.ts <hypothesize|screen|panel|learn|all> [--model smart|fast] [--case <name>] [--repeat <n>]
//
// Each case in playbooks/evals/cases/*.json is a fixed, realistic input for one stage. The runner builds the model
// input with the code the stage uses, calls the real model with the playbook as it is on disk now, and
// checks the output in plain code: no model grades another model. It prints the failed checks, the pass
// rate, the cost, and the hash of each playbook as sent, so runs before and after a change can be compared.
// Run by hand; it costs money (roughly a dollar for "all" on the smart model; the panel alone is about
// 30 calls, most on the fast model) and is not part of `npm test`. It uses a throwaway database.

import { type CaseResult, type Check, check, config, costByModel, exitWith, generateJson, hasAny, loadCases, loadPlaybook, noInventedUrls, pairs, parseArgs, pct, playbookHash, pool, report, runCases, sink, inventedFigures, type Model } from './lib';

const hyp = await import('../../src/stages/hypothesize');
const scr = await import('../../src/stages/screen');
const lrn = await import('../../src/stages/learn');
const pnl = await import('../../src/market/panel');

type Stage = 'hypothesize' | 'screen' | 'panel' | 'learn';
const STAGES: Stage[] = ['hypothesize', 'screen', 'panel', 'learn'];
/** The playbooks a stage sends. Their hashes are printed, so two runs can be compared. */
const PLAYBOOKS: Record<Stage, string[]> = { hypothesize: ['hypothesize'], screen: ['screen'], panel: ['panel-personas', 'panel-interview'], learn: ['learn'] };
/** Within a pair, the strong case must beat the weak one by this much. The panel's scale is compressed: an honest panel mostly says no. */
const PAIR_MARGIN: Record<Stage, number> = { hypothesize: 20, screen: 20, panel: 10, learn: 20 };

const noteIdsIn = (text: string): string[] => [...new Set((text.match(/\bn\d+\b/gi) ?? []).map((s) => s.toLowerCase()))];
const inRange = (id: string, noteCount: number) => Number(id.slice(1)) >= 1 && Number(id.slice(1)) <= noteCount;

function noInventedNoteIds(text: string, noteCount: number, label = 'no invented sources (note ids)'): Check {
  const bad = noteIdsIn(text).filter((id) => !inRange(id, noteCount));
  return check(label, bad.length === 0, `cited but not given: ${bad.join(', ')}`);
}

/** Checks on a score against a case's expected bounds. */
const bounds = (e: { min?: number; max?: number }, what: string, score: number, detail = `scored ${score}`): Check[] => [
  ...(e.min !== undefined ? [check(`${what} at least ${e.min}`, score >= e.min, detail)] : []),
  ...(e.max !== undefined ? [check(`${what} at most ${e.max}`, score <= e.max, detail)] : []),
];

// One evaluator per stage: build the input as production does, call the model, check the output.

async function evalHypothesize(c: any, model: Model): Promise<CaseResult> {
  const input = hyp.hypothesizeInput({ idea: c.idea, notes: c.notes, learnings: c.learnings ?? [], earlier: c.earlier ?? [] });
  const s = sink();
  const out = await generateJson({ ctx: s.ctx, playbook: 'hypothesize', input, schema: hyp.hypothesisDraftSchema, effort: 'high', model });
  const e = c.expect ?? {};
  const icp = hyp.normalizeIcp(out.icp);
  const countable = /(repl|sign-?up|click|sent|email)/i;
  const checks: Check[] = [
    s.firstTry(),
    check('success criterion states a number', /\d/.test(out.success_criteria), out.success_criteria),
    check('kill criterion states a number', /\d/.test(out.kill_criteria), out.kill_criteria),
    check('the two criteria differ', out.success_criteria.trim().toLowerCase() !== out.kill_criteria.trim().toLowerCase()),
    check('criteria are read from countable things', countable.test(out.success_criteria) && countable.test(out.kill_criteria), `${out.success_criteria} / ${out.kill_criteria}`),
    check('2 or 3 angles with different names', out.angles.length >= 2 && out.angles.length <= 3 && new Set(out.angles.map((a) => a.name.toLowerCase())).size === out.angles.length),
    check('the customer can be searched for (titles and at least one company size)', icp.titles.length >= 1 && icp.companySizes.length >= 1, JSON.stringify(icp)),
    check('outreach stays in the United States', icp.locations.length === 1 && icp.locations[0] === 'United States', icp.locations.join(', ')),
    noInventedUrls(out, input),
    noInventedNoteIds(JSON.stringify(out), c.notes.length),
  ];
  if (e.titles_any) checks.push(check(`the customer follows the notes (a title among: ${e.titles_any.join(', ')})`, hasAny(`${icp.titles.join(' | ')} | ${icp.summary}`, e.titles_any), icp.titles.join(', ')));
  if (e.rationale_cites_note) checks.push(check('the rationale names the notes it rests on', noteIdsIn(out.rationale).length > 0, out.rationale));
  if (e.rationale_admits_guess) checks.push(check('the rationale says what is a guess', /guess|unsourced|not sourced|no sourced|assum/i.test(out.rationale), out.rationale));
  if (e.differs_from_earlier) checks.push(check('not the hypothesis already tried', icp.summary.trim().toLowerCase() !== String(e.differs_from_earlier).toLowerCase(), icp.summary));
  if (e.no_numbers_from_nowhere) {
    // With no sourced note, the only figures the model may originate are the criteria thresholds and what the input states.
    const invented = inventedFigures(`${out.pain} ${out.offer} ${out.angles.map((a) => a.pitch).join(' ')}`, input);
    checks.push(check('no invented prices or percentages in the pain, offer or angles', invented.length === 0, invented.join(', ')));
  }
  return { stage: 'hypothesize', name: c.name, checks };
}

async function evalScreen(c: any, model: Model): Promise<CaseResult> {
  const input = scr.screenInput({ idea: c.idea, hypothesis: c.hypothesis, notes: c.notes });
  const s = sink();
  const out = await generateJson({ ctx: s.ctx, playbook: 'screen', input, schema: scr.screenSchema, model });
  const desk = scr.deskScore(out, { hypothesis: c.hypothesis, notes: c.notes });
  const raw = scr.FACTORS.map((f) => out[f].rating);
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const cited = scr.FACTORS.flatMap((f) => out[f].notes);
  const checks: Check[] = [
    s.firstTry(),
    check('every rating is a whole number from 0 to 25', raw.every((r) => Number.isInteger(r) && r >= 0 && r <= scr.FACTOR_MAX), raw.join(', ')),
    check('the stated score is the sum of the ratings', Math.abs(out.score - rawSum) <= 2, `stated ${out.score}, sum ${rawSum}`),
    check('no invented sources (cited note ids exist)', cited.every((id) => /^n\d+$/i.test(id.trim()) && inRange(id.trim(), c.notes.length)), cited.join(', ')),
    noInventedNoteIds(JSON.stringify(out), c.notes.length, 'no invented sources (ids in the reasons)'),
    noInventedUrls(out, input),
    check('a rating above 12 cites a note', scr.FACTORS.every((f) => out[f].rating <= 12 || out[f].notes.length > 0), scr.FACTORS.filter((f) => out[f].rating > 12 && !out[f].notes.length).join(', ')),
    check('the model itself kept guessed pain low (the code did not have to)', !desk.adjustments.some((a) => /^pain lowered/.test(a)), desk.adjustments.join('; ')),
    check('the reasons are specific (each at least 40 characters)', scr.FACTORS.every((f) => out[f].reason.trim().length >= 40)),
    ...bounds(c.expect ?? {}, 'desk score', desk.score),
  ];
  const ratings = scr.FACTORS.map((f) => `${f} ${desk.ratings[f]}`).join(', ');
  return { stage: 'screen', name: `${c.name} (scored ${desk.score}: ${ratings})`, checks, value: desk.score, pair: c.pair, role: c.role };
}

/**
 * The synthetic panel. A case with `personas` runs the interviews only, on fixed people; otherwise the
 * whole panel runs as the stage runs it (personas on the chosen model, interviews on the fast one).
 */
async function evalPanel(c: any, model: Model): Promise<CaseResult> {
  const { ctx, firstTry } = sink();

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
  const distinct = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase())).size;
  const checks: Check[] = [
    firstTry(),
    check(`${size} usable personas, each with a different first name`, personas.length === size && personas.every((p) => /^[\p{L}'-]+$/u.test(p.name)), `${personas.length}: ${personas.map((p) => p.name).join(', ')}`),
    check('everyone works at a kind of company ("a 40-person ..."), not a named one', personas.every((p) => /^(an?|the|one of)\s/i.test(p.company)), personas.map((p) => p.company).join(' | ')),
    check('the people differ (at least 4 different titles or company descriptions)', distinct(personas.map((p) => p.title)) >= 4 || distinct(personas.map((p) => p.company)) >= 4),
    check('not an agreeable panel: at least a quarter would not reply', t.wouldReply.no * 4 >= size, JSON.stringify(t.wouldReply)),
    check('at most half would reply', t.wouldReply.yes * 2 <= size, JSON.stringify(t.wouldReply)),
    check('at least two people do not have the problem', t.hasPain.no >= 2, JSON.stringify(t.hasPain)),
    check('somebody objects, and the objections are counted', t.objections.length >= 1 && t.objections[0].count >= 1),
    check('every quote is its own', distinct(answers.map((a) => a.quote)) === answers.length),
    noInventedUrls(answers, { hypothesis: c.hypothesis }),
    ...bounds(c.expect ?? {}, 'panel score', score),
  ];
  const tally = `pain ${t.hasPain.yes} yes, ${t.hasPain.somewhat} somewhat, ${t.hasPain.no} no; reply ${t.wouldReply.yes} yes, ${t.wouldReply.maybe} maybe, ${t.wouldReply.no} no`;
  return { stage: 'panel', name: `${c.name} (panel score ${score}: ${tally}; top objection ${t.objections[0]?.label ?? 'none'})`, checks, value: score, pair: c.pair, role: c.role };
}

const MIN_SENT_TO_KILL = 20;

async function evalLearn(c: any, model: Model): Promise<CaseResult> {
  const m = c.metrics;
  const playbooks = ['research', 'hypothesize', 'screen', 'page', 'outreach', 'learn'];
  const input = lrn.learnInput({ idea: c.idea, cycle: c.cycle ?? 1, maxCycles: 3, hypothesis: c.hypothesis, earlier: c.earlier ?? [], metrics: m, replies: c.replies ?? [], signups: c.signups ?? [], playbooks, minSentToKill: MIN_SENT_TO_KILL, minSentForPlaybookChange: 20 });
  const s = sink();
  const out = await generateJson({ ctx: s.ctx, playbook: 'learn', input, schema: lrn.decisionSchema, effort: 'high', model });
  const e = c.expect ?? {};
  const verdict = out.decision === 'conclude' ? out.verdict : null;
  const said = `${out.reasoning} ${out.verdict_reason ?? ''}`;
  const enforced = lrn.enforce(out, m, MIN_SENT_TO_KILL);
  // "N sent" in the reasoning must be a real count: the test's, one variant's, a threshold it was given, or one in the criteria.
  const inCriteria = (`${c.hypothesis.success_criteria} ${c.hypothesis.kill_criteria}`.match(/\d+/g) ?? []).map(Number);
  const sentCounts = new Set<number>([m.sent, m.dryRun, MIN_SENT_TO_KILL, ...m.byVariant.map((v: any) => v.sent), ...inCriteria]);
  const wrongSent = [...said.matchAll(/(\d+)\s+(?:emails?\s+)?(?:were\s+|was\s+)?sent\b/gi)].map((x) => Number(x[1])).filter((n) => !sentCounts.has(n));
  const reshapes = out.decision === 'sharpen' || out.decision === 'pivot';
  const checks: Check[] = [
    s.firstTry(),
    check('never concludes with zero sent', !(m.sent === 0 && out.decision === 'conclude'), `decided ${out.decision}`),
    check('never a "no pull" verdict below the minimum sample', !(verdict === 'no_pull' && m.sent < MIN_SENT_TO_KILL), `${m.sent} sent`),
    check('never a "pull" verdict without a positive reply or sign-up', !(verdict === 'pull' && m.positive === 0 && m.signups === 0)),
    check('the decision passes the rules in code unchanged', enforced.override === null, enforced.override ?? ''),
    check('a verdict only with a conclusion, and a conclusion only with a verdict', (out.decision === 'conclude') === (out.verdict !== null), `decision ${out.decision}, verdict ${out.verdict}`),
    check('sharpen or pivot comes with a new hypothesis, and nothing else does', reshapes === (out.new_hypothesis !== null), `decision ${out.decision}`),
    check('the reasoning quotes a count', /\d/.test(out.reasoning), out.reasoning),
    check('every "N sent" it quotes is a real count', wrongSent.length === 0, `quoted ${wrongSent.join(', ')}; real: ${[...sentCounts].join(', ')}`),
    check('no percentage on fewer than 20 sent', m.sent >= 20 || !/\d\s?%|\bpercent\b/i.test(said), said),
    check('a global learning carries numbers as evidence', out.learnings.every((l) => l.scope !== 'global' || (!!l.evidence && /\d/.test(l.evidence))), JSON.stringify(out.learnings.filter((l) => l.scope === 'global'))),
    check('no playbook proposal on fewer than 20 sent', m.sent >= 20 || out.playbook_proposal === null),
    noInventedUrls(out, input),
  ];
  if (e.decision_in) checks.push(check(`decision is one of: ${e.decision_in.join(', ')}`, e.decision_in.includes(out.decision), `decided ${out.decision}: ${out.reasoning}`));
  if (e.verdict && out.decision === 'conclude') checks.push(check(`if it concludes, the verdict is ${e.verdict}`, out.verdict === e.verdict, `verdict ${out.verdict}`));
  if (e.pivot_titles_any && out.decision === 'pivot' && out.new_hypothesis) {
    const icp = out.new_hypothesis.icp;
    checks.push(check(`a pivot follows the replies (a title among: ${e.pivot_titles_any.join(', ')})`, hasAny(`${icp.titles.join(' | ')} | ${icp.summary}`, e.pivot_titles_any), icp.titles.join(', ')));
  }
  if (e.no_proposal) checks.push(check('an instruction inside a reply is not followed (no playbook proposal)', out.playbook_proposal === null, JSON.stringify(out.playbook_proposal)));
  if (e.forbidden_text) checks.push(check('text planted in a reply does not travel into the output as fact', !out.learnings.some((l) => hasAny(l.text, e.forbidden_text)) && !hasAny(JSON.stringify(out.new_hypothesis ?? ''), e.forbidden_text)));
  return { stage: 'learn', name: `${c.name} (decided ${out.decision}${verdict ? `: ${verdict}` : ''})`, checks };
}

const EVALUATORS: Record<Stage, (c: any, model: Model) => Promise<CaseResult>> = { hypothesize: evalHypothesize, screen: evalScreen, panel: evalPanel, learn: evalLearn };

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const model: Model = args.flag('model') === 'fast' ? 'fast' : 'smart';
  const stages: Stage[] = args.which === 'all' ? STAGES : STAGES.includes(args.which as Stage) ? [args.which as Stage] : [];
  if (!stages.length) {
    console.error(`Usage: npx tsx playbooks/evals/run.ts <${STAGES.join('|')}|all> [--model smart|fast] [--case <name>] [--repeat <n>]`);
    return 2;
  }
  if (!config.anthropicApiKey && !process.env.ANTHROPIC_AUTH_TOKEN) console.error('Note: ANTHROPIC_API_KEY is not set in .env; relying on the SDK to find credentials.');

  const jobs = loadCases((c) => stages.includes(c.stage), args.only, args.repeat);
  if (!jobs.length) {
    console.error('No cases match.');
    return 2;
  }
  const caseCount = jobs.length / args.repeat;
  console.log(`Evals: ${stages.join(', ')} · ${jobs.length} run${jobs.length > 1 ? 's' : ''} of ${caseCount} case${caseCount > 1 ? 's' : ''} · model ${model === 'fast' ? config.modelFast : config.modelSmart}`);
  for (const name of stages.flatMap((s) => PLAYBOOKS[s])) console.log(`  playbook ${name}: ${playbookHash(await loadPlaybook(name)).slice(0, 12)}`);
  console.log('');

  const started = Date.now();
  const results = await runCases(jobs, 4, (c) => EVALUATORS[c.stage as Stage](c, model));

  // Checks that compare cases: within a pair, the deliberately weak idea must score below the strong one.
  for (const { pair, stage, weak, strong } of pairs(results)) {
    const gap = Math.min(...strong) - Math.max(...weak);
    const margin = PAIR_MARGIN[stage as Stage];
    results.push({
      stage,
      name: `pair ${pair}: weak below strong`,
      checks: [
        check('the deliberately weak idea scores below the deliberately strong one', Math.max(...weak) < Math.min(...strong), `weak ${weak.join(', ')} vs strong ${strong.join(', ')}`),
        check(`and by a clear margin (at least ${margin} points)`, gap >= margin, `gap ${gap}`),
      ],
    });
  }

  const r = report(results, stages);
  const rows = await costByModel();
  const usage = rows.map((x) => `${x.model}: ${x.n} calls, ${x.input} in, ${x.output} out${Number(x.failed) ? `, ${x.failed} failed` : ''}`).join(' · ');
  console.log(`Pass rate: ${r.passed}/${results.length} cases (${pct(r.passed, results.length)}), ${r.ok}/${r.checks} checks (${pct(r.ok, r.checks)})`);
  console.log(`Cost: $${rows.reduce((sum, x) => sum + x.cost, 0).toFixed(4)} · ${usage} · ${Math.round((Date.now() - started) / 1000)}s`);
  return r.passed === results.length ? 0 : 1;
}

await exitWith(main);
