// The drawn figures of the architecture write-up, as SVG strings. No colors here: each site
// styles the classes (wf-box, wf-ink, wf-hot, wf-line, wf-t, wf-s ...) from its own tokens, so
// one drawing reads correctly on both sites and in both themes.

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

const defs = `<defs>
<marker id="wf-a" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="wf-head" d="M1 1.5 9 5 1 8.5z"/></marker>
<marker id="wf-ah" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="wf-head-hot" d="M1 1.5 9 5 1 8.5z"/></marker>
</defs>`;

/** A box with a title and small lines under it. kind: '' | 'ink' | 'hot' | 'dash'. */
function box(x, y, w, h, title, subs = [], kind = '') {
  const cls = kind === 'ink' ? 'wf-ink' : kind === 'hot' ? 'wf-box wf-hot' : kind === 'dash' ? 'wf-box wf-dash' : 'wf-box';
  const t = kind === 'ink' ? 'wf-t wf-inv' : 'wf-t';
  const s = kind === 'ink' ? 'wf-s wf-inv' : 'wf-s';
  const cx = x + w / 2;
  const top = subs.length ? y + h / 2 - (subs.length * 16) / 2 - 2 : y + h / 2 + 5;
  return (
    `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="12"/>` +
    `<text class="${t}" x="${cx}" y="${top}" text-anchor="middle">${esc(title)}</text>` +
    subs.map((line, i) => `<text class="${s}" x="${cx}" y="${top + 19 + i * 16}" text-anchor="middle">${esc(line)}</text>`).join('')
  );
}
const arrow = (d, hot = false) => `<path class="wf-line${hot ? ' wf-line-hot' : ''}" d="${d}" marker-end="url(#${hot ? 'wf-ah' : 'wf-a'})"/>`;
const label = (x, y, text, anchor = 'middle') => `<text class="wf-s" x="${x}" y="${y}" text-anchor="${anchor}">${esc(text)}</text>`;
const svg = (w, h, title, body) =>
  `<svg class="wf" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}" xmlns="http://www.w3.org/2000/svg">${defs}${body}</svg>`;

/* ------------------------------------------------------------------ 1. The shape */
function shape() {
  const y = 132, h = 112;
  return svg(960, 440, 'The engine: senses report signals, one session per job writes drafts, a send gate lets them out, and the owner speaks to all of it', [
    box(250, 18, 460, 62, 'You', ['Claude over MCP  ·  Slack  ·  text  ·  phone  ·  one page'], 'ink'),
    arrow('M480 80 V124'),
    box(20, y, 168, h, 'Senses', ['pulls on a clock', 'webhooks', 'our own agents']),
    arrow('M188 188 H212'),
    box(220, y, 124, h, 'Signals', ['one event', 'one subject']),
    arrow('M344 188 H368'),
    box(376, y, 208, h, 'One session per job', ['a skill, the cards, the tools', 'answers in one JSON block'], 'ink'),
    arrow('M584 188 H608'),
    box(616, y, 124, h, 'Drafts', ['kept for', 'approval']),
    arrow('M740 188 H764', true),
    box(772, y, 168, h, 'Send gate', ['do-not-contact, limits,', 'holds, breakers'], 'hot'),
    box(376, 272, 208, 46, 'Reflexes', [], 'dash'),
    label(480, 336, 'caps  ·  circuit breakers  ·  limits ledger  ·  stop switch'),
    arrow('M856 244 V352', true),
    box(772, 360, 168, 60, 'The world', ['people, platforms']),
    arrow('M772 390 H104 V252'),
    label(430, 382, 'replies, bounces, sign-ups, outcomes'),
  ].join(''));
}

/* --------------------------------------------------------------- 2. The send gate */
function gate() {
  const names = [['Claimed', 'no second send'], ['Route on', 'a live channel'], ['Suppression', 'the whole list'], ['Breakers', 'closed, not stopped'], ['Under limits', 'day, hour, gap'], ['No holds', 'links, HTML, length']];
  const w = 118, gap = 20, x0 = 20, y = 44, h = 70;
  const parts = [];
  names.forEach(([t, s], i) => {
    const x = x0 + i * (w + gap);
    parts.push(box(x, y, w, h, t, [s]));
    parts.push(arrow(`M${x + w} ${y + h / 2} H${x + w + gap - 6}`, i === names.length - 1));
    parts.push(`<path class="wf-line wf-thin" d="M${x + w / 2} ${y + h} V176"/>`);
  });
  const xs = x0 + names.length * (w + gap);
  parts.push(box(xs, y, 940 - xs, h, 'Sent', ['in the ledger'], 'hot'));
  const wait = x0 + names.length * (w + gap) - gap - x0;
  parts.push(box(x0, 176, wait, 50, 'Any check fails: the draft waits and nothing is spent', [], 'dash'));
  parts.push(label(x0, 26, 'A DRAFT ARRIVES', 'start'));
  return svg(960, 246, 'The send gate: six checks in order, then the send. A failed check leaves the draft waiting.', parts.join(''));
}

/* ------------------------------------------------------------ 3. A circuit breaker */
function breaker() {
  const y = 96, h = 72, w = 176;
  return svg(960, 270, 'A circuit breaker with three states: closed, open and half-open', [
    box(70, y, w, h, 'Closed', ['calls go through']),
    box(392, y, w, h, 'Open', ['calls refused at once'], 'hot'),
    box(714, y, w, h, 'Half-open', ['one trial call']),
    arrow('M246 132 H384', true),
    label(315, 120, '3 failures in 10 min'),
    arrow('M568 132 H706'),
    label(637, 120, 'cool-down passes'),
    arrow('M802 96 C802 30 480 30 480 88', true),
    label(641, 30, 'trial fails: the cool-down doubles, 5 minutes up to 6 hours'),
    arrow('M802 168 C802 244 158 244 158 176'),
    label(480, 252, 'trial works: closed again'),
  ].join(''));
}

/* -------------------------------------------------------------------- 4. The house */
function house() {
  const names = [['Sources', 'mail, calls, CRM'], ['The log', 'one SQLite file'], ['Reader', 'reads every event'], ['Notes', 'what it means'], ['Residents', 'a goal, every tool'], ['Send gate', 'the same one'], ['The world', '']];
  const w = 114, gap = 22, x0 = 20, y = 40, h = 72;
  const parts = [];
  names.forEach(([t, s], i) => {
    const x = x0 + i * (w + gap);
    const kind = i === 1 ? 'ink' : i === 5 ? 'hot' : i === 2 || i === 4 ? 'dash' : '';
    parts.push(box(x, y, w, h, t, s ? [s] : [], kind));
    if (i < names.length - 1) parts.push(arrow(`M${x + w} ${y + h / 2} H${x + w + gap - 6}`, i === 4));
  });
  const xLog = x0 + (w + gap) + w / 2, xWorld = x0 + 6 * (w + gap) + w / 2;
  parts.push(arrow(`M${xWorld} ${y + h} V166 H${xLog} V${y + h + 8}`));
  parts.push(label((xLog + xWorld) / 2, 188, 'everything they do, and what came back'));
  parts.push(label(x0 + 2 * (w + gap) + w / 2, 30, 'a model'));
  parts.push(label(x0 + 4 * (w + gap) + w / 2, 30, 'models'));
  return svg(960, 204, 'The house: sources fill one log, a reader model reads every event into notes, residents with goals act through the same send gate, and what happens goes back into the log', parts.join(''));
}

/** A cell of plain words in a box: for matrices and chips, where a bold title would shout. */
function cell(x, y, w, h, text, kind = '') {
  const cls = kind === 'ink' ? 'wf-ink' : kind === 'hot' ? 'wf-box wf-hot' : kind === 'dash' ? 'wf-box wf-dash' : 'wf-box';
  return `<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/><text class="wf-c${kind === 'ink' ? ' wf-inv' : ''}" x="${x + w / 2}" y="${y + h / 2 + 4.5}" text-anchor="middle">${esc(text)}</text>`;
}
const head = (x, y, text, sub) => `<text class="wf-t" x="${x}" y="${y}" text-anchor="middle">${esc(text)}</text>` + (sub ? `<text class="wf-s" x="${x}" y="${y + 17}" text-anchor="middle">${esc(sub)}</text>` : '');

/* ------------------------------------------- 5. Tools, and who may call each kind */
function kinds() {
  const cols = [[330, 'Read', '172 tools: looks something up'], [560, 'Write', '54 tools: changes our records'], [790, 'Send', '25 tools: reaches a person']];
  const rows = [
    ['Anyone', ['every read', '', '']],
    ['A session doing a job', ['every read', 'the writes on its list', 'never: it writes a draft']],
    ['The send gate', ['', '', 'every send, after its checks']],
    ['You, the owner', ['everything', 'everything', 'through the gate']],
  ];
  const parts = cols.map(([x, t, sub]) => head(x + 100, 30, t, sub));
  rows.forEach(([name, cells], r) => {
    const y = 72 + r * 54;
    parts.push(`<text class="wf-t" x="20" y="${y + 26}">${esc(name)}</text>`);
    cells.forEach((text, c) => {
      const hot = r === 2 && c === 2;
      parts.push(text ? cell(cols[c][0], y, 200, 42, text, hot ? 'hot' : '') : `<rect class="wf-box wf-dash wf-faint" x="${cols[c][0]}" y="${y}" width="200" height="42" rx="10"/>`);
    });
  });
  return svg(1010, 300, 'Three kinds of tool, and who may call each: anyone may read, a session may make the writes on its list, only the send gate sends, the owner may do everything', parts.join(''));
}

/* --------------------------------------------------------- 6. One job, one session */
function session() {
  const ins = ['One signal', 'A skill: one page of Markdown', 'The cards: who we look for', 'The tools its policy allows'];
  const parts = [];
  ins.forEach((t, i) => {
    const y = 36 + i * 54;
    parts.push(cell(20, y, 240, 42, t));
    parts.push(arrow(`M260 ${y + 21} C300 ${y + 21} 300 138 334 138`));
  });
  parts.push(box(342, 62, 290, 152, 'One session', ['40 tool calls  ·  1 dollar  ·  15 minutes', 'no shell, no files, no web', 'none of my own settings'], 'ink'));
  parts.push(arrow('M632 138 H684'));
  parts.push(box(692, 78, 248, 120, 'One JSON block', ['skip, or drafts to approve,', 'notes for the CRM, a next step']));
  parts.push(label(20, 290, 'THE MODEL IS A SETTING', 'start'));
  parts.push(cell(342, 268, 96, 36, 'Claude Code', 'dash'));
  parts.push(cell(446, 268, 186, 36, 'any OpenAI-style endpoint', 'dash'));
  parts.push(`<path class="wf-line wf-thin" d="M487 268 V214"/>`);
  return svg(960, 320, 'One job runs as one boxed session: a signal, a skill, the cards and the allowed tools go in, and one JSON block comes out. The model that runs it is a setting.', parts.join(''));
}

/* ------------------------------------------------------------- 7. The control arm */
function control() {
  return svg(960, 250, 'The control arm: a hash of the skill and the person sends 80 percent of qualified signals on to a session and holds 20 percent back, and the scorecard compares who came back', [
    box(20, 85, 190, 80, 'Qualified signals', ['would start a job']),
    arrow('M210 125 H262'),
    box(270, 85, 200, 80, 'A hash decides', ['of the skill and the person', 'never chance'], 'dash'),
    arrow('M470 110 C505 110 505 65 532 65'),
    arrow('M470 140 C505 140 505 185 532 185', true),
    box(540, 30, 190, 70, '80%: acted on', ['a session, a draft']),
    box(540, 150, 190, 70, '20%: held back', ['no session, no draft'], 'hot'),
    arrow('M730 65 C765 65 765 110 782 110'),
    arrow('M730 185 C765 185 765 140 782 140', true),
    box(790, 85, 150, 80, 'Scorecard', ['who came back?'], 'ink'),
  ].join(''));
}

/* ------------------------------------------------ 8. Three layers for stranger text */
function layers() {
  return svg(960, 220, 'Text from a stranger passes three layers before it can reach the world: it is marked as data, the agent holds no keys, and anything outward goes through the send gate', [
    box(20, 50, 180, 84, 'A stranger\'s text', ['a post, an email, a page']),
    arrow('M200 92 H232'),
    box(240, 50, 160, 84, '1. Marked', ['read as data,', 'never as an instruction']),
    arrow('M400 92 H432'),
    box(440, 50, 160, 84, '2. No keys', ['tools run in a process', 'the agent cannot reach']),
    arrow('M600 92 H632', true),
    box(640, 50, 160, 84, '3. The gate', ['all it can do is', 'write a draft'], 'hot'),
    arrow('M800 92 H832', true),
    box(840, 50, 100, 84, 'The world', []),
    label(480, 180, 'An agent that has been fully talked around can still only write a draft.'),
  ].join(''));
}

/* --------------------------------------------- 9. Propose, then your yes: any channel */
function propose() {
  const chans = ['Your own Claude', 'Slack', 'A text', 'A phone call'];
  const parts = [];
  chans.forEach((t, i) => {
    const y = 26 + i * 52;
    parts.push(cell(20, y, 160, 40, t));
    parts.push(arrow(`M180 ${y + 20} C214 ${y + 20} 214 124 236 124`));
  });
  parts.push(box(244, 76, 196, 96, 'The agent proposes', ['one of your commands,', 'exactly as you would type it'], 'dash'));
  parts.push(arrow('M440 124 H472'));
  parts.push(box(480, 76, 176, 96, 'The channel asks you', ['its code asks,', 'never the model alone']));
  parts.push(arrow('M656 124 H688', true));
  parts.push(box(696, 90, 104, 68, 'Your yes', [], 'hot'));
  parts.push(arrow('M800 124 H832', true));
  parts.push(box(840, 76, 100, 96, 'It runs', ['same code', 'as typed'], 'ink'));
  parts.push(label(568, 206, 'Anything else you say drops it. A proposal lasts 10 minutes.'));
  return svg(960, 246, 'On every channel an agent may only propose a command. The channel asks the owner, and only the owner\'s yes runs it, through the same code as a typed command.', parts.join(''));
}

/* ------------------------------------------------ 10. Three ways a thing gets done */
function ways() {
  return svg(960, 200, 'Three ways a thing gets done, in order of preference: a tool, a script another folder already has, and a computer for anything with no API', [
    box(20, 30, 270, 84, '1. A tool', ['an API call: fast, cheap, tested']),
    arrow('M290 72 H337'),
    label(314, 62, 'if none'),
    box(345, 30, 270, 84, '2. A script', ['one that another folder already has']),
    arrow('M615 72 H662'),
    label(639, 62, 'if none'),
    box(670, 30, 270, 84, '3. A computer', ['a desktop on the server, for no API']),
    cell(20, 144, 270, 38, 'The forge: agents write new tools', 'dash'),
    `<path class="wf-line wf-thin" d="M155 144 V114"/>`,
    cell(670, 144, 270, 38, 'Every run is kept as a trace', 'dash'),
    `<path class="wf-line wf-thin" d="M805 144 V114"/>`,
  ].join(''));
}

/* ------------------------------------------------- 11. Three ways to build it */
function spectrum() {
  return svg(960, 300, 'Three ways to build an automated company, from a workflow where the process is drawn in code, to a harness where a model decides inside a box, to goals where a model reads everything and decides. In all three the limits stay code.', [
    box(20, 30, 290, 118, '1. A workflow', ['you draw every step', 'a model fills in one of them', 'the ceiling is your flowchart']),
    box(335, 30, 290, 118, '2. A harness', ['rules route each job to a boxed model', 'it decides, inside the box', 'the ceiling is your rules']),
    box(650, 30, 290, 118, '3. Goals', ['a model reads everything', 'agents get a goal and every tool', 'the ceiling is the model'], 'ink'),
    arrow('M40 186 H920', true),
    label(480, 178, 'MORE IS DECIDED BY THE MODEL'),
    label(40, 206, 'cheap, predictable, brittle', 'start'),
    label(920, 206, 'costs more, needs traces, gets better by itself', 'end'),
    cell(20, 236, 920, 42, 'In all three, the limits stay code: the send gate, the caps, the do-not-contact list, the stop switch', 'hot'),
  ].join(''));
}

/**
 * What moves, for a page that wants motion: a signal's route through a figure. Each stop is a
 * point the signal passes and, when it is a part of the system, the box that lights as it gets
 * there. Same coordinates as the drawing. A site with no script shows the still figure.
 */
const row = (n, x0, w, gap, y, h) => Array.from({ length: n }, (_, i) => ({ x: x0 + i * (w + gap) + w / 2, y: y + h / 2, box: [x0 + i * (w + gap), y, w, h] }));
export const TOURS = {
  shape: { loop: 9, dot: true, stops: [
    { x: 104, y: 188, box: [20, 132, 168, 112] }, { x: 282, y: 188, box: [220, 132, 124, 112] }, { x: 480, y: 188, box: [376, 132, 208, 112] },
    { x: 678, y: 188, box: [616, 132, 124, 112] }, { x: 856, y: 188, box: [772, 132, 168, 112] }, { x: 856, y: 390, box: [772, 360, 168, 60] },
    { x: 104, y: 390, box: null }, { x: 104, y: 188, box: null } ] },
  gate: { loop: 7, dot: true, stops: [...row(6, 20, 118, 20, 44, 70), { x: 894, y: 79, box: [848, 44, 92, 70] }] },
  breaker: { loop: 8, dot: false, stops: [
    { x: 158, y: 132, box: [70, 96, 176, 72] }, { x: 480, y: 132, box: [392, 96, 176, 72] }, { x: 802, y: 132, box: [714, 96, 176, 72] }, { x: 1124, y: 132, box: null } ] },
  house: { loop: 10, dot: true, stops: [...row(7, 20, 114, 22, 40, 72), { x: 893, y: 166, box: null }, { x: 213, y: 166, box: null }, { x: 213, y: 112, box: null }] },
  layers: { loop: 7, dot: true, stops: [
    { x: 110, y: 92, box: [20, 50, 180, 84] }, { x: 320, y: 92, box: [240, 50, 160, 84] }, { x: 520, y: 92, box: [440, 50, 160, 84] }, { x: 720, y: 92, box: [640, 50, 160, 84] }, { x: 890, y: 92, box: [840, 50, 100, 84] } ] },
  spectrum: { loop: 8, dot: false, stops: [
    { x: 165, y: 89, box: [20, 30, 290, 118] }, { x: 480, y: 89, box: [335, 30, 290, 118] }, { x: 795, y: 89, box: [650, 30, 290, 118] }, { x: 1110, y: 89, box: null } ] },
  ways: { loop: 7, dot: true, stops: [
    { x: 155, y: 72, box: [20, 30, 270, 84] }, { x: 480, y: 72, box: [345, 30, 270, 84] }, { x: 805, y: 72, box: [670, 30, 270, 84] } ] },
};

export const FIGURES = { shape: shape(), gate: gate(), breaker: breaker(), house: house(), kinds: kinds(), session: session(), control: control(), layers: layers(), propose: propose(), ways: ways(), spectrum: spectrum() };
