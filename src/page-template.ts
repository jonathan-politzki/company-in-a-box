// The landing page template. The model supplies copy as data (PageCopy); this
// file is the only place that turns it into HTML, and it escapes every string.
// The result is one self-contained document: inline CSS, one small inline
// script, no requests to any other host.

export interface PageCopy {
  productName: string;
  headline: string;
  subheadline: string;
  benefits: { title: string; detail: string }[];
  howItWorks: { title: string; detail: string }[];
  faq: { question: string; answer: string }[];
  /** The label on the sign-up button, e.g. "Request early access". */
  ctaLabel: string;
  /** One optional question asked on the sign-up form. */
  formQuestion: string;
}

export interface PageOptions {
  /** The test's slug. The accent colour and type are derived from it. */
  testSlug: string;
  /** The page's own slug, used for the sign-up route. */
  pageSlug: string;
  /** Who is running this exploration, shown in the footer when known. */
  operator?: string;
  /**
   * Set when the offering is built on an open-source project its seller does
   * not own. The page then says so, links to the project and states that it is
   * independent of it. The page stage sets this from the repo row; it is never
   * left to the model.
   */
  builtOn?: { name: string; url: string };
}

/** The text of the disclosure, without markup. `name` is the project as GitHub names it (owner/name). */
export const builtOnDisclosure = (productName: string, name: string): { before: string; after: string } => ({
  before: `${productName} is built on the open-source project `,
  after: `. It is an independent offering: it is not affiliated with, sponsored by or endorsed by the ${name.split('/').pop()} project or its maintainers.`,
});

/** Only a plain https link to github.com is ever rendered as the project's link. */
const projectHref = (url: string): string | null => (/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(url) ? url : null);

export const ANSWER_MAX = 500;
export const EMAIL_MAX = 254;
/** Name of the hidden field that people never see and bots fill in. */
export const HONEYPOT_FIELD = 'ref_code_2';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

/** Escape text for use in HTML content or a quoted attribute. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"'`]/g, (ch) => ESCAPES[ch]);
}

/** Collapse whitespace, drop control characters and cap the length. */
function tidy(value: unknown, max: number): string {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

const t = (value: unknown, max: number) => escapeHtml(tidy(value, max));

// ---------- colour ----------

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function oklchToRgb(l: number, c: number, h: number): [number, number, number] {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
}

/** An OKLCH colour as sRGB hex. Chroma is reduced until the colour fits in sRGB. */
export function oklchHex(l: number, c: number, h: number): string {
  let rgb = oklchToRgb(l, c, h);
  for (let i = 0; i < 40 && rgb.some((v) => v < -0.0005 || v > 1.0005); i++) {
    c *= 0.92;
    rgb = oklchToRgb(l, c, h);
  }
  const hex = rgb.map((v) => {
    const x = Math.min(1, Math.max(0, v));
    const g = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
    return Math.round(g * 255)
      .toString(16)
      .padStart(2, '0');
  });
  return `#${hex.join('')}`;
}

export interface Palette {
  paper: string;
  panel: string;
  ink: string;
  muted: string;
  line: string;
  accent: string;
  onAccent: string;
}

export interface Theme {
  hue: number;
  light: Palette;
  dark: Palette;
  /** Mode-independent: form fields are always light, the button always deep. */
  field: string;
  fieldInk: string;
  button: string;
  buttonInk: string;
  display: string;
  displayWeight: number;
  displayTracking: string;
}

const SANS = `"Avenir Next", Avenir, "Segoe UI Variable Text", "Segoe UI", "Helvetica Neue", Helvetica, Arial, sans-serif`;
const DISPLAYS: Pick<Theme, 'display' | 'displayWeight' | 'displayTracking'>[] = [
  { display: SANS, displayWeight: 800, displayTracking: '-0.035em' },
  {
    display: `"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif`,
    displayWeight: 700,
    displayTracking: '-0.02em',
  },
  {
    display: `"Avenir Next Condensed", "Arial Narrow", "Roboto Condensed", "Segoe UI", "Helvetica Neue", Arial, sans-serif`,
    displayWeight: 700,
    displayTracking: '-0.015em',
  },
];

/** The look of a test's page, derived only from its slug. */
export function themeFor(testSlug: string): Theme {
  const n = hash(testSlug);
  const hue = n % 360;
  return {
    hue,
    light: {
      paper: oklchHex(0.972, 0.012, hue),
      panel: oklchHex(0.935, 0.022, hue),
      ink: oklchHex(0.22, 0.03, hue),
      muted: oklchHex(0.44, 0.03, hue),
      line: oklchHex(0.84, 0.025, hue),
      accent: oklchHex(0.5, 0.17, hue),
      onAccent: '#ffffff',
    },
    dark: {
      paper: oklchHex(0.185, 0.02, hue),
      panel: oklchHex(0.235, 0.028, hue),
      ink: oklchHex(0.94, 0.012, hue),
      muted: oklchHex(0.76, 0.025, hue),
      line: oklchHex(0.36, 0.03, hue),
      accent: oklchHex(0.83, 0.12, hue),
      onAccent: oklchHex(0.17, 0.03, hue),
    },
    field: oklchHex(0.985, 0.006, hue),
    fieldInk: oklchHex(0.2, 0.03, hue),
    button: oklchHex(0.13, 0.025, hue),
    buttonInk: oklchHex(0.975, 0.01, hue),
    ...DISPLAYS[(n >>> 9) % DISPLAYS.length],
  };
}

const vars = (p: Palette) =>
  `--paper:${p.paper};--panel:${p.panel};--ink:${p.ink};--muted:${p.muted};--line:${p.line};--accent:${p.accent};--on-accent:${p.onAccent};`;

function css(th: Theme): string {
  return `
:root{${vars(th.light)}--field:${th.field};--field-ink:${th.fieldInk};--button:${th.button};--button-ink:${th.buttonInk};
--display:${th.display};--body:${SANS};color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{${vars(th.dark)}}}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;scroll-behavior:smooth}
body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--body);font-size:1.0625rem;line-height:1.55}
h1,h2,h3,p,dl,dd,ol{margin:0;padding:0}
ol{list-style:none}
a{color:inherit}
.wrap{max-width:70rem;margin:0 auto;padding:0 1.25rem}
.skip{position:absolute;left:-999rem;top:0;background:var(--ink);color:var(--paper);padding:.6rem 1rem;z-index:2}
.skip:focus{left:.5rem;top:.5rem}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}

.top{display:flex;flex-wrap:wrap;gap:.25rem 1.5rem;justify-content:space-between;align-items:baseline;padding-top:1.25rem;padding-bottom:1.25rem;border-bottom:1px solid var(--line)}
.brand{font-family:var(--display);font-weight:${th.displayWeight};font-size:1.25rem;letter-spacing:-.01em}
.stage{color:var(--muted);font-size:.9375rem}

.hero{display:grid;gap:2.25rem;padding-top:2.5rem;padding-bottom:3.5rem}
.hero h1{font-family:var(--display);font-weight:${th.displayWeight};font-size:clamp(2.25rem,1.2rem + 5vw,4.5rem);line-height:1.02;letter-spacing:${th.displayTracking};text-wrap:balance;overflow-wrap:break-word}
.lede{margin-top:1.25rem;font-size:clamp(1.125rem,1rem + .5vw,1.3125rem);line-height:1.5;color:var(--muted);max-width:34rem}
.built{margin-top:1.25rem;padding-left:.875rem;border-left:3px solid var(--accent);font-size:.9375rem;line-height:1.5;color:var(--muted);max-width:34rem}
.built a{color:var(--ink);font-weight:600;overflow-wrap:anywhere}

.slip{background:var(--accent);color:var(--on-accent);border-radius:.5rem;padding:1.5rem 1.25rem 0;align-self:start}
.slip :focus-visible{outline-color:var(--on-accent)}
.slip h2{font-family:var(--display);font-weight:${th.displayWeight};font-size:1.5rem;line-height:1.15;letter-spacing:-.01em;margin-bottom:1.25rem}
.slip label{display:block;font-weight:600;font-size:.9375rem;margin-bottom:.375rem}
.slip label span{font-weight:400}
.slip input,.slip textarea{display:block;width:100%;margin-bottom:1rem;padding:.75rem .875rem;border:0;border-radius:.3125rem;background:var(--field);color:var(--field-ink);font:inherit;font-size:1rem;line-height:1.4}
.slip textarea{resize:vertical;min-height:5.25rem}
.slip button{display:block;width:100%;margin-top:.25rem;padding:.9375rem 1rem;border:0;border-radius:.3125rem;background:var(--button);color:var(--button-ink);font:inherit;font-weight:700;font-size:1.0625rem;cursor:pointer}
.slip button:hover{filter:brightness(1.35)}
.slip button:disabled{opacity:.65;cursor:progress}
.status{min-height:1.5rem;margin-top:.625rem;font-size:.9375rem;font-weight:600}
.stub{margin:1rem -1.25rem 0;padding:.875rem 1.25rem 1.125rem;border-top:2px dashed var(--on-accent);font-size:.875rem;line-height:1.45}
.done{padding-bottom:1.5rem}
.done p{font-size:1.0625rem}
.hp{position:absolute;left:-999rem;width:1px;height:1px;overflow:hidden}

.band{border-top:1px solid var(--line);padding-top:2.75rem;padding-bottom:3rem;display:grid;gap:1.5rem}
.band>h2{font-family:var(--display);font-weight:${th.displayWeight};font-size:clamp(1.5rem,1.2rem + 1.2vw,2rem);line-height:1.12;letter-spacing:-.015em;text-wrap:balance}
.gains{display:grid;gap:1.75rem 2.5rem}
.gains div{border-top:3px solid var(--accent);padding-top:.875rem}
.gains dt{font-weight:700;font-size:1.1875rem;line-height:1.25}
.gains dd{margin-top:.375rem;color:var(--muted)}
.steps{display:grid;gap:1.5rem;counter-reset:step}
.steps li{counter-increment:step;display:grid;grid-template-columns:2.75rem 1fr;column-gap:.5rem;align-content:start}
.steps li::before{content:counter(step);font-family:var(--display);font-weight:${th.displayWeight};font-size:2.5rem;line-height:.95;color:var(--accent)}
.steps h3{font-size:1.1875rem;line-height:1.25}
.steps p{margin-top:.375rem;color:var(--muted)}
.faq details{border-bottom:1px solid var(--line)}
.faq details:first-child{border-top:1px solid var(--line)}
.faq summary{cursor:pointer;padding:1rem 2rem 1rem 0;font-weight:700;font-size:1.0625rem;list-style:none;position:relative}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:"+";position:absolute;right:.25rem;top:.75rem;font-size:1.5rem;font-weight:400;color:var(--accent);line-height:1.2}
.faq details[open] summary::after{content:"\\2212"}
.faq details p{padding:0 0 1.125rem;color:var(--muted);max-width:40rem}

.again{background:var(--panel);border-radius:.5rem;padding:2rem 1.25rem;margin-bottom:3rem;display:grid;gap:1.25rem;justify-items:start}
.again p{font-family:var(--display);font-weight:${th.displayWeight};font-size:clamp(1.375rem,1.1rem + 1.4vw,2rem);line-height:1.15;letter-spacing:-.015em;text-wrap:balance;max-width:44rem}
.again a,.back{display:inline-block;background:var(--accent);color:var(--on-accent);text-decoration:none;font-weight:700;padding:.875rem 1.375rem;border-radius:.3125rem}
.again a:hover,.back:hover{filter:brightness(1.1)}

.foot{border-top:1px solid var(--line);padding-top:1.5rem;padding-bottom:2.5rem;color:var(--muted);font-size:.875rem;line-height:1.55}
.foot p{max-width:46rem}
.foot p+p{margin-top:.625rem}

.notice{padding-top:3.5rem;padding-bottom:4rem;display:grid;gap:1.25rem;justify-items:start}
.notice h1{font-family:var(--display);font-weight:${th.displayWeight};font-size:clamp(2rem,1.4rem + 3vw,3.25rem);line-height:1.05;letter-spacing:${th.displayTracking};text-wrap:balance}
.notice p{font-size:1.1875rem;color:var(--muted);max-width:36rem}

@media (min-width:46rem){
.wrap{padding:0 2rem}
.slip{padding:1.75rem 1.75rem 0}
.stub{margin:1rem -1.75rem 0;padding:.875rem 1.75rem 1.25rem}
.gains{grid-template-columns:1fr 1fr}
.again{padding:2.5rem 2.25rem}
}
@media (min-width:62rem){
.hero{grid-template-columns:minmax(0,1.25fr) minmax(20rem,25rem);gap:4rem;align-items:start;padding-top:4rem;padding-bottom:5rem}
.band{grid-template-columns:minmax(0,1fr) minmax(0,2.4fr);gap:3rem;padding-top:3.5rem;padding-bottom:4rem}
.steps{grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:2rem}
.steps li{grid-template-columns:1fr;row-gap:.75rem}
}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
@media print{.slip button,.again{display:none}}
`.trim();
}

// No data is ever interpolated into this script; it reads everything from the DOM.
const SCRIPT = `(function(){var f=document.getElementById('request'),s=document.getElementById('status'),d=document.getElementById('done');if(!f||!s||!d||!window.fetch||!window.URLSearchParams)return;f.addEventListener('submit',function(e){e.preventDefault();var b=f.querySelector('button');b.disabled=true;s.textContent='Sending your request\\u2026';var data=new URLSearchParams(new FormData(f));var m=new URLSearchParams(location.search).get('m');if(m)data.set('m',m);fetch(f.action,{method:'POST',headers:{'Accept':'application/json'},body:data,credentials:'same-origin'}).then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}},function(){return{ok:r.ok,j:{}}})}).then(function(x){if(!x.ok)throw new Error(x.j&&x.j.error||'');f.hidden=true;d.hidden=false;d.focus()}).catch(function(err){b.disabled=false;s.textContent=err&&err.message&&err.message!=='Failed to fetch'?err.message:'Your request was not sent. Check your connection and try again.'})})})();`;

function shell(th: Theme, title: string, description: string, body: string, script = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
<title>${title}</title>${description ? `\n<meta name="description" content="${description}">` : ''}
<link rel="icon" href="data:,">
<style>${css(th)}</style>
</head>
<body>
${body}${script ? `\n<script>${script}</script>` : ''}
</body>
</html>
`;
}

/** The path the sign-up form posts to. */
export const signupPath = (pageSlug: string): string => `/p/${encodeURIComponent(pageSlug)}/signup`;

/** The path the form posts to when the page is served at the root of the test's own domain. */
export const OWN_DOMAIN_SIGNUP_PATH = '/signup';

/**
 * The same page, for serving at the root of the test's own domain: the form
 * posts to /signup on that host. Only the form's action attribute changes
 * (the style and script blocks are untouched, so their hashes still hold).
 */
export function forOwnDomain(html: string, pageSlug: string): string {
  const from = `<form id="request" method="post" action="${escapeHtml(signupPath(pageSlug))}">`;
  const at = html.indexOf(from);
  if (at < 0) return html;
  return `${html.slice(0, at)}<form id="request" method="post" action="${OWN_DOMAIN_SIGNUP_PATH}">${html.slice(at + from.length)}`;
}

/** Render the complete landing page. Every string from `copy` is escaped. */
export function renderPage(copy: PageCopy, opts: PageOptions): string {
  const th = themeFor(opts.testSlug);
  const name = t(copy.productName, 60) || 'Early access';
  const headline = t(copy.headline, 140);
  const sub = t(copy.subheadline, 320);
  const cta = t(copy.ctaLabel, 40) || 'Request early access';
  const question = t(copy.formQuestion, 160);
  const operator = t(opts.operator, 80);
  const action = escapeHtml(signupPath(opts.pageSlug));

  let built = '';
  if (opts.builtOn) {
    const project = tidy(opts.builtOn.name, 140);
    const href = projectHref(opts.builtOn.url);
    if (!project || !href) throw new Error('The project this page is built on needs a name and a github.com URL');
    const d = builtOnDisclosure(tidy(copy.productName, 60) || 'This offering', project);
    built = `${escapeHtml(d.before)}<a href="${escapeHtml(href)}" rel="noopener noreferrer nofollow">${escapeHtml(project)}</a>${escapeHtml(d.after)}`;
  }

  const benefits = (copy.benefits ?? [])
    .slice(0, 5)
    .map((b) => `<div><dt>${t(b.title, 90)}</dt><dd>${t(b.detail, 260)}</dd></div>`)
    .join('\n');
  const steps = (copy.howItWorks ?? [])
    .slice(0, 4)
    .map((s) => `<li><div><h3>${t(s.title, 90)}</h3><p>${t(s.detail, 260)}</p></div></li>`)
    .join('\n');
  const faq = (copy.faq ?? [])
    .slice(0, 6)
    .map((q) => `<details><summary>${t(q.question, 160)}</summary><p>${t(q.answer, 480)}</p></details>`)
    .join('\n');

  const body = `<a class="skip" href="#request">Skip to the early access form</a>
<header class="wrap top">
<p class="brand">${name}</p>
<p class="stage">Not launched yet. We are asking before we build.</p>
</header>
<main>
<section class="wrap hero">
<div>
<h1>${headline}</h1>
<p class="lede">${sub}</p>${built ? `\n<p class="built" id="built-on">${built}</p>` : ''}
</div>
<div class="slip">
<form id="request" method="post" action="${action}">
<h2>${cta}</h2>
<label for="email">Work email</label>
<input id="email" name="email" type="email" required maxlength="${EMAIL_MAX}" autocomplete="email" inputmode="email" spellcheck="false">
${
  question
    ? `<label for="answer">${question} <span>(optional)</span></label>
<textarea id="answer" name="answer" rows="3" maxlength="${ANSWER_MAX}"></textarea>`
    : ''
}
<div class="hp" aria-hidden="true">
<label for="${HONEYPOT_FIELD}">Leave this field empty</label>
<input id="${HONEYPOT_FIELD}" name="${HONEYPOT_FIELD}" type="text" tabindex="-1" autocomplete="off">
</div>
<button type="submit">${cta}</button>
<p class="status" id="status" role="status" aria-live="polite"></p>
<p class="stub">${name} is not built yet. We will use your email only to contact you about it.</p>
</form>
<div class="done" id="done" tabindex="-1" hidden>
<h2>Request received</h2>
<p>Thank you. We will email you when there is something to try, or to ask a question or two about what you need.</p>
</div>
</div>
</section>
${benefits ? `<section class="wrap band"><h2>What it would do for you</h2><dl class="gains">\n${benefits}\n</dl></section>` : ''}
${steps ? `<section class="wrap band"><h2>How it would work</h2><ol class="steps">\n${steps}\n</ol></section>` : ''}
${faq ? `<section class="wrap band"><h2>Questions you might have</h2><div class="faq">\n${faq}\n</div></section>` : ''}
<div class="wrap"><section class="again"><p>${headline}</p><a href="#request">${cta}</a></section></div>
</main>
<footer class="wrap foot">${built ? `\n<p>${built}</p>` : ''}
<p>${name} is an early product idea that is being explored${operator ? ` by ${operator}` : ''}. It is not built or for sale yet, and this page exists to find out whether it is worth building.</p>
<p>If you request early access, your email address is used only to contact you about ${name}, and your answer is read to understand what would be useful. Neither is sold or shared, and you are not added to any other list. Ask for your details to be deleted at any time by replying to any email you get about ${name}.</p>
</footer>`;

  return shell(th, `${name}: ${headline}`, sub, body, SCRIPT);
}

/** A small standalone page in the same look: the thank-you after a plain form post, or an error. */
export function renderNotice(opts: {
  testSlug: string;
  productName: string;
  heading: string;
  message: string;
  backHref?: string;
  backLabel?: string;
}): string {
  const th = themeFor(opts.testSlug);
  const name = t(opts.productName, 60);
  const heading = t(opts.heading, 120);
  const back =
    opts.backHref && opts.backLabel ? `\n<a class="back" href="${escapeHtml(opts.backHref)}">${t(opts.backLabel, 60)}</a>` : '';
  const body = `<header class="wrap top"><p class="brand">${name}</p></header>
<main class="wrap notice">
<h1>${heading}</h1>
<p>${t(opts.message, 400)}</p>${back}
</main>`;
  return shell(th, `${name}: ${heading}`, '', body);
}
