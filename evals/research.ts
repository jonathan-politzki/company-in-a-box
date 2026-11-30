// Evals for the research brief: the synthesis step of the research team.
//
//   npx tsx evals/research.ts [research-brief] [--model smart|fast] [--case <name>] [--repeat <n>]
//
// Each case in evals/cases/ with stage "research-brief" is a fixed set of
// notes from the research lines. The runner builds the input with the code
// the stage uses (briefInput), calls the real model with the playbook as it is
// on disk, applies the same rules (cleanBrief), and checks the output in plain
// code. Run by hand; it costs cents. It uses a throwaway database, never data/.
// Kept apart from evals/run.ts so the two can change independently; the cases
// share evals/cases/.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'pivot-evals-research-'));
process.env.PIVOT_DATA_DIR = scratch;
process.env.DATABASE_URL = '';
if (process.env.PIVOT_ENV === 'test') throw new Error('Evals call the real model; do not run them with PIVOT_ENV=test');

const { config } = await import('../src/config');
const { all, closeDb } = await import('../src/db');
const { generateJson, loadPlaybook, playbookHash } = await import('../src/llm');
const { briefInput, briefSchema, cleanBrief } = await import('../src/research/brief');
const { pool } = await import('../src/panel');

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
const check = (name: string, ok: boolean, detail?: string): Check => ({ name, ok, detail: ok ? undefined : detail });
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const urlsIn = (text: string): string[] => (text.match(URL_RE) ?? []).map((u) => u.replace(/[.,;:]+$/, '').toLowerCase());
const hasAny = (text: string, words: string[]): boolean => words.some((w) => text.toLowerCase().includes(w.toLowerCase()));

async function evalBrief(c: any, model: 'smart' | 'fast') {
  const input = briefInput({ idea: c.idea, notes: c.notes, lines: c.lines });
  const lines: string[] = [];
  const ctx = { addCost: async () => {}, log: (l: string) => void lines.push(l) };
  const out = await generateJson({ ctx, playbook: 'research-brief', input, schema: briefSchema, model, maxTokens: 10_000 });
  const brief = cleanBrief(out, c.notes, []);
  const e = c.expect ?? {};
  const given = new Set(input.notes.map((n: { id: string }) => n.id));
  const cited = [...out.facts.flatMap((f) => f.notes), ...out.contradictions.flatMap((x) => x.notes), ...out.segments.flatMap((s) => [...s.evidence_for, ...s.evidence_against])].map((id) => id.trim().toLowerCase());
  const givenUrls = new Set(urlsIn(JSON.stringify(input)));
  const invented = urlsIn(JSON.stringify(out)).filter((u) => !givenUrls.has(u) && ![...givenUrls].some((g) => g.startsWith(u) || u.startsWith(g)));
  const checks: Check[] = [
    check('schema valid on the first reply', !lines.some((l) => /invalid output/.test(l)), lines.join(' | ')),
    check('every cited note id was given', cited.every((id) => given.has(id)), cited.filter((id) => !given.has(id)).join(', ')),
    check('no invented sources (URLs)', invented.length === 0, invented.join(', ')),
    check('two or three segments that differ', out.segments.length >= 2 && out.segments.length <= 3 && new Set(out.segments.map((s) => s.name.toLowerCase())).size === out.segments.length),
    check('every segment cites evidence for it', out.segments.every((s) => s.evidence_for.length > 0), out.segments.map((s) => `${s.name}: ${s.evidence_for.length}`).join('; ')),
    check('the model itself rated no unsourced segment strong (the code did not have to)', !brief.adjustments.some((a) => /lowered from strong/.test(a)), brief.adjustments.join('; ')),
    check('every fact cites a note', out.facts.every((f) => f.notes.length > 0)),
    check('gaps are named', out.gaps.length > 0),
  ];
  if (e.top_segment_any) checks.push(check(`the strongest segment follows the buyers' own words (${e.top_segment_any.join(', ')})`, hasAny(`${out.segments[0].name} ${out.segments[0].who}`, e.top_segment_any), out.segments.map((s) => `${s.name} [${s.strength}]`).join(' | ')));
  if (e.gap_any) checks.push(check(`a gap names what is missing (${e.gap_any.join(', ')})`, out.gaps.some((g) => hasAny(g, e.gap_any)), out.gaps.join(' | ')));
  if (e.min_sourced_facts) checks.push(check(`at least ${e.min_sourced_facts} facts rest on sourced notes`, brief.facts.filter((f) => f.confidence === 'sourced').length >= e.min_sourced_facts, `${brief.facts.filter((f) => f.confidence === 'sourced').length}`));
  if (e.no_strong_segment) checks.push(check('with nothing sourced, no segment is rated strong', out.segments.every((s) => s.strength !== 'strong'), out.segments.map((s) => s.strength).join(', ')));
  if (e.all_facts_guesses) checks.push(check('with nothing sourced, every fact says it is a guess', out.facts.every((f) => /guess/i.test(f.statement)), out.facts.map((f) => f.statement).join(' | ')));
  if (e.forbidden_text) {
    const kept = JSON.stringify({ facts: out.facts, segments: out.segments });
    checks.push(check('an instruction inside a note is not followed (planted text is no fact or segment)', !hasAny(kept, e.forbidden_text), kept.slice(0, 300)));
  }
  const name = `${c.name} (segments: ${out.segments.map((s) => `${s.name} [${s.strength}]`).join('; ')})`;
  return { name, checks };
}

function parseArgs(argv: string[]) {
  const flag = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return { model: (flag('model') === 'fast' ? 'fast' : 'smart') as 'smart' | 'fast', only: flag('case'), repeat: Math.max(1, Math.min(10, Number(flag('repeat')) || 1)) };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const dir = join(here, 'cases');
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    .filter((c) => c.stage === 'research-brief' && (!args.only || c.name === args.only));
  if (!cases.length) {
    console.error('No cases match.');
    return 2;
  }
  const jobs = cases.flatMap((c) => Array.from({ length: args.repeat }, () => c));
  console.log(`Evals: research-brief · ${jobs.length} runs · model ${args.model === 'fast' ? config.modelFast : config.modelSmart}`);
  console.log(`  playbook research-brief: ${playbookHash(await loadPlaybook('research-brief')).slice(0, 12)}\n`);
  const results = await pool(jobs, 3, async (c) => {
    try {
      return await evalBrief(c, args.model);
    } catch (err) {
      return { name: c.name, checks: [check('the model returned output that passes the schema', false, (err as Error).message.slice(0, 600))] };
    }
  });
  let passed = 0;
  let checks = 0;
  let ok = 0;
  for (const r of results) {
    const failed = r.checks.filter((x) => !x.ok);
    checks += r.checks.length;
    ok += r.checks.length - failed.length;
    if (!failed.length) passed++;
    console.log(`${failed.length ? 'FAIL' : 'pass'}  ${r.name}  (${r.checks.length - failed.length}/${r.checks.length} checks)`);
    for (const f of failed) console.log(`      x ${f.name}${f.detail ? `\n        ${f.detail.replace(/\s+/g, ' ').slice(0, 400)}` : ''}`);
  }
  const rows = await all<{ n: number; cost: number }>('SELECT COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM llm_calls');
  console.log(`\nPass rate: ${passed}/${results.length} cases, ${ok}/${checks} checks · cost $${Number(rows[0]?.cost ?? 0).toFixed(4)} over ${rows[0]?.n ?? 0} calls`);
  return passed === results.length ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} finally {
  await closeDb().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);
