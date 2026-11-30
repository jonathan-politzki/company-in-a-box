import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ROOT } from './config';
import {
  OBJECTIONS,
  PANEL_SIZE_DEFAULT,
  REPLY_MAYBE,
  SYNTHETIC_LABEL,
  cleanAnswer,
  cleanPersonas,
  interviewInput,
  interviewSchema,
  objectionKindOf,
  objectionWords,
  panelScore,
  panelSize,
  panelSummary,
  personasInput,
  pool,
  tallyPanel,
  type InterviewOutput,
} from './panel';
import type { PanelResponse } from './types';

type Seat = Pick<PanelResponse, 'seat' | 'has_pain' | 'would_reply' | 'best_angle' | 'objection'>;
const seats = (spec: [PanelResponse['has_pain'], PanelResponse['would_reply'], string | null, string | null][]): Seat[] =>
  spec.map(([has_pain, would_reply, best_angle, objection], seat) => ({ seat, has_pain, would_reply, best_angle, objection }));
const many = (n: number, has_pain: PanelResponse['has_pain'], would_reply: PanelResponse['would_reply']) => Array.from({ length: n }, () => ({ has_pain, would_reply }));

test('the panel size comes from PIVOT_PANEL_SIZE, held to 6-30, 12 by default', () => {
  assert.equal(panelSize(undefined), PANEL_SIZE_DEFAULT);
  assert.equal(PANEL_SIZE_DEFAULT, 12);
  assert.equal(panelSize(''), 12);
  assert.equal(panelSize('abc'), 12);
  assert.equal(panelSize('8'), 8);
  assert.equal(panelSize('2'), 6);
  assert.equal(panelSize('500'), 30);
  assert.equal(panelSize('-4'), 6);
});

test('the score is 0 when nobody cares, 100 when everybody would reply, and null with no seats', () => {
  assert.equal(panelScore([]), null);
  assert.equal(panelScore(many(12, 'no', 'no')), 0);
  assert.equal(panelScore(many(12, 'yes', 'yes')), 100);
  assert.equal(panelScore(many(12, 'yes', 'no')), 40, 'pain alone is 40 of 100');
  assert.equal(panelScore(many(12, 'somewhat', 'no')), 20);
});

test('"maybe" is discounted: a panel of maybes scores far below a panel of yeses', () => {
  const maybes = panelScore(many(12, 'yes', 'maybe'))!;
  assert.equal(maybes, 55);
  assert.ok(REPLY_MAYBE <= 0.25);
  // Four maybes are worth one yes.
  assert.equal(panelScore([...many(4, 'no', 'maybe'), ...many(8, 'no', 'no')]), panelScore([...many(1, 'no', 'yes'), ...many(11, 'no', 'no')]));
  // A realistic panel: 4 with the pain, 3 somewhat, 1 would reply, 3 might.
  const real = [...many(1, 'yes', 'yes'), ...many(3, 'yes', 'maybe'), ...many(3, 'somewhat', 'no'), ...many(5, 'no', 'no')];
  assert.equal(panelScore(real), Math.round((4 * 40 + 3 * 20 + 60 + 3 * 15) / 12));
  assert.equal(panelScore(real), 27);
});

test('the tally counts answers, angles and kinds of objection, most first', () => {
  const t = tallyPanel(
    seats([
      ['yes', 'yes', 'No-shows', null],
      ['yes', 'maybe', 'No-shows', 'Price: I would not pay more than $20.'],
      ['somewhat', 'no', 'Route', 'Already solved: we use a shared calendar.'],
      ['no', 'no', null, 'Already solved: my daughter does the bookings.'],
      ['no', 'no', null, 'No need: never happens to me.'],
      ['no', 'no', null, 'something with no kind in front'],
    ]),
  );
  assert.equal(t.seats, 6);
  assert.deepEqual(t.hasPain, { yes: 2, somewhat: 1, no: 3 });
  assert.deepEqual(t.wouldReply, { yes: 1, maybe: 1, no: 4 });
  assert.deepEqual(t.angles, [{ angle: 'No-shows', count: 2 }, { angle: 'Route', count: 1 }]);
  assert.deepEqual(t.objections[0], { kind: 'already_solved', label: 'Already solved', count: 2, example: 'we use a shared calendar.' });
  assert.deepEqual(t.objections.map((o) => [o.kind, o.count]), [['already_solved', 2], ['price', 1], ['no_need', 1], ['other', 1]]);
});

test('the summary is plain sentences, says synthetic first, and names the counts, the objection and the angle', () => {
  const s = panelSummary(
    tallyPanel(
      seats([
        ['yes', 'yes', 'No-shows', null],
        ['yes', 'maybe', 'No-shows', 'Price: I would not pay more than $20.'],
        ['somewhat', 'no', 'Route', 'Already solved: we use a shared calendar.'],
        ['no', 'no', null, 'Already solved: my daughter does the bookings.'],
        ['no', 'no', null, 'No need: never happens to me.'],
        ['no', 'no', null, null],
      ]),
    ),
  );
  assert.ok(s.startsWith('Synthetic panel (6 made-up members'), s);
  assert.match(s, /not market evidence/);
  assert.match(s, /2 of 6 have the pain and 1 somewhat; 1 of 6 would reply to a cold email and 1 might\./);
  assert.match(s, /The commonest objection \(2 of 6\): already solved, e\.g\. "we use a shared calendar\."/);
  assert.match(s, /The angle that landed best: No-shows \(2 of 6\)\.$/);

  const cold = panelSummary(tallyPanel(seats([['no', 'no', null, 'No need: no.'], ['no', 'no', null, 'No need: no.']])));
  assert.match(cold, /0 of 2 have the pain; 0 of 2 would reply/);
  assert.match(cold, /No pitch angle landed with anyone\.$/);
  assert.equal(panelSummary(tallyPanel([])), 'Synthetic panel: nobody was asked.');
});

test('personas are tidied: first name only, no repeats, no more than asked for', () => {
  const ctx = 'Runs two vans and takes bookings by text message between appointments.';
  const out = { personas: [
    { name: 'Dana Whitfield', title: ' Owner ', company: 'a two-van mobile groomer', context: ctx },
    { name: 'dana', title: 'Owner', company: 'a salon', context: ctx },
    { name: 'Luis', title: 'Owner', company: 'a salon', context: ctx },
    { name: 'Priya', title: 'Manager', company: 'a five-van groomer', context: 'x'.repeat(2000) },
    { name: 'Omar', title: 'Owner', company: 'a salon', context: ctx },
  ] };
  const got = cleanPersonas(out, 3, [{ name: 'Luis', title: 't', company: 'c', context: 'x' }]);
  assert.deepEqual(got.map((p) => p.name), ['Dana', 'Priya', 'Omar'], 'a surname is cut, a repeated name and one already seated are dropped');
  assert.equal(got[0].title, 'Owner');
  assert.ok(got[1].context.length <= 900);
  assert.equal(cleanPersonas(out, 1).length, 1);
});

test('the persona call sees the customer, the pain and the notes, but not the offer or the pitch', () => {
  const input = personasInput({
    idea: 'Scheduling for groomers',
    hypothesis: { icp: { summary: 'Owners of grooming vans', titles: ['Owner'], seniorities: [], industries: [], companySizes: ['1,10'], locations: ['United States'], keywords: [] }, pain: 'No-shows.', offer: 'SECRET OFFER', angles: [{ name: 'A', pitch: 'SECRET PITCH' }] },
    notes: [{ kind: 'pain', claim: 'A groomer wrote about no-shows.', confidence: 'sourced', source_url: 'https://a.example.com' }, { kind: 'pain', claim: 'Guess.', confidence: 'guess', source_url: null }],
    count: 7,
  });
  assert.equal(input.count, 7);
  assert.deepEqual(input.note_counts, { total: 2, sourced: 1, sourced_pain: 1 });
  assert.deepEqual(input.already_on_the_panel, []);
  assert.doesNotMatch(JSON.stringify(input), /SECRET/);
});

test('the interview shows the pitch as an email from a stranger, and nothing about the research', () => {
  const persona = { name: 'Dana', title: 'Owner', company: 'a two-van groomer', context: 'Busy.' };
  const input = interviewInput({ persona, hypothesis: { pain: 'No-shows.', offer: 'A booking page.', angles: [{ name: 'Deposits', pitch: 'Take a deposit.' }] } });
  assert.deepEqual(input.you, persona);
  assert.equal(input.the_email.the_problem_it_says_you_have, 'No-shows.');
  assert.deepEqual(input.the_email.pitch_angles, [{ name: 'Deposits', pitch: 'Take a deposit.' }]);
});

const answer = (over: Partial<InterviewOutput> = {}): InterviewOutput => ({ has_pain: 'somewhat', current_solution: 'A paper diary.', would_reply: 'no', best_angle: 'Deposits', objection_kind: 'already_solved', objection: 'The diary works.', quote: 'I would not answer that.', ...over });

test('an answer is tidied: the angle must be a real one, the objection carries its kind', () => {
  const angles = [{ name: 'Deposits' }, { name: 'Fill the route' }];
  assert.equal(interviewSchema.safeParse(answer()).success, true);
  assert.equal(interviewSchema.safeParse(answer({ has_pain: 'definitely' as any })).success, false);

  const a = cleanAnswer(answer({ best_angle: ' deposits ' }), angles);
  assert.equal(a.best_angle, 'Deposits');
  assert.equal(a.objection, 'Already solved: The diary works.');
  assert.equal(objectionKindOf(a.objection), 'already_solved');
  assert.equal(objectionWords(a.objection!), 'The diary works.');
  assert.deepEqual(Object.keys(a).sort(), ['best_angle', 'current_solution', 'has_pain', 'objection', 'quote', 'would_reply'], 'only the stored columns');

  assert.equal(cleanAnswer(answer({ best_angle: 'An angle that was never offered' }), angles).best_angle, null);
  assert.equal(cleanAnswer(answer({ best_angle: 'the "Fill the route" one' }), angles).best_angle, 'Fill the route');
  assert.equal(cleanAnswer(answer({ objection_kind: 'none', objection: null }), angles).objection, null);
  assert.equal(cleanAnswer(answer({ objection_kind: 'none', objection: 'Seems pricey.' }), angles).objection, `${OBJECTIONS.other}: Seems pricey.`);
  assert.equal(cleanAnswer(answer({ current_solution: ' none ' }), angles).current_solution, null);
  assert.ok(cleanAnswer(answer({ quote: 'q'.repeat(5000) }), angles).quote.length <= 400);
  assert.equal(objectionKindOf(null), null);
});

test('the interview playbook fights agreeableness, and both playbooks keep people made up', () => {
  const interview = readFileSync(join(ROOT, 'playbooks', 'panel-interview.md'), 'utf8');
  assert.match(interview, /Most cold email is ignored/);
  assert.match(interview, /"No" is the common, honest answer/);
  assert.match(interview, /Do not be agreeable/);
  assert.match(interview, /busy/i);
  const personas = readFileSync(join(ROOT, 'playbooks', 'panel-personas.md'), 'utf8');
  assert.match(personas, /first name only/i);
  assert.match(personas, /Never a real person and never a real company/);
  assert.match(personas, /not a problem/);
  assert.match(personas, /Sceptics/);
  assert.match(SYNTHETIC_LABEL, /^Synthetic/);
});

test('synthetic answers cannot reach the numbers a test is judged on', () => {
  // metrics.ts and the signal maths read messages and events only. They must never learn the panel exists.
  const src = (f: string) => readFileSync(join(ROOT, 'src', f), 'utf8');
  assert.doesNotMatch(src('metrics.ts'), /panel/i, 'src/metrics.ts must not read the synthetic panel');
  assert.doesNotMatch(src('portfolio.ts'), /panel_responses|panel_score|panelScore/, 'signal score and takeoff must not read the synthetic panel');
  // And the panel's own code writes nowhere a real answer lives.
  for (const f of ['panel.ts', 'stages/panel.ts', 'deskreport.ts']) {
    const code = src(f).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(code, /\b(messages|events|signal_score|takeoff_at|verdict_reason)\b/, `${f} must not touch messages, events, the signal score, takeoff or the verdict`);
    assert.doesNotMatch(code, /['"`]tests['"`]|UPDATE tests SET (?!panel_score = )/, `${f} may only write the panel columns of a test`);
  }
});

test('pool keeps order and never runs more than the limit at once', async () => {
  let running = 0;
  let peak = 0;
  const out = await pool([5, 1, 3, 2, 4], 2, async (n, i) => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, n));
    running--;
    return `${i}:${n}`;
  });
  assert.deepEqual(out, ['0:5', '1:1', '2:3', '3:2', '4:4']);
  assert.equal(peak, 2);
  assert.deepEqual(await pool([], 3, async () => 1), []);
});
