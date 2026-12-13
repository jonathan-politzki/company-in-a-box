// Three-tier product and interactive worksheet builder (/app/:slug + standalone Dockerized server).
// Tier 1 (sell_first): offer page wired to /book/:slug and /pay/:token.
// Tier 2 (interactive_demo): self-contained interactive workload worksheet at /app/:slug.
// Tier 3 (full_mvp): standalone zero-dependency Node HTTP app bundle ready for container deploy.

import { z } from 'zod';
import { config } from '../core/config';
import { all, getActiveHypothesis, getTest, insert, insertIfAbsent, newId, now, one, run, tx } from '../core/db';
import { generateJson as defaultGenerateJson, type CostSink } from '../model/llm';
import { log } from '../core/log';
import { escapeHtml } from '../market/page-template';
import { ensureMiniCompany } from './catalog';
import { companyCostSink } from './cost';
import { generateMiniCompanyDockerFiles } from './docker-sandbox';

export const mvpSpecSchema = z.object({
  archetype: z
    .enum(['intake_triage', 'audit_grader', 'quote_builder', 'roi_worksheet'])
    .optional(),
  productTitle: z.string().min(3).max(80),
  headline: z.string().min(5).max(140),
  subheadline: z.string().min(10).max(260),
  widgetTitle: z.string().min(3).max(90),
  widgetDescription: z.string().min(5).max(240),
  inputs: z
    .array(
      z.object({
        key: z.string().min(2).max(24),
        label: z.string().min(2).max(80),
        defaultValue: z.number().min(0).max(1_000_000),
        unit: z.string().min(1).max(24),
      }),
    )
    .length(3),
  outputUnit: z.string().min(2).max(40),
  formulaMode: z.enum(['multiply_hourly', 'sum_weighted', 'savings_pct']).optional(),
  triageRules: z
    .array(
      z.object({
        keyword: z.string().min(2).max(40),
        category: z.string().min(2).max(50),
        priority: z.enum(['P1', 'P2', 'P3']),
        sla: z.string().min(2).max(40),
        responseTemplate: z.string().min(5).max(240),
      }),
    )
    .max(6)
    .optional(),
  sampleRequest: z
    .object({
      title: z.string().min(3).max(120),
      body: z.string().min(10).max(600),
    })
    .optional(),
  auditCriteria: z
    .array(
      z.object({
        label: z.string().min(3).max(120),
        weight: z.number().min(1).max(50),
        recommendation: z.string().min(5).max(200),
      }),
    )
    .max(8)
    .optional(),
  quoteItems: z
    .array(
      z.object({
        label: z.string().min(2).max(80),
        unitPriceUsd: z.number().min(0).max(100_000),
        defaultQty: z.number().min(0).max(10_000),
        unit: z.string().min(1).max(24),
      }),
    )
    .max(6)
    .optional(),
  steps: z.array(z.object({ title: z.string().min(2).max(80), detail: z.string().min(5).max(220) })).min(2).max(4),
  sampleChecklist: z.array(z.string().min(3).max(140)).min(3).max(5),
  ctaLabel: z.string().min(3).max(60),
});

export type MvpSpec = z.infer<typeof mvpSpecSchema>;

function renderArchetypeWorkspace(spec: MvpSpec): { mainHtml: string; sideHtml: string; scriptBody: string } {
  const archetype = spec.archetype ?? 'roi_worksheet';
  const checklistHtml = spec.sampleChecklist
    .map(
      (item, idx) =>
        `<label class="chk"><input type="checkbox" data-chk="${idx}" ${idx < 2 ? 'checked' : ''}><span>${escapeHtml(item)}</span></label>`,
    )
    .join('\n');

  if (archetype === 'intake_triage') {
    const rules =
      spec.triageRules && spec.triageRules.length > 0
        ? spec.triageRules
        : [
            { keyword: 'urgent', category: 'Emergency Dispatch', priority: 'P1' as const, sla: '15 min', responseTemplate: 'Escalated to on-call lead immediately with 15-minute SLA.' },
            { keyword: 'quote', category: 'New Estimate', priority: 'P2' as const, sla: '2 hours', responseTemplate: 'Routed to estimator queue with scope checklist attached.' },
            { keyword: 'billing', category: 'Billing & Account', priority: 'P3' as const, sla: '1 business day', responseTemplate: 'Assigned to account ops with invoice context.' },
          ];
    const sample = spec.sampleRequest ?? {
      title: 'Urgent after-hours rooftop unit outage',
      body: 'Building B main rooftop unit tripped at 9:15 PM. Need urgent technician dispatch and a quote for replacement relay.',
    };
    const mainHtml = `<div class="card" id="triage-box">
        <h2>${escapeHtml(spec.widgetTitle)}</h2>
        <p class="muted">${escapeHtml(spec.widgetDescription)}</p>
        <div class="inputs">
          <label class="inp"><span>Incoming Request Subject</span><input type="text" id="tr-title" value="${escapeHtml(sample.title)}"></label>
          <label class="inp"><span>Request Details / Transcript</span><textarea id="tr-body" rows="4">${escapeHtml(sample.body)}</textarea></label>
        </div>
        <div class="ctas" style="margin-top:14px">
          <button type="button" class="btn btn-primary" id="tr-run">Run Live Triage</button>
          <button type="button" class="btn" id="tr-save">Save to Queue</button>
        </div>
        <div class="result" id="tr-out"></div>
      </div>`;
    const sideHtml = `<div class="card" id="chk-box">
        <h2>Active Routing Rules (${rules.length})</h2>
        <p class="muted">Live keyword &amp; SLA rules applied to every incoming request:</p>
        <div class="checks">${rules
          .map((r) => `<div class="rule-row"><span class="pill">${escapeHtml(r.priority)}</span> <b>${escapeHtml(r.category)}</b> · SLA ${escapeHtml(r.sla)} <small class="muted">(${escapeHtml(r.keyword)})</small></div>`)
          .join('')}</div>
      </div>`;
    const scriptBody = `(function(){
      var rules=${JSON.stringify(rules)};
      var titleEl=document.getElementById('tr-title');
      var bodyEl=document.getElementById('tr-body');
      var out=document.getElementById('tr-out');
      function triage(){
        var text=((titleEl.value||'')+' '+(bodyEl.value||'')).toLowerCase();
        var match=rules.find(function(r){return text.indexOf(r.keyword.toLowerCase())!==-1;})||rules[rules.length-1];
        out.innerHTML='<div class="muted" style="margin:0">Matched Route · SLA '+match.sla+'</div>'+
          '<div class="result-num">'+match.priority+' — '+match.category+'</div>'+
          '<p style="margin:8px 0 0;font-size:14px"><b>Draft reply:</b> '+match.responseTemplate+'</p>';
        return match;
      }
      document.getElementById('tr-run').addEventListener('click',triage);
      document.getElementById('tr-save').addEventListener('click',function(){
        var m=triage();
        fetch('/api/submissions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({archetype:'intake_triage',title:titleEl.value,body:bodyEl.value,route:m.category,priority:m.priority})})
          .then(function(r){return r.ok?r.json():null;})
          .then(function(d){out.innerHTML+='<div class="muted" style="margin-top:8px">'+(d&&d.id?'Saved to live queue ('+d.id+').':'Preview mode: connect standalone container to persist.')+'</div>';})
          .catch(function(){out.innerHTML+='<div class="muted" style="margin-top:8px">Preview mode: deploy container to persist submissions.</div>';});
      });
      triage();
    })();`;
    return { mainHtml, sideHtml, scriptBody };
  }

  if (archetype === 'audit_grader') {
    const criteria =
      spec.auditCriteria && spec.auditCriteria.length > 0
        ? spec.auditCriteria
        : spec.sampleChecklist.map((label, i) => ({
            label,
            weight: Math.max(10, 25 - i * 3),
            recommendation: `Implement standard operating workflow for: ${label}`,
          }));
    const mainHtml = `<div class="card" id="audit-box">
        <h2>${escapeHtml(spec.widgetTitle)}</h2>
        <p class="muted">${escapeHtml(spec.widgetDescription)}</p>
        <div class="checks">${criteria
          .map(
            (c, i) =>
              `<label class="chk"><input type="checkbox" data-aud="${i}" ${i < 2 ? 'checked' : ''}><span><b>${escapeHtml(c.label)}</b> <small class="muted">(${c.weight} pts)</small></span></label>`,
          )
          .join('\n')}</div>
        <div class="result">
          <div class="muted" style="margin:0">Operational Readiness Score</div>
          <div class="result-num" id="aud-grade">—</div>
        </div>
      </div>`;
    const sideHtml = `<div class="card" id="aud-gaps-box">
        <h2>Prioritized Gap Roadmap</h2>
        <p class="muted">Unchecked items ranked by impact:</p>
        <div id="aud-gaps" class="checks"></div>
        <div class="ctas" style="margin-top:14px"><button type="button" class="btn" id="aud-copy">Copy Audit Report</button></div>
      </div>`;
    const scriptBody = `(function(){
      var criteria=${JSON.stringify(criteria)};
      var boxes=Array.from(document.querySelectorAll('#audit-box input[type=checkbox]'));
      var gradeEl=document.getElementById('aud-grade');
      var gapsEl=document.getElementById('aud-gaps');
      var lastReport='';
      function update(){
        var total=criteria.reduce(function(s,c){return s+c.weight;},0)||1;
        var earned=0; var gaps=[];
        boxes.forEach(function(b,i){if(b.checked)earned+=criteria[i].weight; else gaps.push(criteria[i]);});
        var pct=Math.round((earned/total)*100);
        var letter=pct>=90?'A':pct>=80?'B':pct>=70?'C':pct>=60?'D':'F';
        gradeEl.textContent=letter+' ('+pct+'/100)';
        gapsEl.innerHTML=gaps.length?gaps.map(function(g){return '<div class="rule-row"><b>-'+g.weight+' pts:</b> '+g.recommendation+'</div>';}).join(''):'<div class="muted">All readiness criteria met.</div>';
        lastReport='Readiness Grade: '+letter+' ('+pct+'/100)\\nGaps:\\n'+gaps.map(function(g){return '- '+g.recommendation;}).join('\\n');
      }
      boxes.forEach(function(b){b.addEventListener('change',update);});
      document.getElementById('aud-copy').addEventListener('click',function(){if(navigator.clipboard)navigator.clipboard.writeText(lastReport);});
      update();
    })();`;
    return { mainHtml, sideHtml, scriptBody };
  }

  if (archetype === 'quote_builder') {
    const items =
      spec.quoteItems && spec.quoteItems.length > 0
        ? spec.quoteItems
        : spec.inputs.map((inp, i) => ({
            label: inp.label,
            unitPriceUsd: (i + 1) * 150,
            defaultQty: Math.max(1, Math.min(20, Math.round(inp.defaultValue))),
            unit: inp.unit,
          }));
    const mainHtml = `<div class="card" id="quote-box">
        <h2>${escapeHtml(spec.widgetTitle)}</h2>
        <p class="muted">${escapeHtml(spec.widgetDescription)}</p>
        <div class="inputs">${items
          .map(
            (it, i) => `<label class="inp">
              <span>${escapeHtml(it.label)} <small>($${it.unitPriceUsd.toLocaleString()}/${escapeHtml(it.unit)})</small></span>
              <input type="number" min="0" max="10000" step="1" data-q="${i}" value="${Number(it.defaultQty)}">
            </label>`,
          )
          .join('\n')}</div>
        <div class="result">
          <div class="muted" style="margin:0">Instant Itemized Estimate</div>
          <div class="result-num" id="q-total">—</div>
        </div>
      </div>`;
    const sideHtml = `<div class="card" id="chk-box">
        <h2>Included Deliverables</h2>
        <p class="muted">Toggle scope items included in this proposal:</p>
        <div class="checks">${checklistHtml}</div>
      </div>`;
    const scriptBody = `(function(){
      var items=${JSON.stringify(items)};
      var inputs=Array.from(document.querySelectorAll('#quote-box input[type=number]'));
      var totalEl=document.getElementById('q-total');
      function update(){
        var sum=inputs.reduce(function(acc,el,i){return acc+Math.max(0,Number(el.value)||0)*items[i].unitPriceUsd;},0);
        totalEl.textContent='$'+sum.toLocaleString(undefined,{maximumFractionDigits:0})+' USD';
      }
      inputs.forEach(function(el){el.addEventListener('input',update);});
      update();
    })();`;
    return { mainHtml, sideHtml, scriptBody };
  }

  // Default: roi_worksheet with explicit formulaMode (backward-compatible with existing tests)
  const fieldsHtml = spec.inputs
    .map(
      (inp, idx) => `<label class="inp">
        <span>${escapeHtml(inp.label)} <small>(${escapeHtml(inp.unit)})</small></span>
        <input type="number" min="0" max="1000000" step="any" data-idx="${idx}" value="${Number(inp.defaultValue)}">
      </label>`,
    )
    .join('\n');
  const formulaMode = spec.formulaMode ?? 'multiply_hourly';
  const formulaDesc =
    formulaMode === 'sum_weighted'
      ? 'Weighted sum of entered inputs scaled by selected scope'
      : formulaMode === 'savings_pct'
        ? 'Input 1 × Input 2 × (Input 3 / 100), scaled by selected scope'
        : 'Input 1 × Input 2 × Input 3 ÷ 60, scaled by selected scope';

  const mainHtml = `<div class="card" id="sim-box">
        <h2>${escapeHtml(spec.widgetTitle)}</h2>
        <p class="muted">${escapeHtml(spec.widgetDescription)}</p>
        <div class="inputs">${fieldsHtml}</div>
        <div class="result">
          <div class="muted" style="margin:0">Illustrative worksheet (${formulaDesc}; reflects only values entered above)</div>
          <div class="result-num" id="sim-out">—</div>
        </div>
      </div>`;
  const sideHtml = `<div class="card" id="chk-box">
        <h2>Workflow Scope</h2>
        <p class="muted">Toggle which stages to include in your pilot run:</p>
        <div class="checks">${checklistHtml}</div>
      </div>`;
  const scriptBody = `(function(){
    var inputs=Array.from(document.querySelectorAll('#sim-box input[type=number]'));
    var checks=Array.from(document.querySelectorAll('#chk-box input[type=checkbox]'));
    var out=document.getElementById('sim-out');
    var unit=${JSON.stringify(spec.outputUnit)};
    var mode=${JSON.stringify(formulaMode)};
    function update(){
      var vals=inputs.map(function(el){return Math.max(0,Number(el.value)||0);});
      var active=checks.filter(function(c){return c.checked;}).length;
      var ratio=checks.length?active/checks.length:1;
      var base=mode==='sum_weighted'?(vals[0]+vals[1]+vals[2]):mode==='savings_pct'?(vals[0]*vals[1]*(vals[2]/100)):(vals[0]*vals[1]*vals[2]/60);
      var score=base*ratio;
      out.textContent=score.toLocaleString(undefined,{maximumFractionDigits:1})+' '+unit+' (worksheet estimate)';
    }
    inputs.forEach(function(el){el.addEventListener('input',update);});
    checks.forEach(function(el){el.addEventListener('change',update);});
    update();
  })();`;
  return { mainHtml, sideHtml, scriptBody };
}

/** Render a self-contained, CSP-hashed interactive prototype/MVP HTML document with zero external dependencies. */
export function renderProductArtifactHtml(
  spec: MvpSpec,
  opts: { companySlug: string; bookingUrl: string; payUrl?: string | null },
): string {
  const { mainHtml, sideHtml, scriptBody } = renderArchetypeWorkspace(spec);
  const archetypeLabel = (spec.archetype ?? 'roi_worksheet').replace(/_/g, ' ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(spec.productTitle)}</title>
<style>
  :root{color-scheme:light;--ink:#111318;--muted:#525866;--bg:#f6f5f0;--card:#ffffff;--line:#dfddd3;--accent:#155eef}
  *{box-sizing:border-box}
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink);line-height:1.55}
  .wrap{max-width:960px;margin:0 auto;padding:40px 20px 72px}
  .hero{margin-bottom:28px}
  .badge{display:inline-block;padding:4px 10px;border-radius:99px;background:#e8efff;color:var(--accent);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
  .pill{display:inline-block;padding:2px 7px;border-radius:6px;background:#eef2ff;color:var(--accent);font-size:11px;font-weight:700}
  h1{font-size:clamp(28px,4.5vw,42px);line-height:1.12;margin:10px 0 10px}
  .lede{font-size:18px;color:var(--muted);max-width:680px;margin:0 0 20px}
  .ctas{display:flex;gap:12px;flex-wrap:wrap}
  .btn{display:inline-block;padding:11px 18px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--ink);font-weight:600;text-decoration:none;font-size:15px;cursor:pointer}
  .btn-primary{background:var(--ink);color:#fff;border-color:var(--ink)}
  .grid{display:grid;grid-template-columns:1.25fr 1fr;gap:20px;margin-top:26px}
  @media(max-width:760px){.grid{grid-template-columns:1fr}}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px}
  .card h2{margin:0 0 6px;font-size:20px}
  .muted{color:var(--muted);font-size:14px;margin:0 0 16px}
  .inputs{display:grid;gap:12px}
  .inp{display:grid;gap:4px;font-size:13px;font-weight:600}
  .inp input,.inp textarea{padding:10px 12px;border:1px solid #cfd4dc;border-radius:8px;font:inherit;font-size:15px}
  .result{margin-top:18px;padding:16px;border-radius:12px;background:#f0f4ff;border:1px solid #d1e0ff}
  .result-num{font-size:26px;font-weight:800;color:var(--accent)}
  .checks{display:grid;gap:8px;margin-top:12px}
  .chk{display:flex;gap:9px;align-items:flex-start;font-size:14px;cursor:pointer}
  .rule-row{padding:8px 10px;border:1px solid var(--line);border-radius:8px;font-size:13px;background:#fafaf8}
  .steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:16px;margin-top:24px}
  .step{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px}
  .step b{display:block;margin-bottom:4px}
</style>
</head>
<body>
  <main class="wrap">
    <section class="hero">
      <span class="badge">${escapeHtml(spec.productTitle)} · ${escapeHtml(archetypeLabel)}</span>
      <h1>${escapeHtml(spec.headline)}</h1>
      <p class="lede">${escapeHtml(spec.subheadline)}</p>
      <div class="ctas">
        <a class="btn btn-primary" href="${escapeHtml(opts.bookingUrl)}">${escapeHtml(spec.ctaLabel)}</a>
        ${opts.payUrl ? `<a class="btn" href="${escapeHtml(opts.payUrl)}">Start Paid Pilot →</a>` : ''}
      </div>
    </section>
    <section class="grid">
      ${mainHtml}
      ${sideHtml}
    </section>
    <section class="steps">
      ${spec.steps.map((s, i) => `<div class="step"><b>${i + 1}. ${escapeHtml(s.title)}</b><span class="muted">${escapeHtml(s.detail)}</span></div>`).join('')}
    </section>
  </main>
  <script>${scriptBody}</script>
</body>
</html>`;
}

/** Generate a zero-dependency standalone Node HTTP server (`product/server.mjs`) for Dockerized deployment. */
export function generateStandaloneProductServerMjs(companyName: string): string {
  return `#!/usr/bin/env node
// Standalone zero-dependency HTTP server for ${companyName}.
// Serves the interactive product/site, /healthz for Docker healthchecks, and records local leads under /data.
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const appHtml = existsSync(join(root, 'product', 'index.html'))
  ? readFileSync(join(root, 'product', 'index.html'), 'utf8')
  : existsSync(join(root, 'site', 'index.html'))
    ? readFileSync(join(root, 'site', 'index.html'), 'utf8')
    : '<h1>Mini-Company Ready</h1>';

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, company: ${JSON.stringify(companyName)} }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/submissions') {
    const dir = process.env.DATA_DIR || '/tmp';
    const file = join(dir, 'submissions.jsonl');
    const items = existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\\n')
          .filter(Boolean)
          .slice(-25)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .filter(Boolean)
      : [];
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ count: items.length, items }));
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/api/submissions' || url.pathname === '/api/leads')) {
    let body = '';
    req.on('data', (c) => { if (body.length < 16384) body += c; });
    req.on('end', () => {
      try {
        const dir = process.env.DATA_DIR || '/tmp';
        mkdirSync(dir, { recursive: true });
        let parsed = null;
        try { parsed = JSON.parse(body || '{}'); } catch { parsed = { raw: body }; }
        const id = 'sub_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const record = { id, at: new Date().toISOString(), data: parsed };
        appendFileSync(join(dir, 'submissions.jsonl'), JSON.stringify(record) + '\\n');
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, id, at: record.at }));
      } catch (err) {
        console.error(JSON.stringify({ level: 'error', msg: 'failed to write submission', error: String(err) }));
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Could not record submission' }));
      }
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' });
  res.end(appHtml);
});

server.listen(port, host, () => {
  console.log(JSON.stringify({ msg: 'mini-company listening', company: ${JSON.stringify(companyName)}, host, port }));
});
`;
}

export async function buildCompanyProductArtifact(
  testId: string,
  opts: {
    tier?: 'sell_first' | 'interactive_demo' | 'full_mvp';
    payUrl?: string | null;
    generateJson?: typeof defaultGenerateJson;
  } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const tier = opts.tier ?? bp.build_mode ?? 'interactive_demo';
  const hyp = await getActiveHypothesis(testId);
  const notes = await all<{ kind: string; claim: string }>(
    "SELECT kind, claim FROM research_notes WHERE test_id = ? AND confidence = 'sourced' ORDER BY created_at DESC LIMIT 10",
    testId,
  );

  const sink = await companyCostSink(testId, 'product-builder', { tier });

  const gen = opts.generateJson ?? defaultGenerateJson;
  let spec: z.infer<typeof mvpSpecSchema>;
  try {
    spec = await gen({
      ctx: sink,
      playbook: 'mvp-builder',
      modelOverride: bp.model_smart ?? undefined,
      vendorOverride: bp.model_provider,
      baseUrlOverride: bp.model_base_url ?? undefined,
      input: {
        company_name: bp.display_name,
        north_star: bp.north_star,
        style_guide: bp.style_guide,
        tier,
        idea: test.idea,
        hypothesis: hyp ? { icp: hyp.icp.summary, pain: hyp.pain, offer: hyp.offer } : null,
        sourced_buyer_notes: notes,
      },
      schema: mvpSpecSchema,
    });
  } finally {
    await sink.release();
  }

  const baseSlug = `${test.slug}-app`;
  let slug = baseSlug;
  for (let i = 2; await one('SELECT 1 AS x FROM product_artifacts WHERE slug = ?', slug); i++) {
    slug = `${baseSlug}-${i}`;
  }

  const bookingUrl = `${config.publicBaseUrl}/book/${encodeURIComponent(test.slug)}`;
  const invoice = await one<{ token: string }>("SELECT token FROM billing_invoices WHERE test_id = ? AND status <> 'void' ORDER BY created_at DESC LIMIT 1", testId);
  const payUrl = opts.payUrl ?? (invoice ? `${config.publicBaseUrl}/pay/${encodeURIComponent(invoice.token)}` : null);

  const html = renderProductArtifactHtml(spec, { companySlug: test.slug, bookingUrl, payUrl });
  const dockerFiles = generateMiniCompanyDockerFiles({
    slug: test.slug,
    displayName: bp.display_name,
    modelProvider: bp.model_provider,
  });
  const files: Record<string, string> = {
    'product/index.html': html,
    'product/server.mjs': generateStandaloneProductServerMjs(bp.display_name),
    'package.json': JSON.stringify(
      {
        name: test.slug,
        version: '0.1.0',
        type: 'module',
        license: 'MIT',
        scripts: { start: 'node product/server.mjs' },
      },
      null,
      2,
    ),
    ...dockerFiles,
  };

  const id = newId('art');
  const publicUrl = `${config.publicBaseUrl}/app/${encodeURIComponent(slug)}`;

  await tx(async () => {
    await run("UPDATE product_artifacts SET status = 'retired' WHERE test_id = ? AND status = 'live'", testId);
    await insertIfAbsent('product_artifacts', {
      id,
      workspace_id: bp.workspace_id,
      test_id: testId,
      tier,
      slug,
      title: spec.productTitle,
      summary: spec.subheadline,
      spec_json: JSON.stringify(spec),
      html_bundle: html,
      files_json: JSON.stringify(files),
      deploy_url: publicUrl,
      status: 'live',
      created_at: now(),
    });
  });

  return { id, slug, tier, title: spec.productTitle, url: publicUrl, files: Object.keys(files), spec };
}

export async function getLiveProductArtifactBySlug(slug: string): Promise<{ id: string; test_id: string; html_bundle: string; title: string } | undefined> {
  if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(slug)) return undefined;
  return one("SELECT id, test_id, html_bundle, title FROM product_artifacts WHERE slug = ? AND status = 'live'", slug);
}

export async function listProductArtifacts(testId: string) {
  const rows = await all<any>('SELECT id, tier, slug, title, summary, deploy_url, status, created_at, files_json FROM product_artifacts WHERE test_id = ? ORDER BY created_at DESC', testId);
  return rows.map(({ files_json, ...r }) => ({ ...r, files: Object.keys(JSON.parse(files_json || '{}')) }));
}
