// Motion for the architecture write-up. The page is complete without this file: every figure
// is a still drawing and every number is already written. With it, three things move, and each
// says something the still page cannot:
//   1. a figure assembles itself, part by part, the first time it is seen
//   2. one signal then travels the figure's route, and each part lights as the signal reaches it
//   3. the numbers at the top grow from their December 1 value to today's
// It uses Motion (motion.dev) from a CDN, pinned. If that fails to load, or the reader asked for
// reduced motion, nothing moves and nothing is hidden.

// The departments: one shown at a time, chosen by its tab. This part needs no library and no motion.
document.documentElement.classList.add('js');
for (const arms of document.querySelectorAll('.wu-arms')) {
  const tabs = [...arms.querySelectorAll('[role="tab"]')], panels = [...arms.querySelectorAll('.wu-arm')];
  // The copy of the system drawing above the panels: the chosen department's parts stay lit, the rest dim.
  const map = arms.querySelector('.wu-arms-map');
  const light = (tab) => {
    if (!map) return;
    const names = new Set((tab.dataset.parts || '').split('|'));
    map.classList.add('filtered');
    for (const part of map.querySelectorAll('.wf-part')) part.classList.toggle('lit', names.has(part.dataset.part));
  };
  for (const tab of tabs) tab.addEventListener('click', () => {
    for (const t of tabs) t.setAttribute('aria-selected', String(t === tab));
    for (const p of panels) p.classList.toggle('on', p.dataset.arm === tab.dataset.arm);
    light(tab);
  });
  if (tabs[0]) light(tabs[0]);
}

const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const SVG = 'http://www.w3.org/2000/svg';

async function start() {
  if (still) return;
  let motion;
  try {
    motion = await import('https://cdn.jsdelivr.net/npm/motion@12.23.24/+esm');
  } catch {
    return; // offline or blocked: the still page stands
  }
  const { animate, inView, stagger } = motion;

  /* 1. A figure assembles itself. Nothing is hidden ahead of time: a figure below the fold is
     first seen at the moment its animation starts, so if anything fails the drawing still stands. */
  for (const svg of document.querySelectorAll('.wf')) {
    // Not the parts another animation moves (the cursor and the typed words of the computer figure).
    if (svg.closest('.wu-arms-map')) continue; // the departments' copy is lit by its tabs, not assembled
    const parts = [...svg.children].filter((el) => el.tagName !== 'defs' && !el.id.startsWith('cu-'));
    inView(svg, () => {
      // The whole figure is up in about a second, however many parts it has.
      // A figure may ask for a slower build (the market map: a funnel should be watched forming).
      const total = Number(svg.closest('.wu-live')?.dataset.reveal) || 1;
      animate(parts, { opacity: [0, 1], y: [10, 0] }, { duration: 0.5, delay: stagger(Math.min(0.035 * total, total / parts.length)), ease: [0.16, 1, 0.3, 1] });
    }, { amount: 0.35 });
  }

  /* 2. A signal travels the route. It runs only while the figure is on screen. */
  for (const holder of document.querySelectorAll('.wu-live[data-tour]')) {
    const tour = JSON.parse(holder.dataset.tour);
    const base = holder.querySelector('.wf');
    const layer = document.createElementNS(SVG, 'svg');
    layer.setAttribute('class', 'wu-tour');
    layer.setAttribute('viewBox', base.getAttribute('viewBox'));
    layer.setAttribute('aria-hidden', 'true');

    // When the signal reaches each stop, as a share of the loop, by distance travelled.
    const dist = tour.stops.map((p, i) => (i === 0 ? 0 : Math.hypot(p.x - tour.stops[i - 1].x, p.y - tour.stops[i - 1].y)));
    const total = dist.reduce((a, b) => a + b, 0);
    let run = 0;
    const times = dist.map((d) => (run += d) / total);

    const boxes = tour.stops.map((p, i) => {
      if (!p.box) return null;
      const r = document.createElementNS(SVG, 'rect');
      const [x, y, w, h] = p.box;
      for (const [k, v] of Object.entries({ x, y, width: w, height: h, rx: 12 })) r.setAttribute(k, v);
      layer.append(r);
      return { r, t: times[i] };
    }).filter(Boolean);

    let dot = null;
    if (tour.dot) {
      dot = document.createElementNS(SVG, 'circle');
      dot.setAttribute('r', '5.5');
      layer.append(dot);
    }
    holder.append(layer);

    inView(holder, () => {
      const loop = { duration: tour.loop, repeat: Infinity, ease: 'linear', delay: 1.1 };
      const running = boxes.map(({ r, t }) =>
        t === 0
          ? animate(r, { opacity: [1, 0, 0] }, { ...loop, times: [0, 0.1, 1] })
          : animate(r, { opacity: [0, 0, 1, 0, 0] }, { ...loop, times: [0, Math.max(t - 0.02, 0), t, Math.min(t + 0.1, 1), 1] }),
      );
      if (dot) {
        // The dot shows only on the lines between parts. Inside a part, the part itself lights,
        // and a dot there would sit on its words.
        const N = 160, xs = [], ys = [], os = [];
        for (let k = 0; k <= N; k++) {
          const t = k / N;
          let i = 1;
          while (i < times.length - 1 && times[i] < t) i++;
          const a = tour.stops[i - 1], b = tour.stops[i], span = times[i] - times[i - 1] || 1, f = (t - times[i - 1]) / span;
          const x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f;
          const inside = tour.stops.some((p) => p.box && x > p.box[0] - 3 && x < p.box[0] + p.box[2] + 3 && y > p.box[1] - 3 && y < p.box[1] + p.box[3] + 3);
          xs.push(x); ys.push(y); os.push(inside ? 0 : 1);
        }
        running.push(animate(dot, { x: xs, y: ys, opacity: os }, loop));
      }
      return () => running.forEach((a) => a.stop());
    }, { amount: 0.5 });
  }

  /* 2b. The computer-use figure: the cursor goes to each field, the words appear, the button is pressed. */
  const cursor = document.getElementById('cu-cursor');
  if (cursor) {
    const fig = cursor.closest('.wu-live');
    const bars = ['cu-f1', 'cu-f2', 'cu-f3', 'cu-f4'].map((id) => document.getElementById(id));
    const btn = document.getElementById('cu-btn');
    // Where the cursor rests at each beat, in the drawing's own units, and when (a share of the loop).
    const at = [[126, 284], [70, 119], [70, 119], [70, 159], [70, 159], [70, 202], [70, 202], [126, 284], [126, 284]];
    const when = [0, 0.1, 0.24, 0.32, 0.48, 0.56, 0.8, 0.88, 1];
    const typed = [[0.1, 0.24], [0.32, 0.48], [0.56, 0.68], [0.68, 0.8]];
    inView(fig, () => {
      const loop = { duration: 10, repeat: Infinity, ease: 'linear', delay: 1 };
      const running = [animate(cursor, { x: at.map((p) => p[0]), y: at.map((p) => p[1]) }, { ...loop, times: when, ease: 'easeInOut' })];
      // The words appear from the left as they are typed: each bar's width follows the loop.
      const full = bars.map((el) => Number(el.dataset.w || (el.dataset.w = el.getAttribute('width'))));
      running.push(animate(0, 1, { ...loop, onUpdate: (t) => bars.forEach((el, i) => {
        const [a, b] = typed[i];
        el.setAttribute('width', String(t > 0.985 ? 0 : full[i] * Math.min(Math.max((t - a) / (b - a), 0), 1)));
      }) }));
      const restore = () => bars.forEach((el, i) => el.setAttribute('width', String(full[i])));
      running.push(animate(btn, { opacity: [1, 1, 0.45, 1, 1] }, { ...loop, times: [0, 0.89, 0.92, 0.95, 1] }));
      return () => { running.forEach((r) => r.stop()); restore(); };
    }, { amount: 0.5 });
  }

  /* 3. The numbers grow, once. */
  for (const el of document.querySelectorAll('.wu-to[data-from]')) {
    const from = Number(el.dataset.from.replace(/,/g, '')), to = Number(el.textContent.replace(/,/g, ''));
    inView(el, () => {
      animate(from, to, { duration: 1.4, ease: [0.16, 1, 0.3, 1], onUpdate: (v) => { el.textContent = Math.round(v).toLocaleString('en-US'); } });
    }, { amount: 0.6 });
  }
}

start();
