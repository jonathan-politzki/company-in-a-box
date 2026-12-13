// Builds the architecture write-up from one Markdown source.
//
//   site/writeup/architecture.md   the words and the code (edit this)
//   site/writeup/figures.mjs       the drawn figures
//        |
//        v   node scripts/build-writeup.mjs
//   site/architecture.html         the page on this project's site
//   site/writeup/architecture.json the same piece as blocks, for any other site to render
//                                  (jeantechnologies.com/blog/architecture-of-an-automated-company reads a copy)
//
// No dependency. The Markdown it reads is a small subset: headings, paragraphs, lists, tables,
// fenced code with file="" and link="" attributes, a quote line for a pull quote, and four
// directives (::stats, ::fig, ::note, ::details ... ::end).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIGURES, TOURS } from '../site/writeup/figures.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'site/writeup/architecture.md');
const REPO = 'https://github.com/jonathan-politzki/company-in-a-box';
const CANONICAL = 'https://www.jeantechnologies.com/blog/';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** `code`, **bold** and [text](url) inside a line of prose. */
function inline(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${u}">${t}</a>`);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
}

/* ------------------------------------------------------------ Code coloring */
const KEYWORDS = {
  js: 'export default async function return const let if else for of in new throw try catch await import from class null true false undefined typeof this',
  ts: 'export default async function return const let if else for of in new throw try catch await import from class null true false undefined typeof this interface type as',
  sql: 'TEXT INTEGER REAL PRIMARY KEY NULL',
  json: 'true false null',
  sh: 'export pip',
};
const COMMENT = { js: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y, ts: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y, sql: /--[^\n]*/y, sh: /#[^\n]*/y };
const STRING = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/y;
const WORD = /[A-Za-z_$][\w$]*/y;
const NUMBER = /\b\d[\d_.]*\b/y;

/** A snippet as HTML: comments, strings, keywords and numbers in spans; everything escaped. */
function color(text, lang) {
  if (lang === 'md') return text.split('\n').map((l) => (/^#{1,3} /.test(l) ? `<span class="tk-k">${esc(l)}</span>` : esc(l))).join('\n');
  const kw = new Set((KEYWORDS[lang] || '').split(' ').filter(Boolean));
  if (!kw.size && !COMMENT[lang]) return esc(text);
  let out = '', i = 0;
  const take = (re) => { re.lastIndex = i; const m = re.exec(text); return m ? m[0] : null; };
  while (i < text.length) {
    let m;
    if (COMMENT[lang] && (m = take(COMMENT[lang]))) out += `<span class="tk-c">${esc(m)}</span>`;
    else if ((m = take(STRING))) out += `<span class="tk-s">${esc(m)}</span>`;
    else if ((m = take(WORD))) out += kw.has(m) ? `<span class="tk-k">${esc(m)}</span>` : esc(m);
    else if ((m = take(NUMBER))) out += `<span class="tk-n">${esc(m)}</span>`;
    else { out += esc(text[i]); i += 1; continue; }
    i += m.length;
  }
  return out;
}

/* ------------------------------------------------------------------ Parsing */
function parse(md) {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(md);
  const meta = Object.fromEntries(fm[1].split('\n').map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]));
  const lines = md.slice(fm[0].length).split('\n');
  const blocks = [];
  let i = 0;
  const until = (stop) => { const got = []; while (i < lines.length && !stop(lines[i])) got.push(lines[i++]); return got; };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith('```')) {
      const info = line.slice(3).trim(), lang = info.split(/\s+/)[0] || 'text';
      const attr = (k) => (new RegExp(`${k}="([^"]*)"`).exec(info) || [])[1] || null;
      i++;
      const text = until((l) => l.startsWith('```')).join('\n'); i++;
      blocks.push({ t: 'code', lang, file: attr('file'), link: attr('link'), label: attr('label'), open: /(^|\s)open(\s|$)/.test(info), html: color(text, lang) });
    } else if (line.startsWith('## ')) {
      const h = line.slice(3).trim(); i++;
      blocks.push({ t: 'h', text: h, id: slug(h) });
    } else if (line.startsWith('::stats')) {
      const caption = line.slice(7).trim(); i++;
      const rows = until((l) => l.trim() === '::end').map((l) => l.split('|').map((c) => c.trim())).map(([from, to, label]) => ({ from, to, label })); i++;
      blocks.push({ t: 'stats', caption, rows });
    } else if (line.startsWith('::arms')) {
      // The departments: one line each, "Name | what comes in; ... | what the brain does | what goes out; ... | where the owner comes in".
      i++;
      const rows = until((l) => l.trim() === '::end').filter((l) => l.trim()).map((l) => l.split('|').map((c) => c.trim())).map(([name, hears, decides, does, me, parts]) => ({ name, hears: hears.split(';').map((x) => x.trim()), decides, does: does.split(';').map((x) => x.trim()), me, parts: (parts || '').split(';').map((x) => x.trim()).filter(Boolean) })); i++;
      // The system drawing again, for a page that lights each department's parts on it.
      blocks.push({ t: 'arms', rows, svg: FIGURES.system });
    } else if (line.startsWith('::map')) {
      // The company map. A site with its own interactive map (jeantechnologies.com) shows that; any other shows this drawing.
      blocks.push({ t: 'map', caption: line.slice(5).trim(), svg: FIGURES.map }); i++;
    } else if (line.startsWith('::fig ')) {
      const [name, caption] = line.slice(6).split('|').map((c) => c.trim()); i++;
      if (!FIGURES[name]) throw new Error(`no figure "${name}"`);
      blocks.push({ t: 'fig', name, caption, svg: FIGURES[name], tour: TOURS[name] || null });
    } else if (line.startsWith('::note ')) {
      blocks.push({ t: 'note', html: inline(line.slice(7).trim()) }); i++;
    } else if (line.startsWith('::details ')) {
      const title = line.slice(10).trim(); i++;
      const body = until((l) => l.trim() === '::end').join('\n').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => inline(p.replace(/\n/g, ' '))); i++;
      blocks.push({ t: 'details', title, html: body });
    } else if (line.startsWith('> ')) {
      blocks.push({ t: 'pull', text: line.slice(2).trim() }); i++;
    } else if (/^(- |\d+\. )/.test(line)) {
      const ordered = /^\d/.test(line);
      const items = until((l) => !/^(- |\d+\. )/.test(l)).map((l) => inline(l.replace(/^(- |\d+\. )/, '')));
      blocks.push({ t: 'list', ordered, items });
    } else if (line.startsWith('|')) {
      const rows = until((l) => !l.startsWith('|')).map((l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
      blocks.push({ t: 'table', head: rows[0].map(inline), rows: rows.slice(2).map((r) => r.map(inline)) });
    } else {
      blocks.push({ t: 'p', html: inline(until((l) => !l.trim() || /^(```|## |::|> |- |\d+\. |\|)/.test(l)).join(' ')) });
    }
  }
  return { meta, blocks };
}

/* ---------------------------------------------------------------- Rendering */
const GH = '<svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.93-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.8.06 1.23.83 1.23.83.72 1.22 1.87.87 2.33.66.07-.52.28-.87.5-1.07-1.77-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.19c0 .21.15.46.55.38A8 8 0 0 0 8 0Z"/></svg>';

function block(b) {
  switch (b.t) {
    case 'h': return `<h2 id="${b.id}">${esc(b.text)}</h2>`;
    case 'p': return `<p>${b.html}</p>`;
    case 'pull': return `<blockquote class="wu-pull"><p>${esc(b.text)}</p></blockquote>`;
    case 'note': return `<p class="wu-note">${b.html}</p>`;
    case 'list': { const tag = b.ordered ? 'ol' : 'ul'; return `<${tag} class="wu-list">${b.items.map((x) => `<li>${x}</li>`).join('')}</${tag}>`; }
    case 'table': return `<div class="wu-wide wu-scroll"><table class="wu-table"><thead><tr>${b.head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    case 'stats': return `<figure class="wu-wide wu-stats"><dl>${b.rows.map((r) => `<div><dt>${esc(r.label)}</dt><dd><span class="wu-from">${esc(r.from)}</span><span class="wu-to" data-from="${esc(r.from)}">${esc(r.to)}</span></dd></div>`).join('')}</dl><figcaption>${esc(b.caption)}</figcaption></figure>`;
    case 'arms': return `<div class="wu-wide wu-arms"><div class="wu-pillars-frame"><span class="wu-arm-k">Company</span><div class="wu-arms-tabs wu-pillars" role="tablist">${b.rows.map((r, i) => `<button type="button" role="tab" aria-selected="${i === 0}" data-arm="${i}" data-parts="${esc(r.parts.join('|'))}"><b>${esc(r.name)}</b><span>${esc(r.decides)}</span><i>${r.hears.length} in  ·  ${r.does.length} out</i></button>`).join('')}</div></div>${b.rows.map((r, i) => `<section class="wu-arm${i === 0 ? ' on' : ''}" data-arm="${i}"><h3>${esc(r.name)}</h3><div class="wu-arm-flow"><div><span class="wu-arm-k">Comes in</span><ul>${r.hears.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div><div class="wu-arm-brain"><span class="wu-arm-k">Brain</span><p>${esc(r.decides)}</p></div><div><span class="wu-arm-k">Goes out</span><ul>${r.does.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div><p class="wu-arm-me"><span class="wu-arm-k">Where I come in</span>${esc(r.me)}</p></section>`).join('')}<div class="wu-arms-map">${b.svg}</div></div>`;
    case 'map': return `<figure class="wu-wide wu-fig"><div class="wu-fig-in"><div class="wu-live">${b.svg}</div></div><figcaption>${esc(b.caption)}</figcaption></figure>`;
    case 'fig': return `<figure class="wu-wide wu-fig${b.name === 'system' ? ' wu-poster' : ''}"><div class="wu-fig-in"><div class="wu-live"${b.tour ? ` data-tour="${esc(JSON.stringify(b.tour))}"` : ''}${b.tour && b.tour.reveal ? ` data-reveal="${b.tour.reveal}"` : ''}>${b.svg}</div></div><figcaption>${esc(b.caption)}</figcaption></figure>`;
    case 'code': {
      const name = b.file ? (b.link ? `<a href="${b.link}">${esc(b.file)}</a>` : `<span>${esc(b.file)}</span>`) : '';
      // Code is one click under the idea: closed unless the source marks it open.
      if (b.open) return `<figure class="wu-wide wu-code"><pre><code>${b.html}</code></pre></figure>`;
      return `<details class="wu-wide wu-code"><summary><span class="wu-code-k">Code</span><span class="wu-code-t">${esc(b.label || b.file || '')}</span>${name ? `<span class="wu-code-f">${name}</span>` : ''}</summary><pre><code>${b.html}</code></pre></details>`;
    }
    case 'details': return `<details class="wu-details"><summary>${esc(b.title)}</summary>${b.html.map((p) => `<p>${p}</p>`).join('')}</details>`;
    default: throw new Error(`unknown block ${b.t}`);
  }
}

function page({ meta, blocks }) {
  const index = fs.readFileSync(path.join(ROOT, 'site/index.html'), 'utf8');
  // The header and footer are the home page's own, so the two pages cannot drift apart.
  const part = (re) => re.exec(index)[0].replace(/href="#/g, 'href="index.html#');
  const header = part(/<header class="wrap nav">[\s\S]*?<\/header>/);
  const footer = part(/<footer class="wrap foot">[\s\S]*?<\/footer>/);
  const toc = blocks.filter((b) => b.t === 'h').map((b) => `<a href="#${b.id}">${esc(b.text)}</a>`).join('');
  const when = new Date(`${meta.date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const canonical = `${CANONICAL}${meta.slug}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(meta.title)} | Company in a Box</title>
<meta name="description" content="${esc(meta.deck)}">
<link rel="canonical" href="${canonical}">
<meta name="color-scheme" content="light dark">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(meta.title)}">
<meta property="og:description" content="${esc(meta.deck)}">
<meta name="twitter:card" content="summary">
<link rel="icon" href="logo.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..700&family=Instrument+Sans:wght@400..600&family=Newsreader:opsz,wght@6..72,400..500&display=swap" rel="stylesheet">
<script>try{var t=new URLSearchParams(location.search).get("theme")||localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}</script>
<link rel="stylesheet" href="styles.css">
<link rel="stylesheet" href="writeup.css">
</head>
<body>
<!-- Built by scripts/build-writeup.mjs from site/writeup/architecture.md. Edit that file, not this one. -->
<a class="skip" href="#main">Skip to content</a>

${header}

<main id="main" class="wu">
  <header class="wu-head">
    <p class="wu-kicker">Technical write-up</p>
    <h1>${esc(meta.title)}</h1>
    <p class="wu-deck">${esc(meta.deck)}</p>
    <p class="wu-by"><span>${esc(meta.author)}</span><span>${when}</span><a href="${canonical}">Also on jeantechnologies.com</a></p>
  </header>
  <div class="wu-layout">
    <article class="wu-body">
${blocks.map(block).join('\n')}
      <div class="wu-end">
        <a class="btn solid" href="${REPO}">${GH} Star or fork on GitHub</a>
        <a class="btn quiet" href="${REPO}/blob/main/.github/CONTRIBUTING.md">Contribute</a>
        <a class="btn quiet" href="index.html#setup">Set it up</a>
      </div>
    </article>
  </div>
</main>

${footer}

<script type="module" src="writeup.js"></script>
<script>
(function(){var b=document.getElementById('theme');if(!b)return;b.addEventListener('click',function(){var r=document.documentElement,n=r.dataset.theme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'),x=n==='dark'?'light':'dark';r.dataset.theme=x;try{localStorage.setItem('theme',x)}catch(e){}})})();
</script>
</body>
</html>
`;
}

const doc = parse(fs.readFileSync(SRC, 'utf8'));
fs.writeFileSync(path.join(ROOT, 'site/architecture.html'), page(doc));
fs.writeFileSync(path.join(ROOT, 'site/writeup/architecture.json'), `${JSON.stringify({ source: `${REPO}/blob/main/site/writeup/architecture.md`, ...doc }, null, 1)}\n`);
console.log(`architecture.html and writeup/architecture.json: ${doc.blocks.length} blocks, ${doc.blocks.filter((b) => b.t === 'code').length} snippets, ${doc.blocks.filter((b) => b.t === 'fig').length} figures`);
