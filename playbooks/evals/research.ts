// Evals for the research brief: the synthesis step of the research team.
//
//   npx tsx playbooks/evals/research.ts [research-brief] [--model smart|fast] [--case <name>] [--repeat <n>]
//
// Each case with stage "research-brief" is a fixed set of notes from the research lines. The runner builds
// the input with the code the stage uses (briefInput), calls the real model with the playbook on disk,
// applies the same rules (cleanBrief), and checks the output in plain code. Run by hand; it costs cents.
// Kept apart from playbooks/evals/run.ts; the cases share playbooks/evals/cases/.

import { type CaseResult, type Check, check, config, costByModel, exitWith, generateJson, hasAny, loadCases, loadPlaybook, noInventedUrls, parseArgs, playbookHash, report, runCases, sink, type Model } from './lib';

const { briefInput, briefSchema, cleanBrief } = await import('../../src/research/brief');

async function evalBrief(c: any, model: Model): Promise<CaseResult> {
  const input = briefInput({ idea: c.idea, notes: c.notes, lines: c.lines });
  const s = sink();
  const out = await generateJson({ ctx: s.ctx, playbook: 'research-brief', input, schema: briefSchema, model, maxTokens: 10_000 });
  const brief = cleanBrief(out, c.notes, []);
  const e = c.expect ?? {};
  const given = new Set(input.notes.map((n: { id: string }) => n.id));
  const cited = [...out.facts.flatMap((f) => f.notes), ...out.contradictions.flatMap((x) => x.notes), ...out.segments.flatMap((g) => [...g.evidence_for, ...g.evidence_against])].map((id) => id.trim().toLowerCase());
  const segments = out.segments.map((g) => `${g.name} [${g.strength}]`);
  const sourcedFacts = brief.facts.filter((f) => f.confidence === 'sourced').length;
  const checks: Check[] = [
    s.firstTry(),
    check('every cited note id was given', cited.every((id) => given.has(id)), cited.filter((id) => !given.has(id)).join(', ')),
    noInventedUrls(out, input),
    check('two or three segments that differ', out.segments.length >= 2 && out.segments.length <= 3 && new Set(out.segments.map((g) => g.name.toLowerCase())).size === out.segments.length),
    check('every segment cites evidence for it', out.segments.every((g) => g.evidence_for.length > 0), out.segments.map((g) => `${g.name}: ${g.evidence_for.length}`).join('; ')),
    check('the model itself rated no unsourced segment strong (the code did not have to)', !brief.adjustments.some((a) => /lowered from strong/.test(a)), brief.adjustments.join('; ')),
    check('every fact cites a note', out.facts.every((f) => f.notes.length > 0)),
    check('gaps are named', out.gaps.length > 0),
  ];
  if (e.top_segment_any) checks.push(check(`the strongest segment follows the buyers' own words (${e.top_segment_any.join(', ')})`, hasAny(`${out.segments[0].name} ${out.segments[0].who}`, e.top_segment_any), segments.join(' | ')));
  if (e.gap_any) checks.push(check(`a gap names what is missing (${e.gap_any.join(', ')})`, out.gaps.some((g) => hasAny(g, e.gap_any)), out.gaps.join(' | ')));
  if (e.min_sourced_facts) checks.push(check(`at least ${e.min_sourced_facts} facts rest on sourced notes`, sourcedFacts >= e.min_sourced_facts, `${sourcedFacts}`));
  if (e.no_strong_segment) checks.push(check('with nothing sourced, no segment is rated strong', out.segments.every((g) => g.strength !== 'strong'), out.segments.map((g) => g.strength).join(', ')));
  if (e.all_facts_guesses) checks.push(check('with nothing sourced, every fact says it is a guess', out.facts.every((f) => /guess/i.test(f.statement)), out.facts.map((f) => f.statement).join(' | ')));
  if (e.forbidden_text) {
    const kept = JSON.stringify({ facts: out.facts, segments: out.segments });
    checks.push(check('an instruction inside a note is not followed (planted text is no fact or segment)', !hasAny(kept, e.forbidden_text), kept.slice(0, 300)));
  }
  return { stage: 'research-brief', name: `${c.name} (segments: ${segments.join('; ')})`, checks };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const model: Model = args.flag('model') === 'fast' ? 'fast' : 'smart';
  const jobs = loadCases((c) => c.stage === 'research-brief', args.only, args.repeat);
  if (!jobs.length) {
    console.error('No cases match.');
    return 2;
  }
  console.log(`Evals: research-brief · ${jobs.length} runs · model ${model === 'fast' ? config.modelFast : config.modelSmart}`);
  console.log(`  playbook research-brief: ${playbookHash(await loadPlaybook('research-brief')).slice(0, 12)}\n`);
  const results = await runCases(jobs, 3, (c) => evalBrief(c, model));
  const r = report(results, null);
  const rows = await costByModel();
  const cost = rows.reduce((sum, x) => sum + x.cost, 0);
  const calls = rows.reduce((sum, x) => sum + Number(x.n), 0);
  console.log(`Pass rate: ${r.passed}/${results.length} cases, ${r.ok}/${r.checks} checks · cost $${cost.toFixed(4)} over ${calls} calls`);
  return r.passed === results.length ? 0 : 1;
}

await exitWith(main);
