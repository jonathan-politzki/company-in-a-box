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

export const FIGURES = { shape: shape(), gate: gate(), breaker: breaker(), house: house() };
