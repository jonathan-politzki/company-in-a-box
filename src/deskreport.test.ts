import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeDb, getTest, insert, newId, now, update } from './db';
import { DESK_PROMISING, DESK_PROMISING_WITH_PANEL, DESK_SHOOT_DOWN, DESK_THRESHOLDS, PANEL_PROMISING, PANEL_SHOOT_DOWN, chargesIn, deskReport, deskVerdict, parseDeskReason, representativeQuotes } from './deskreport';
import { SYNTHETIC_LABEL } from './panel';
import { insertHypothesis, type HypothesisDraft } from './stages/hypothesize';
import type { NoteKind, PanelResponse } from './types';

after(closeDb);

const draft: HypothesisDraft = {
  icp: { summary: 'Owners of mobile grooming vans', titles: ['Owner'], seniorities: ['owner'], industries: ['Pet services'], companySizes: ['1,10'], locations: ['United States'], keywords: [] },
  pain: 'Double bookings and no-shows.',
  offer: 'A booking page that fills the route.',
  angles: [
    { name: 'No-shows', pitch: 'Cut no-shows with deposits.' },
    { name: 'Route', pitch: 'Fill gaps in the route.' },
  ],
  success_criteria: 'At least 3 positive replies from 40 sent.',
  kill_criteria: '0 positive replies after 40 sent.',
  rationale: 'Rests on n1.',
};

const REASON =
  'Hypothesis v1. A groomer states the pain in her own words. Only one buyer was heard from. Buyer 14/25: Owners are easy to list. [n3] Pain 15/25: One groomer described no-shows. [n1] Space 12/25: One competitor at $59 a month. [n2] Testable 18/25: A two-sentence offer. Adjusted: nothing much. Notes: n1 https://forum.example.com/t/1; n3 (guess)';

type Seat = [has_pain: PanelResponse['has_pain'], would_reply: PanelResponse['would_reply'], angle: string | null, objection: string | null, quote: string];

async function seed(opts: { desk?: number | null; hypothesis?: boolean; seats?: Seat[]; notes?: [NoteKind, string, string | null][] } = {}): Promise<string> {
  const id = newId('t');
  await insert('tests', { id, slug: newId('s'), idea: 'Scheduling software for mobile dog groomers', status: 'active', stage: 'desk_done', desk_only: 1, budget_usd: 5, spent_usd: 0, cycle: 0, created_at: now(), updated_at: now() });
  if (opts.desk != null) await update('tests', id, { desk_score: opts.desk, desk_score_reason: REASON });
  const t = Date.now();
  const notes = opts.notes ?? [
    ['competitor', 'GroomSoft charges $59 a month per van.', 'https://groomsoft.example.com/pricing'],
    ['competitor', 'Guess: many groomers use a free Google Calendar.', null],
    ['buyer', 'A forum poll: the owner-operator picks the software.', 'https://forum.example.com/t/9'],
    ['pain', 'A groomer wrote that no-shows cost her two appointments a week.', 'https://forum.example.com/t/1'],
  ];
  for (const [i, [kind, claim, url]] of notes.entries())
    await insert('research_notes', { id: newId('n'), test_id: id, kind, claim, source_url: url, source_title: url ? 'A page' : null, confidence: url ? 'sourced' : 'guess', created_at: new Date(t + i).toISOString() });
  if (opts.hypothesis === false) return id;
  const h = await insertHypothesis({ testId: id, parentId: null, draft });
  for (const [seat, [has_pain, would_reply, best_angle, objection, quote]] of (opts.seats ?? []).entries())
    await insert('panel_responses', { id: newId('pr'), test_id: id, hypothesis_id: h.id, seat, persona_json: JSON.stringify({ name: `Name${seat}`, title: 'Owner', company: 'a two-van groomer', context: 'c' }), has_pain, would_reply, best_angle, objection, quote, created_at: now() });
  return id;
}

const PANEL: Seat[] = [
  ['yes', 'yes', 'No-shows', 'Price: depends what it costs.', 'Two no-shows a week is real money.'],
  ['yes', 'maybe', 'No-shows', 'No trust in a stranger: who are you?', 'Maybe, if it were short.'],
  ['somewhat', 'maybe', 'Route', 'Already solved: the diary works.', 'I might look.'],
  ['somewhat', 'no', null, 'Already solved: we use GroomSoft.', 'We already pay for something.'],
  ['no', 'no', null, 'Already solved: my daughter books.', 'Not for me.'],
  ['no', 'no', null, 'No need: never happens.', 'I would delete that.'],
  ['no', 'no', null, 'No need: not an issue.', 'No.'],
  ['no', 'no', null, 'No trust in a stranger: I delete these.', 'Straight to the bin.'],
];

test('the thresholds are named constants and the verdict follows them', () => {
  assert.deepEqual(DESK_THRESHOLDS, { DESK_PROMISING, DESK_SHOOT_DOWN, DESK_PROMISING_WITH_PANEL, PANEL_PROMISING, PANEL_SHOOT_DOWN });
  assert.ok(DESK_SHOOT_DOWN < DESK_PROMISING_WITH_PANEL && DESK_PROMISING_WITH_PANEL < DESK_PROMISING && PANEL_SHOOT_DOWN < PANEL_PROMISING);
  const v = (d: number | null, p: number | null) => deskVerdict(d, p).verdict;

  assert.equal(v(null, null), 'unclear');
  assert.equal(v(null, 90), 'unclear', 'a panel alone decides nothing');
  // Thin evidence is shot down whatever the made-up panel said.
  assert.equal(v(DESK_SHOOT_DOWN - 1, null), 'shoot_down');
  assert.equal(v(DESK_SHOOT_DOWN - 1, 100), 'shoot_down');
  // Strong evidence is promising; a panel that turned it down makes it unclear, never shot down.
  assert.equal(v(DESK_PROMISING, null), 'promising');
  assert.equal(v(DESK_PROMISING, PANEL_SHOOT_DOWN), 'promising');
  assert.equal(v(90, PANEL_SHOOT_DOWN - 1), 'unclear');
  // In between, the panel tips it.
  assert.equal(v(DESK_SHOOT_DOWN, null), 'unclear');
  assert.equal(v(DESK_PROMISING - 1, PANEL_SHOOT_DOWN - 1), 'shoot_down');
  assert.equal(v(DESK_PROMISING_WITH_PANEL, PANEL_PROMISING), 'promising');
  assert.equal(v(DESK_PROMISING_WITH_PANEL - 1, 100), 'unclear');
  assert.equal(v(DESK_PROMISING_WITH_PANEL, PANEL_PROMISING - 1), 'unclear');

  // Every rule that leans on the panel calls it synthetic.
  for (const [d, p] of [[20, 50], [90, 5], [70, 40], [45, 5], [55, 60], [45, 25]] as const) assert.match(deskVerdict(d, p).rule, /synthetic panel/);
});

test('the desk report: verdict, reasons, competitors with sources, the buyer, the panel and what a market test must show', async () => {
  const id = await seed({ desk: 59, seats: PANEL });
  const r = await deskReport(id);

  assert.equal(r.testId, id);
  assert.equal(r.idea, 'Scheduling software for mobile dog groomers');
  assert.equal(r.stage, 'desk_done');
  assert.deepEqual(r.thresholds, DESK_THRESHOLDS);

  // Panel: 2 yes + 2 somewhat pain (120 points), 1 yes + 2 maybe reply (90 points) over 8 seats = 26.
  assert.equal(r.panel!.score, 26);
  assert.equal(r.verdict, 'promising', 'desk 59 (at least 50) with a favourable synthetic panel (at least 20)');
  assert.match(r.reasons[0], /desk score is 59 of 100.*synthetic panel scored 26 of 100/);
  assert.ok(r.reasons.some((x) => /^Desk score 59 of 100, from the research: A groomer states the pain/.test(x)));
  assert.ok(r.reasons.some((x) => /^Pain 15 of 25: One groomer described no-shows\. \[n1\]$/.test(x)));
  assert.ok(r.reasons.some((x) => /Up against 2 competitors or substitutes research found \(1 read on a page, 1 guessed\)/.test(x)));

  assert.equal(r.desk.score, 59);
  assert.equal(r.desk.forActiveHypothesis, true);
  assert.deepEqual(r.desk.factors.map((f) => [f.factor, f.rating, f.max]), [['buyer', 14, 25], ['pain', 15, 25], ['space', 12, 25], ['testable', 18, 25]]);

  assert.deepEqual(r.competitors, [
    { claim: 'GroomSoft charges $59 a month per van.', charges: '$59 a month per van', source_url: 'https://groomsoft.example.com/pricing', source_title: 'A page', guess: false },
    { claim: 'Guess: many groomers use a free Google Calendar.', charges: 'free', source_url: null, source_title: null, guess: true },
  ]);

  assert.equal(r.buyer!.summary, 'Owners of mobile grooming vans');
  assert.deepEqual(r.buyer!.icp.titles, ['Owner']);
  assert.deepEqual(r.buyer!.notes, [{ claim: 'A forum poll: the owner-operator picks the software.', source_url: 'https://forum.example.com/t/9', source_title: 'A page', guess: false }]);

  const p = r.panel!;
  assert.equal(p.synthetic, true);
  assert.equal(p.label, SYNTHETIC_LABEL);
  assert.deepEqual(p.tallies, { seats: 8, hasPain: { yes: 2, somewhat: 2, no: 4 }, wouldReply: { yes: 1, maybe: 2, no: 5 }, angles: [{ angle: 'No-shows', count: 2 }, { angle: 'Route', count: 1 }] });
  assert.deepEqual(p.topObjections, [
    { label: 'Already solved', count: 3, example: 'the diary works.' },
    { label: 'No trust in a stranger', count: 2, example: 'who are you?' },
    { label: 'No need', count: 2, example: 'never happens.' },
  ]);
  assert.match(p.summary, /^Synthetic panel \(8 made-up/);
  assert.equal(p.quotes.length, 4);
  assert.deepEqual(p.quotes.map((q) => q.would_reply), ['no', 'maybe', 'yes', 'no'], 'the spread of answers, the commonest first');
  assert.deepEqual(p.quotes[2], { synthetic: true, seat: 0, name: 'Name0', title: 'Owner', company: 'a two-van groomer', has_pain: 'yes', would_reply: 'yes', quote: 'Two no-shows a week is real money.' });
  assert.ok(p.quotes.every((q) => q.synthetic === true));

  assert.equal(r.marketTest!.success_criteria, 'At least 3 positive replies from 40 sent.');
  assert.equal(r.marketTest!.kill_criteria, '0 positive replies after 40 sent.');
  assert.match(r.marketTest!.note, /real people/);
  assert.deepEqual(r.hypothesis, { version: 1, pain: 'Double bookings and no-shows.', offer: 'A booking page that fills the route.' });
});

test('every panel number in the report is labelled synthetic', async () => {
  const r = await deskReport(await seed({ desk: 59, seats: PANEL }));
  // Outside `panel`, a count of seats can only appear in a sentence that says synthetic.
  const { panel, ...rest } = r;
  const strings: string[] = [];
  JSON.stringify(rest, (_k, v) => (typeof v === 'string' && strings.push(v), v));
  for (const s of strings.filter((x) => /\bpanel\b|\bof 8\b|\bseats?\b/i.test(x))) assert.match(s, /synthetic/i, s);
  assert.equal(panel!.synthetic, true);
  assert.match(panel!.label, /^Synthetic/);
  assert.match(panel!.summary, /^Synthetic/);
  // No number from the panel sits at the top level, where it could be read as a market number.
  assert.deepEqual(Object.keys(rest).sort(), ['buyer', 'competitors', 'desk', 'hypothesis', 'idea', 'kind', 'marketTest', 'reasons', 'slug', 'stage', 'testId', 'thresholds', 'verdict']);
});

test('the report reads only: it stores no verdict and changes nothing on the test', async () => {
  const id = await seed({ desk: 20, seats: PANEL });
  const before = await getTest(id);
  const r = await deskReport(id);
  assert.equal(r.verdict, 'shoot_down');
  assert.deepEqual(await getTest(id), before);
  assert.equal(before!.verdict, null, 'the desk verdict is not the test\'s verdict');
});

test('a promising idea, and one the panel tips over', async () => {
  const good = await deskReport(await seed({ desk: 72, seats: PANEL }));
  assert.equal(good.verdict, 'promising');
  const flat: Seat[] = Array.from({ length: 8 }, (): Seat => ['no', 'no', null, 'No need: no.', 'No.']);
  const tipped = await deskReport(await seed({ desk: 48, seats: flat }));
  assert.equal(tipped.panel!.score, 0);
  assert.equal(tipped.verdict, 'shoot_down');
  const doubted = await deskReport(await seed({ desk: 72, seats: flat }));
  assert.equal(doubted.verdict, 'unclear');
});

test('before the desk check has run, the report says so instead of guessing', async () => {
  const bare = await deskReport(await seed({ hypothesis: false, notes: [] }));
  assert.equal(bare.verdict, 'unclear');
  assert.match(bare.reasons[0], /no desk score yet/);
  assert.equal(bare.panel, null);
  assert.equal(bare.buyer, null);
  assert.equal(bare.marketTest, null);
  assert.deepEqual(bare.competitors, []);
  assert.deepEqual(bare.desk, { score: null, summary: null, factors: [], forActiveHypothesis: false });

  const noPanel = await deskReport(await seed({ desk: 59 }));
  assert.equal(noPanel.panel, null);
  assert.equal(noPanel.verdict, 'unclear');
  assert.match(noPanel.reasons[0], /no synthetic panel was asked/);

  // Ten seats: six with some pain (120 points), two who might reply (30 points) = 15 of 100.
  const cool: Seat[] = Array.from({ length: 10 }, (_, i): Seat => [i < 6 ? 'somewhat' : 'no', i < 2 ? 'maybe' : 'no', null, 'Not a priority: later.', `Quote ${i}.`]);
  const middling = await deskReport(await seed({ desk: 45, seats: cool }));
  assert.equal(middling.panel!.score, 15);
  assert.equal(middling.verdict, 'unclear', 'a middling desk score and a middling synthetic panel settle nothing');

  const few = await deskReport(await seed({ desk: 59, seats: PANEL.slice(0, 3) }));
  assert.equal(few.panel!.score, null, 'three seats are not a panel');
  assert.equal(few.verdict, 'unclear');
  assert.ok(few.reasons.some((x) => /Too few synthetic seats answered to score/.test(x)));

  await assert.rejects(deskReport('t_missing'), /No test t_missing/);
});

test('prices are lifted from the claim as written, never inferred', () => {
  assert.equal(chargesIn('GroomSoft charges $59 a month per van.'), '$59 a month per van');
  assert.equal(chargesIn('Planta has a free tier and a premium plan at $7.99 a month.'), '$7.99 a month; free');
  assert.equal(chargesIn('Enterprise plans run $12,000 to $40,000 per year.'), '$12,000 to $40,000 per year');
  assert.equal(chargesIn('Seats cost $15/user.'), '$15/user');
  assert.equal(chargesIn('A well-known tool in the space.'), null);
});

test('a stored desk reason is taken apart, and an unreadable one gives no factors', () => {
  const p = parseDeskReason(REASON);
  assert.equal(p.summary, 'A groomer states the pain in her own words. Only one buyer was heard from.');
  assert.equal(p.factors.length, 4);
  assert.equal(p.factors[3].reason, 'A two-sentence offer.');
  assert.deepEqual(parseDeskReason(null), { summary: null, factors: [] });
  assert.deepEqual(parseDeskReason('Scored by hand.'), { summary: 'Scored by hand.', factors: [] });
});

test('representative quotes: at most four, each kind of answer heard', () => {
  const row = (seat: number, would_reply: PanelResponse['would_reply']): PanelResponse => ({ id: `pr${seat}`, test_id: 't', hypothesis_id: 'h', seat, persona_json: '{"name":"A","title":"T","company":"C","context":"x"}', has_pain: 'no', current_solution: null, would_reply, best_angle: null, objection: null, quote: `q${seat}`, created_at: '' });
  assert.deepEqual(representativeQuotes([row(0, 'no'), row(1, 'no'), row(2, 'no')]).map((q) => q.quote), ['q0', 'q1', 'q2']);
  assert.deepEqual(representativeQuotes([row(0, 'no'), row(1, 'yes'), row(2, 'no'), row(3, 'no'), row(4, 'maybe'), row(5, 'yes')]).map((q) => q.quote), ['q0', 'q1', 'q4', 'q2']);
  assert.deepEqual(representativeQuotes([]), []);
});
