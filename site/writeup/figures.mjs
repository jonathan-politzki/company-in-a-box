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

/* ------------------------------------------------------ 12. The whole company, one map */
// The map from the essay, drawn still: what the company hears on the left, the brain in the middle,
// what it does on the right, how a person reaches it above and what it remembers below. A part with
// a logo shows that company's own mark (served by jeantechnologies.com, where the essay's map lives);
// a part of our own gets an open circle.
const LOGO = (n) => `https://www.jeantechnologies.com/logos/stack/${n}.png`;
const MAP = {
  touch: { name: 'Touchpoints', box: [200, 14, 560, 118], cols: 7, cell: 76, top: 62, parts: [['Chat', 'anthropic'], ['Text'], ['Call'], ['Slack', 'slack'], ['Claude Code'], ['Daily email'], ['Linear', 'linear']] },
  ears: { name: 'Ears', box: [16, 148, 264, 340], cols: 4, cell: 62, top: 200, gap: 72, parts: [['The product'], ['PostHog', 'posthog'], ['Search queries', 'google'], ['AI assistants'], ['LinkedIn', 'linkedin'], ['X', 'x'], ['Communities'], ['Reviews'], ['Crustdata', 'crustdata'], ['Apollo', 'apollo'], ['Exa', 'exa'], ['Cal.com', 'calcom'], ['GitHub', 'github'], ['arXiv', 'arxiv'], ['My mailbox']] },
  brain: { name: 'The brain', box: [314, 148, 332, 340], ink: true, chips: [['Goals', 'what each agent aims at'], ['Skills', 'what it has been taught'], ['Models', 'rented, and swappable'], ['Limits', 'what it cannot cross']] },
  arms: { name: 'Arms', box: [680, 148, 264, 340], cols: 4, cell: 62, top: 200, gap: 92, parts: [['Instantly', 'instantly'], ['Mail drafts'], ['X', 'x'], ['LinkedIn', 'linkedin'], ['Google Ads', 'google'], ['ChatGPT ads', 'openai'], ['Linear', 'linear'], ['Coding agents'], ['Calls and texts'], ['Slack', 'slack'], ['Our own product'], ['A computer', null, 'hot']] },
  memory: { name: 'Memory', box: [160, 504, 640, 104], cols: 8, cell: 78, top: 552, parts: [['Signals'], ['Waiting'], ['Conversation'], ['The record'], ['Knowledge'], ['The ledger'], ['Dossiers'], ['Market map']] },
};
function wrap2(name) {
  if (name.length <= 11 || !name.includes(' ')) return [name];
  const words = name.split(' '); let best = 1, diff = 1e9;
  for (let i = 1; i < words.length; i++) { const d = Math.abs(words.slice(0, i).join(' ').length - words.slice(i).join(' ').length); if (d < diff) { diff = d; best = i; } }
  return [words.slice(0, best).join(' '), words.slice(best).join(' ')];
}
function map() {
  const out = [];
  // What joins the parts: ears to brain, brain to arms, touchpoints and memory to the brain.
  out.push(arrow('M280 318 H306'), arrow('M646 318 H672', true), `<path class="wf-line" d="M480 132 V148"/>`, `<path class="wf-line" d="M480 488 V504"/>`);
  for (const g of Object.values(MAP)) {
    const [x, y, w, h] = g.box, inv = g.ink ? ' wf-inv' : '';
    out.push(`<rect class="${g.ink ? 'wf-ink' : 'wf-box'}" x="${x}" y="${y}" width="${w}" height="${h}" rx="16"/>`);
    out.push(`<text class="wf-t${inv}" x="${x + 18}" y="${y + 28}">${esc(g.name)}</text>`);
    // The brain's parts are ideas, not connections: named in words, not tiles.
    (g.chips || []).forEach(([t, sub], i) => {
      const cy = y + 86 + i * 62;
      out.push(`<rect class="wf-tile wf-tile-inv" x="${x + 22}" y="${cy - 22}" width="${w - 44}" height="46" rx="12"/>`);
      out.push(`<text class="wf-t wf-inv" x="${x + 40}" y="${cy + 6}">${esc(t)}</text><text class="wf-s wf-inv" x="${x + w - 40}" y="${cy + 5.5}" text-anchor="end">${esc(sub)}</text>`);
    });
    if (!g.parts) continue;
    const x0 = x + (w - g.cols * g.cell) / 2;
    g.parts.forEach(([name, logo, kind], i) => {
      const row = Math.floor(i / g.cols), inRow = Math.min(g.cols, g.parts.length - row * g.cols);
      const cx = x0 + (g.cols - inRow) * g.cell / 2 + (i % g.cols) * g.cell + g.cell / 2, cy = g.top + row * (g.gap || 0);
      out.push(`<rect class="wf-tile${g.ink ? ' wf-tile-inv' : ''}${kind === 'hot' ? ' wf-hot' : ''}" x="${cx - 18}" y="${cy - 18}" width="36" height="36" rx="10"/>`);
      out.push(logo ? `<image href="${LOGO(logo)}" x="${cx - 12}" y="${cy - 12}" width="24" height="24" clip-path="inset(0 round 6px)"/>` : `<circle class="wf-own${g.ink ? ' wf-own-inv' : ''}${kind === 'hot' ? ' wf-own-hot' : ''}" cx="${cx}" cy="${cy}" r="6"/>`);
      wrap2(name).forEach((line, k) => out.push(`<text class="wf-x${inv}" x="${cx}" y="${cy + 31 + k * 11.5}" text-anchor="middle">${esc(line)}</text>`));
    });
  }
  return svg(960, 622, 'The company on one map: touchpoints above, the ears on the left with what the company hears, the brain in the middle, the arms on the right with what it does, including a computer for anything with no API, and memory below', out.join(''));
}

/* ------------------------------------------------- 14. The whole system, in detail */
// The essay's map opened up: every connection by name, what is inside the brain (the harness built
// first and the goals being built), the gate step by step, the hands with a computer among them,
// what is remembered and what stops it. One drawing, 1400 wide. The sections after it show parts of
// this same drawing larger (crop(), below), so a reader learns one picture, not ten.
const MARK = (n) => `logos/stack/${n}`;
const SYS = { w: 1400, h: 1148 };
function system(view = null, title = null) {
  const o = [];
  const k = (x, y, t, inv) => o.push(`<text class="wf-k${inv ? ' wf-inv' : ''}" x="${x}" y="${y}">${esc(t)}</text>`);
  const t = (x, y, text, cls = 'wf-t', anchor = 'start') => o.push(`<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${esc(text)}</text>`);
  const panel = (x, y, w, h, cls = 'wf-box') => o.push(`<rect class="${cls}" x="${x}" y="${y}" width="${w}" height="${h}" rx="18"/>`);
  /** A part: its mark on a white tile (or an open circle for something of our own) and its name under it. */
  const chip = (cx, cy, name, mark, inv) => {
    o.push(mark
      ? `<rect class="wf-mark" x="${cx - 15}" y="${cy - 15}" width="30" height="30" rx="8"/><image href="${MARK(mark)}" x="${cx - 10}" y="${cy - 10}" width="20" height="20"/>`
      : `<rect class="wf-tile${inv ? ' wf-tile-inv' : ''}" x="${cx - 15}" y="${cy - 15}" width="30" height="30" rx="8"/><circle class="wf-own${inv ? ' wf-own-inv' : ''}" cx="${cx}" cy="${cy}" r="5"/>`);
    wrap2(name).forEach((line, i) => o.push(`<text class="wf-x${inv ? ' wf-inv' : ''}" x="${cx}" y="${cy + 28 + i * 11.5}" text-anchor="middle">${esc(line)}</text>`));
  };
  /** A titled group of parts in a grid. Returns the y where the next group starts. */
  const cluster = (x, y, w, cols, title, items) => {
    k(x + 8, y, title);
    const cell = w / cols;
    items.forEach(([name, mark], i) => chip(x + (i % cols) * cell + cell / 2, y + 30 + Math.floor(i / cols) * 58, name, mark));
    return y + 26 + Math.ceil(items.length / cols) * 58 + 8;
  };
  /** A named idea inside the brain: a title and one line under it. */
  const idea = (x, y, w, h, title, sub) => {
    o.push(`<rect class="wf-tile wf-tile-inv" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>`);
    t(x + w / 2, y + (sub ? h / 2 - 2 : h / 2 + 4.5), title, 'wf-c wf-inv wf-b', 'middle');
    if (sub) t(x + w / 2, y + h / 2 + 13, sub, 'wf-x wf-inv', 'middle');
  };

  /* You */
  panel(20, 20, 1360, 122);
  t(40, 50, 'You'); t(40, 68, 'how I reach it, and how it reaches me', 'wf-s');
  [['Claude, over MCP', 'claude.svg'], ['Slack', 'slack.png'], ['Text'], ['Live call'], ['Daily email', 'resend.svg'], ['Agent tree'], ['Approvals'], ['Live desktops'], ['Claude Code', 'anthropic.png'], ['Linear', 'linear.png']]
    .forEach(([n, m], i) => chip(330 + i * 98, 72, n, m));
  t(1360, 50, 'On every channel an agent only proposes. My yes runs it.', 'wf-s', 'end');

  /* Senses */
  panel(20, 158, 330, 762);
  t(40, 188, 'Senses'); t(40, 206, '39 kinds of event  ·  90 jobs on a clock', 'wf-s');
  let y = 236;
  y = cluster(30, y, 310, 5, 'PRODUCT', [['Sign-ups'], ['Studies'], ['Stripe', 'stripe.svg'], ['PostHog', 'posthog.png']]);
  y = cluster(30, y, 310, 5, 'MARKET', [['LinkedIn', 'linkedin.png'], ['X', 'x.png'], ['Reddit', 'reddit.svg'], ['Hacker News', 'ycombinator.svg'], ['Bluesky', 'bluesky.svg'], ['YouTube', 'youtube.svg'], ['Instagram', 'instagram.svg'], ['TikTok', 'tiktok.svg'], ['Reviews', 'g2.svg'], ['Job posts', 'indeed.svg']]);
  y = cluster(30, y, 310, 5, 'BUYERS', [['Crustdata', 'crustdata.png'], ['Apollo', 'apollo.png'], ['Exa', 'exa.png'], ['Booked calls', 'calcom.png'], ['Site visitors']]);
  y = cluster(30, y, 310, 5, 'MY OWN RECORD', [['Gmail', 'gmail.svg'], ['Calendar', 'googlecalendar.svg'], ['Call notes'], ['CRM']]);
  y = cluster(30, y, 310, 5, 'SEARCH AND RESEARCH', [['Search Console', 'googlesearchconsole.svg'], ['AI answers', 'perplexity.svg'], ['arXiv', 'arxiv.png'], ['GitHub', 'github.png']]);
  y = cluster(30, y, 310, 5, 'WHEN SOMETHING BREAKS', [['GitHub', 'github.png'], ['Vercel', 'vercel.svg'], ['Google Cloud', 'googlecloud.svg']]);

  /* The brain */
  panel(366, 158, 560, 762, 'wf-ink');
  t(386, 188, 'Brain', 'wf-t wf-inv'); t(386, 206, 'what decides', 'wf-s wf-inv');
  // built first
  o.push(`<rect class="wf-lane" x="386" y="224" width="520" height="150" rx="14"/>`);
  k(402, 246, 'BUILT FIRST: A HARNESS', true);
  [['Router', '39 events, 58 skills'], ['Control arm', '20% held back'], ['One session a job', '40 calls, 1 dollar'], ['One answer', 'drafts and notes']].forEach(([a, b], i) => idea(402 + i * 124, 260, 116, 58, a, b));
  t(402, 348, 'Every new kind of work is new code. The ceiling is my rules.', 'wf-x wf-inv');
  // being built
  o.push(`<rect class="wf-lane wf-lane-hot" x="386" y="390" width="520" height="252" rx="14"/>`);
  k(402, 412, 'BEING BUILT: GOALS', true);
  [['Log', 'every event, whole'], ['Reader', 'a cheap model reads it all'], ['Notes', 'what each thing means']].forEach(([a, b], i) => idea(402 + i * 166, 426, 158, 58, a, b));
  k(402, 510, 'RESIDENTS: ONE GOAL FILE EACH, AND EVERY TOOL', true);
  ['replies', 'convert', 'outcomes', 'conversations', 'explore', 'what works'].forEach((g, i) => idea(402 + i * 81.6, 522, 76, 34, g));
  t(402, 582, 'Subagents, web search, a shell in a container, no call cap. Never holds a key.', 'wf-x wf-inv');
  t(402, 600, 'One resident reads the traces and rewrites the instructions.', 'wf-x wf-inv');
  t(402, 624, 'A better model makes all of it better. The ceiling is the model.', 'wf-x wf-inv');
  // shared
  k(402, 676, 'WHAT BOTH DRAW ON', true);
  [['Skills', '58 pages'], ['Cards', 'who we sell to'], ['Playbooks', 'saved routines'], ['Forge', 'tools written live'], ['Agent bus', 'agents ask agents']].forEach(([a, b], i) => idea(402 + i * 100, 688, 92, 56, a, b));
  k(402, 784, 'MODELS: RENTED. ONE SETTING, PER SKILL', true);
  [['Claude Code', 'anthropic.png'], ['Any OpenAI-style endpoint', 'openai.png'], ['Gemini, as fallback', 'googlegemini.svg'], ['Speech and video', 'google.png']].forEach(([n, m], i) => chip(462 + i * 122, 826, n, m, true));

  /* The gate */
  panel(942, 158, 128, 762, 'wf-box wf-hot');
  t(958, 188, 'Gate'); t(958, 206, 'one function', 'wf-s');
  ['Claimed', 'Route on', 'Do-not-contact', 'Breakers closed', 'Under limits', 'No holds', 'My approval'].forEach((step, i) => {
    o.push(cell(954, 226 + i * 56, 104, 40, step));
    o.push(`<path class="wf-line wf-thin" d="M1006 ${266 + i * 56} V${282 + i * 56}"/>`);
  });
  o.push(cell(954, 618, 104, 40, 'Sent, logged', 'ink'));
  k(958, 700, 'APPROVAL'); t(958, 717, 'all, then new,', 'wf-x'); t(958, 730, 'then none', 'wf-x');
  k(958, 760, 'LIMITS'); t(958, 777, 'email: 20 a day', 'wf-x'); t(958, 790, 'forms: 100 a day', 'wf-x'); t(958, 803, 'per hour, and a gap', 'wf-x');
  k(958, 833, 'ELSE'); t(958, 850, 'the draft waits,', 'wf-x'); t(958, 863, 'nothing is spent', 'wf-x');

  /* Hands */
  panel(1086, 158, 294, 762);
  t(1106, 188, 'Hands'); t(1106, 206, '251 tools: 172 read, 54 write, 25 send', 'wf-s');
  y = 236;
  y = cluster(1097, y, 272, 4, 'WRITE TO PEOPLE', [['Gmail', 'gmail.svg'], ['Instantly', 'instantly.png'], ['LinkedIn', 'linkedin.png'], ['Calls and texts']]);
  y = cluster(1097, y, 272, 4, 'PUBLISH', [['X', 'x.png'], ['LinkedIn', 'linkedin.png'], ['YouTube', 'youtube.svg'], ['Instagram', 'instagram.svg'], ['TikTok', 'tiktok.svg'], ['Substack', 'substack.svg'], ['Buffer', 'buffer.svg'], ['Slack', 'slack.png']]);
  y = cluster(1097, y, 272, 4, 'ADVERTISE', [['Google Ads', 'googleads.svg'], ['LinkedIn ads', 'linkedin.png'], ['ChatGPT ads', 'openai.png'], ['TikTok ads', 'tiktok.svg']]);
  y = cluster(1097, y, 272, 4, 'BUILD', [['Linear', 'linear.png'], ['Coding agents'], ['Pull requests', 'github.png'], ['Deploys', 'vercel.svg']]);
  // a computer
  o.push(`<rect class="wf-box wf-hot" x="1098" y="672" width="270" height="238" rx="14"/>`);
  k(1112, 694, 'COMPUTER: ANYTHING WITH NO API');
  o.push(`<rect class="wf-box wf-screen" x="1112" y="704" width="118" height="66" rx="8"/><path class="wf-line wf-thin2" d="M1112 716 H1230"/><rect class="wf-head2" x="1122" y="725" width="50" height="6" rx="3"/><rect class="wf-type" x="1122" y="738" width="80" height="6" rx="3"/><rect class="wf-type" x="1122" y="750" width="60" height="6" rx="3"/><path class="wf-cursor" transform="translate(1196 748) scale(.8)" d="M0 0 V17 L4.6 12.8 L7.8 20 L10.6 18.8 L7.5 11.8 H13.6 Z"/>`);
  ['a real desktop', 'on the server:', 'a real browser', 'on a real screen'].forEach((line, i) => t(1244, 720 + i * 14, line, 'wf-x'));
  ['Signed in once, by me, and kept', 'A screenshot in, one action out', 'I can watch live and take the mouse', 'Every step is kept as a trace', 'It still stops at the gate', 'Ten at once: in progress'].forEach((line, i) => {
    o.push(`<circle class="wf-own" cx="1118" cy="${790 + i * 20.5}" r="3"/>`); t(1130, 794 + i * 20.5, line, 'wf-c');
  });

  /* Memory */
  panel(20, 936, 1360, 112);
  t(40, 966, 'Memory'); t(40, 984, 'what it keeps', 'wf-s');
  ['People and companies', 'Every conversation', 'Signals', 'Drafts waiting', 'Ledger', 'Posts in the space', 'Dossiers', 'Knowledge', 'Market map', 'Target accounts', 'Investor map', 'Traces', 'Facts, hourly', 'Weekly scorecard']
    .forEach((n, i) => chip(206 + i * 86, 982, n));

  /* Reflexes */
  o.push(`<rect class="wf-box wf-dash" x="20" y="1064" width="1360" height="64" rx="18"/>`);
  t(40, 1101, 'Reflexes');
  let rx = 150;
  ['a circuit breaker on every service', 'a limits ledger for every channel', 'a dollar budget per job and per day', 'one stop switch', 'dry run by default', 'a server of its own'].forEach((text) => {
    const w = text.length * 6.5 + 26; o.push(cell(rx, 1078, w, 36, text)); rx += w + 10;
  });

  /* What joins them */
  o.push(arrow('M350 540 H360'), arrow('M926 540 H936'), arrow('M1070 540 H1080', true), `<path class="wf-line" d="M646 142 V158"/>`, `<path class="wf-line" d="M646 920 V936"/>`);

  // A view of part of the drawing is a whole copy through a smaller window: a <use> of the first
  // copy rendered unstyled and unclipped in Safari, so each view carries its own drawing.
  const label = title || 'The whole system in detail: the ways the owner reaches it on top, the senses with every source on the left, the brain in the middle with the harness built first and the goals being built, the gate with its seven checks, the hands on the right with a computer for anything with no API, memory below and the reflexes under everything';
  return `<svg class="wf wf-sys${view ? ' wf-crop' : ''}" viewBox="${view || `0 0 ${SYS.w} ${SYS.h}`}" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg" overflow="hidden">${defs}<g>${o.join('')}</g></svg>`;
}
const crop = (x, y, w, h, title) => system(`${x} ${y} ${w} ${h}`, title);

/* ------------------------------------------------------- 15. Where to start: four steps */
function ladder() {
  const steps = [['1. Read', ['everything in one place', 'that agents can read']], ['2. Read and write', ['agents can change it,', 'not only look at it']], ['3. Run of the house', ['agents go anywhere in it,', 'with goals and not steps']], ['4. Self-improve', ['it rewrites its own', 'instructions']]];
  const o = [];
  steps.forEach(([title, subs], i) => {
    const x = 20 + i * 236, y = 168 - i * 44;
    o.push(box(x, y, 212, 84, title, subs, i === 3 ? 'hot' : ''));
    if (i < 3) o.push(arrow(`M${x + 212} ${y + 30} C${x + 228} ${y + 30} ${x + 224} ${y - 2} ${x + 236} ${y - 2}`, i === 2));
  });
  o.push(label(20, 286, 'MOST COMPANIES ARE HERE', 'start'), label(940, 30, 'THE LAST STEP, NOT THE FIRST', 'end'));
  return svg(960, 300, 'Four steps to a company agents can run: read, read and write, run of the house, self-improve', o.join(''));
}

/* ------------------------------------- 16. Company on the left, market on the right */
function market() {
  const o = [];
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // left: the company
  o.push(`<rect class="wf-ink" x="20" y="34" width="160" height="400" rx="16"/>`, `<text class="wf-t wf-inv" x="36" y="64">Company</text>`, `<text class="wf-s wf-inv" x="36" y="82">we can build anything</text>`);
  ['Product', 'Code', 'Data', 'Finances', 'Brain'].forEach((n, i) => {
    o.push(`<rect class="wf-tile wf-tile-inv" x="36" y="${104 + i * 62}" width="128" height="46" rx="10"/>`, `<text class="wf-c wf-inv wf-b" x="100" y="${132 + i * 62}" text-anchor="middle">${n}</text>`);
  });
  // middle: the bridge
  o.push(`<text class="wf-t" x="325" y="58" text-anchor="middle">Bridge</text>`, `<text class="wf-s" x="325" y="76" text-anchor="middle">the hard part</text>`);
  o.push(`<text class="wf-k" x="198" y="106">TODAY</text>`);
  ['Outbound, written for one person', 'Advertising', 'Content and social', 'Conferences', 'A call with me'].forEach((n, i) => o.push(cell(196, 114 + i * 40, 258, 32, n)));
  o.push(`<text class="wf-k" x="198" y="340">NEXT: AGENTS ON THE BRIDGE</text>`);
  o.push(cell(196, 348, 258, 34, 'Self-serve, inside their own Claude', 'hot'), cell(196, 390, 258, 34, 'An agent that walks them through it', 'hot'));
  o.push(arrow('M180 234 H190'), arrow('M454 234 H464', true));
  // right: the market, read from the far edge inward: every company, the ones that would buy, the people inside
  o.push(`<rect class="wf-box" x="470" y="34" width="470" height="400" rx="16"/>`, `<text class="wf-t" x="488" y="64">Market</text>`, `<text class="wf-s" x="488" y="82">every company, every person, and how each company is organized</text>`);
  // every company, by size
  o.push(`<text class="wf-k" x="792" y="110">EVERY COMPANY</text>`);
  ['Fortune 500', 'Mid-market', 'Small and new'].forEach((name, b) => {
    const y = 120 + b * 98;
    o.push(`<rect class="wf-box wf-dash wf-faint" x="790" y="${y}" width="134" height="88" rx="10"/>`, `<text class="wf-x" x="800" y="${y + 16}">${name}</text>`);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 8; c++) o.push(`<circle class="wf-co wf-co-${rnd() < 0.22 ? 'mid' : 'all'}" cx="${803 + c * 15.4}" cy="${y + 32 + r * 14}" r="2.8"/>`);
  });
  // the ones that would buy
  o.push(`<text class="wf-k" x="644" y="110">WOULD BUY</text>`);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 5; c++) {
    const v = rnd();
    o.push(`<rect class="wf-co wf-co-${v < 0.2 ? 'hot' : 'mid'}" x="${646 + c * 23}" y="${124 + r * 23}" width="15" height="15" rx="4"/>`);
  }
  o.push(`<text class="wf-x" x="644" y="328">scored, with the reasons,</text>`, `<text class="wf-x" x="644" y="341">and what they buy today</text>`);
  // inside one company: the few people who decide
  o.push(`<text class="wf-k" x="488" y="110">THE PEOPLE TO REACH</text>`);
  const top = [554, 146], mid = [510, 554, 598], low = [499, 521, 543, 565, 587, 609];
  mid.forEach((x) => o.push(`<path class="wf-line wf-thin2" d="M${top[0]} ${top[1]} L${x} 196"/>`));
  low.forEach((x, i) => o.push(`<path class="wf-line wf-thin2" d="M${mid[Math.floor(i / 2)]} 196 L${x} 246"/>`));
  o.push(`<circle class="wf-co wf-co-mid" cx="${top[0]}" cy="${top[1]}" r="8"/>`);
  mid.forEach((x, i) => o.push(`<circle class="wf-co wf-co-${i === 1 ? 'hot' : 'mid'}" cx="${x}" cy="196" r="7"/>`));
  low.forEach((x, i) => o.push(`<circle class="wf-co wf-co-${i === 2 || i === 5 ? 'hot' : 'all'}" cx="${x}" cy="246" r="6"/>`));
  o.push(`<text class="wf-x" x="488" y="282">inside each one, the few</text>`, `<text class="wf-x" x="488" y="295">people who decide, and</text>`, `<text class="wf-x" x="488" y="308">what each has said in public</text>`);
  o.push(arrow('M786 230 H776'), arrow('M638 230 H628', true));
  o.push(`<text class="wf-s" x="488" y="416">About 950 companies mapped in our market so far.</text>`);
  return svg(960, 454, 'A map: the company on the left, the bridge in the middle, and the market on the right, read from the far edge inward: every company grouped by size, the ones that would buy, and inside one company the few people to reach. The bridge is outbound, advertising, content, conferences and calls today, and agents next.', o.join(''));
}

/* ------------------------------------------------- 17. One job handed to an agent */
function handoff() {
  const steps = [['Week 1', ['I do the job myself', 'every step goes in a log']], ['Hand off', ['an agent takes it over', 'I check in every day']], ['Weekly', ['it runs by itself', 'I check in once a week']], ['Monthly', ['about once a month', 'it keeps improving']]];
  const o = [];
  steps.forEach(([title, subs], i) => {
    const x = 20 + i * 236;
    o.push(box(x, 30, 212, 86, title, subs, i === 3 ? 'hot' : i === 0 ? 'ink' : ''));
    if (i < 3) o.push(arrow(`M${x + 212} 73 H${x + 230}`, i === 2));
  });
  o.push(`<text class="wf-k" x="20" y="162">THEN MORE OF THEM</text>`);
  const dots = (x0, y0, cols, n) => Array.from({ length: n }, (_, i) => `<circle class="wf-co wf-co-hot" cx="${x0 + (i % cols) * 14}" cy="${y0 + Math.floor(i / cols) * 14}" r="4"/>`).join('');
  o.push(dots(28, 190, 1, 1), label(20, 262, 'one agent', 'start'));
  o.push(dots(256, 183, 3, 6), label(250, 262, 'a department', 'start'));
  o.push(dots(492, 176, 10, 30), label(486, 262, 'tens', 'start'));
  o.push(dots(728, 176, 15, 60), label(722, 262, 'hundreds', 'start'));
  return svg(960, 280, 'One job handed to an agent: the owner does it for a week while a log records every step, an agent takes it over with a daily check-in, then weekly, then monthly; then the same with a department, tens and hundreds of agents', o.join(''));
}

/* ------------------------------------------- 18. A company as a unit: many, and the few kept */
function units() {
  const o = [];
  o.push(box(20, 96, 190, 96, 'One company', ['mostly automated'], 'ink'));
  o.push(arrow('M210 144 H252'));
  let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let r = 0; r < 6; r++) for (let c = 0; c < 16; c++) {
    const kept = rnd() < 0.09;
    o.push(`<rect class="wf-unit${kept ? ' wf-unit-kept' : ''}" x="${262 + c * 42}" y="${30 + r * 38}" width="32" height="28" rx="7"/>`);
  }
  o.push(`<rect class="wf-unit" x="262" y="268" width="18" height="16" rx="4"/>`, label(288, 281, 'an idea, run as its own small company: shut down by default', 'start'));
  o.push(`<rect class="wf-unit wf-unit-kept" x="640" y="268" width="18" height="16" rx="4"/>`, label(666, 281, 'kept: it found real demand', 'start'));
  return svg(960, 300, 'A company as a unit: one mostly automated company becomes many small ones, each running one idea. Most are shut down by default and the few that find real demand are kept.', o.join(''));
}

/* ------------------------------------- 19. Inside the brain: from a trigger to an agent */
function flow() {
  const o = [];
  [['An event', ['a sign-up, a reply, an error']], ['The clock', ['90 jobs on a schedule']], ['Me', ['I ask, on any channel']]].forEach(([t, subs], i) => {
    const y = 34 + i * 104;
    o.push(box(20, y, 176, 84, t, subs));
    o.push(arrow(`M196 ${y + 42} C216 ${y + 42} 212 180 232 180`));
  });
  o.push(box(240, 126, 164, 108, 'Router', ['which skill is this?', '39 events, 58 skills']));
  o.push(arrow('M404 180 H430'));
  o.push(box(438, 126, 164, 108, 'A cheap check', ['do we sell to them?', 'if not: dropped, free'], 'dash'));
  o.push(arrow('M602 180 H628', true));
  // the agent, and what it is handed
  o.push(`<rect class="wf-ink" x="636" y="34" width="304" height="292" rx="16"/>`, `<text class="wf-t wf-inv" x="654" y="64">One agent, for this one job</text>`, `<text class="wf-s wf-inv" x="654" y="82">it starts fresh and ends when the job does</text>`);
  [['Skill', 'the instructions for this kind of job'], ['Cards', 'who we sell to'], ['Tools', 'what it is allowed to call'], ['Memory', 'what we already know']].forEach(([a, b], i) => {
    const y = 100 + i * 54;
    o.push(`<rect class="wf-tile wf-tile-inv" x="654" y="${y}" width="268" height="44" rx="10"/>`, `<text class="wf-c wf-inv wf-b" x="670" y="${y + 27}">${a}</text>`, `<text class="wf-x wf-inv" x="906" y="${y + 26.5}" text-anchor="end">${b}</text>`);
  });
  o.push(cell(636, 344, 148, 38, 'Subagents, for parts', 'dash'), cell(792, 344, 148, 38, 'A computer, if no tool', 'dash'));
  o.push(`<path class="wf-line wf-thin" d="M710 326 V344"/>`, `<path class="wf-line wf-thin" d="M866 326 V344"/>`);
  o.push(arrow('M636 290 C600 290 610 363 588 363', true));
  o.push(cell(240, 344, 346, 38, 'Out: a draft, a note or a ticket. Then the gate.', 'hot'));
  return svg(960, 400, 'Inside the brain: work starts from an event, the clock or the owner asking. A router picks the skill, a cheap check drops what does not fit, and one agent is started for that one job with a skill, the cards, its tools and memory. It may start subagents or use a computer. What comes out is a draft, a note or a ticket, which goes to the gate.', o.join(''));
}

/* ------------------------------------------------------------ 13. Computer use */
// A desktop on the server with a form half done, the model beside it, and the loop between them.
// The ids (cu-*) are what the page's script moves: the cursor, the text appearing, the button.
function computer() {
  const bar = (id, x, y, w) => `<rect id="${id}" class="wf-type" x="${x}" y="${y}" width="${w}" height="8" rx="4"/>`;
  const field = (x, y, w, h) => `<rect class="wf-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="7"/>`;
  return svg(960, 410, 'Computer use: an agent works a real desktop on the server. The model is sent a screenshot and answers with one action, again and again, while the owner can watch and every outward action waits at the send gate.', [
    // the screen
    `<rect class="wf-box wf-screen" x="20" y="24" width="450" height="290" rx="14"/>`,
    `<path class="wf-line wf-thin2" d="M20 56 H470"/>`,
    `<circle class="wf-chrome" cx="40" cy="40" r="4.5"/><circle class="wf-chrome" cx="56" cy="40" r="4.5"/><circle class="wf-chrome" cx="72" cy="40" r="4.5"/>`,
    `<rect class="wf-box" x="96" y="31" width="270" height="18" rx="9"/>`,
    `<text class="wf-x" x="110" y="43.5">a site with no API</text>`,
    `<rect class="wf-head2" x="52" y="78" width="170" height="11" rx="5.5"/>`,
    field(52, 104, 310, 30), bar('cu-f1', 64, 115, 140),
    field(52, 144, 310, 30), bar('cu-f2', 64, 155, 205),
    field(52, 184, 310, 62), bar('cu-f3', 64, 198, 262), bar('cu-f4', 64, 216, 188),
    `<rect id="cu-btn" class="wf-ink" x="52" y="262" width="104" height="32" rx="16"/><text class="wf-c wf-inv" x="104" y="282.5" text-anchor="middle">Send</text>`,
    `<path id="cu-cursor" class="wf-cursor" transform="translate(126 284)" d="M0 0 V17 L4.6 12.8 L7.8 20 L10.6 18.8 L7.5 11.8 H13.6 Z"/>`,
    label(245, 336, 'A real desktop on the server. I sign in once, by hand.'),
    // the model and the loop
    box(650, 104, 290, 130, 'Model', ['looks at the screen', 'chooses one action']),
    arrow('M470 138 H642'), label(556, 128, 'a screenshot'),
    arrow('M650 200 H478', true), label(564, 220, 'one action: click, type, scroll'),
    label(556, 172, 'again, until the task is done'),
    // what holds around it
    cell(20, 356, 290, 38, 'I can watch live, and take the mouse'),
    cell(335, 356, 290, 38, 'Anything outward waits at the send gate', 'hot'),
    cell(650, 356, 290, 38, 'Every step is kept as a trace'),
  ].join(''));
}

/* ------------------------------------------------- 11. Three ways to build it */
function spectrum() {
  return svg(960, 300, 'Three ways to build an automated company, from a workflow where the process is drawn in code, to a harness where a model decides inside a box, to goals where a model reads everything and decides. In all three the limits stay code.', [
    box(20, 30, 290, 118, '1. Workflow', ['you draw every step', 'a model fills in one of them', 'the ceiling is your flowchart']),
    box(335, 30, 290, 118, '2. Harness', ['rules route each job to a boxed model', 'it decides, inside the box', 'the ceiling is your rules']),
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
  system: { loop: 9, dot: true, stops: [
    { x: 185, y: 540, box: [20, 158, 330, 762] }, { x: 646, y: 540, box: [366, 158, 560, 762] }, { x: 1006, y: 540, box: [942, 158, 128, 762] }, { x: 1233, y: 540, box: [1086, 158, 294, 762] }, { x: 1420, y: 540, box: null } ] },
  ladder: { loop: 7, dot: false, stops: [0, 1, 2, 3].map((i) => ({ x: 126 + i * 236, y: 210 - i * 44, box: [20 + i * 236, 168 - i * 44, 212, 84] })).concat([{ x: 1100, y: 78, box: null }]) },
  handoff: { loop: 8, dot: true, stops: [0, 1, 2, 3].map((i) => ({ x: 126 + i * 236, y: 73, box: [20 + i * 236, 30, 212, 86] })) },
  flow: { loop: 8, dot: true, stops: [
    { x: 108, y: 180, box: [20, 138, 176, 84] }, { x: 322, y: 180, box: [240, 126, 164, 108] }, { x: 520, y: 180, box: [438, 126, 164, 108] }, { x: 788, y: 180, box: [636, 34, 304, 292] }, { x: 940, y: 180, box: null } ] },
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

export const FIGURES = { shape: shape(), gate: gate(), breaker: breaker(), house: house(), kinds: kinds(), session: session(), control: control(), layers: layers(), propose: propose(), ways: ways(), spectrum: spectrum(), map: map(), computer: computer(), system: system(), ladder: ladder(), market: market(), handoff: handoff(), units: units(), flow: flow(),
  brain: crop(356, 148, 580, 782, 'The brain, larger: the harness built first, the goals being built, what both draw on, and the models'),
  hands: crop(932, 148, 458, 782, 'The gate and the hands, larger: seven checks, then every way the company acts, with a computer for anything with no API') };
