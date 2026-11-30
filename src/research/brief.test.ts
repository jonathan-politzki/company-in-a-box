import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefInput, briefSchema, cleanBrief, notesForBrief, type BriefOutput } from './brief';

const notes = [
  { id: 'n_a', kind: 'competitor' as const, claim: 'Acme charges $49.', confidence: 'sourced' as const, source_url: 'https://acme.com/pricing', line: 'market_map' },
  { id: 'n_b', kind: 'pain' as const, claim: 'Guess: ops leads hate reports.', confidence: 'guess' as const, source_url: null, line: 'buyers' },
  { id: 'n_c', kind: 'pain' as const, claim: 'A RevOps manager wrote that reports take all Monday.', confidence: 'sourced' as const, source_url: 'https://reddit.com/x', line: 'buyers' },
];

const out = (over: Partial<BriefOutput> = {}): BriefOutput => ({
  facts: [
    { statement: 'Acme charges $49 a seat.', notes: ['n1'] },
    { statement: 'Ops leads hate reports.', notes: ['n2', 'n7'] },
  ],
  gaps: ['No price for Beta.'],
  contradictions: [{ statement: 'Market map says crowded; buyers say nothing fits.', notes: ['n1', 'n3'] }],
  segments: [
    { name: 'RevOps managers', who: 'RevOps at 50-200 SaaS', pain: 'Monday reports', evidence_for: ['n3', 'N3'], evidence_against: ['n1'], how_to_reach: 'Title', alternatives_today: 'Acme', strength: 'strong' },
    { name: 'COOs', who: 'COOs at 50-500', pain: 'Guess', evidence_for: ['n2'], evidence_against: [], how_to_reach: 'Title', alternatives_today: 'Spreadsheets', strength: 'strong' },
  ],
  summary: 'Crowded, with one buyer complaint.',
  ...over,
});

test('the synthesis sees each note with a short id and the line that wrote it', () => {
  const shown = notesForBrief(notes);
  assert.deepEqual(shown.map((n) => [n.id, n.line]), [['n1', 'market map'], ['n2', 'buyers and pain'], ['n3', 'buyers and pain']]);
  const input = briefInput({ idea: 'x', notes, lines: [{ line: 'buyers', question: 'q', summary: 's', status: 'done' }] });
  assert.deepEqual(input.note_counts, { total: 3, sourced: 2, by_line: { 'market map': 1, 'buyers and pain': 2 } });
  assert.equal(input.lines[0].line, 'buyers and pain');
});

test('citations become note ids; invented ids are dropped; a fact resting on guesses is labelled a guess', () => {
  const b = cleanBrief(out(), notes, []);
  assert.deepEqual(b.facts[0], { statement: 'Acme charges $49 a seat.', note_ids: ['n_a'], confidence: 'sourced' });
  assert.equal(b.facts[1].confidence, 'guess');
  assert.match(b.facts[1].statement, /^Guess: /);
  assert.deepEqual(b.facts[1].note_ids, ['n_b']);
  assert.deepEqual(b.contradictions[0].note_ids, ['n_a', 'n_c']);
  assert.deepEqual(b.segments[0].evidence_for, ['n_c'], 'the same note cited twice counts once');
  assert.equal(b.segments[0].sourced_evidence, 1);
  assert.ok(b.adjustments.some((a) => /1 cited note id was not among the notes/.test(a)));
});

test('a segment with no sourced note for it cannot be strong', () => {
  const b = cleanBrief(out(), notes, []);
  assert.equal(b.segments[0].strength, 'strong');
  assert.equal(b.segments[1].strength, 'weak');
  assert.ok(b.adjustments.some((a) => /"COOs" lowered from strong to weak/.test(a)));
});

test('the schema asks for two or three segments', () => {
  assert.equal(briefSchema.safeParse(out()).success, true);
  assert.equal(briefSchema.safeParse(out({ segments: out().segments.slice(0, 1) })).success, false);
  const four = [...out().segments, ...out().segments];
  assert.equal(briefSchema.safeParse(out({ segments: four })).success, false);
});
