// Preemptive 4-slide executive briefs (/briefs/:token): cited research and workflow teardowns that
// promote contacts in the CRM Warm Graph (cold -> gifted -> warm) when a non-bot viewer opens the brief.

import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from '../core/config';
import { all, getActiveHypothesis, getTest, insert, insertIfAbsent, newId, now, one, run, tx, update } from '../core/db';
import { generateJson as defaultGenerateJson, type CostSink } from '../model/llm';
import { log } from '../core/log';
import { escapeHtml } from '../market/page-template';
import { ensureMiniCompany } from './catalog';
import { companyCostSink } from './cost';

export interface BriefSlide {
  kicker: string;
  title: string;
  summary: string;
  bullets: string[];
  callout: string | null;
}

export interface BriefSource {
  title: string;
  url: string;
}

export const freeWorkSchema = z.object({
  headline: z.string().min(5).max(160),
  subheadline: z.string().min(5).max(260),
  ctaLabel: z.string().min(3).max(60),
  slides: z
    .array(
      z.object({
        kicker: z.string().min(2).max(50),
        title: z.string().min(3).max(120),
        summary: z.string().min(10).max(400),
        bullets: z.array(z.string().min(3).max(240)).min(2).max(5),
        callout: z.string().max(220).nullable(),
      }),
    )
    .length(4),
  citedUrls: z.array(z.string()).max(8),
});

export async function buildFreeWorkBrief(
  testId: string,
  input: {
    targetOrg: string;
    targetPerson?: string;
    targetEmail?: string;
    targetDomain?: string;
    prospectId?: string;
    contextNotes?: string;
    queueForSwipe?: boolean;
  },
  opts: { generateJson?: typeof defaultGenerateJson } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const hyp = await getActiveHypothesis(testId);
  const notes = await all<{ claim: string; source_url: string | null; source_title: string | null }>(
    "SELECT claim, source_url, source_title FROM research_notes WHERE test_id = ? AND confidence = 'sourced' ORDER BY created_at DESC LIMIT 12",
    testId,
  );
  const signals = await all<{ title: string; evidence_quote: string; source_url: string | null }>(
    'SELECT title, evidence_quote, source_url FROM company_signals WHERE test_id = ? AND (lower(actor_company) = ? OR actor_domain = ?) ORDER BY created_at DESC LIMIT 5',
    testId,
    input.targetOrg.trim().toLowerCase(),
    (input.targetDomain ?? '').trim().toLowerCase(),
  );

  const validSources = new Map<string, string>();
  for (const n of notes) if (n.source_url) validSources.set(n.source_url, n.source_title || n.source_url);
  for (const s of signals) if (s.source_url) validSources.set(s.source_url, s.title);

  const sink = await companyCostSink(testId, 'free-work', { org: input.targetOrg });

  const gen = opts.generateJson ?? defaultGenerateJson;
  let drafted: z.infer<typeof freeWorkSchema>;
  try {
    drafted = await gen({
      ctx: sink,
      playbook: 'free-work',
      modelOverride: bp.model_smart ?? undefined,
      vendorOverride: bp.model_provider,
      baseUrlOverride: bp.model_base_url ?? undefined,
      input: {
        our_company: bp.display_name,
        north_star: bp.north_star,
        style_guide: bp.style_guide,
        offer: hyp?.offer ?? test.idea,
        target_org: input.targetOrg,
        target_person: input.targetPerson ?? null,
        extra_context: input.contextNotes ?? null,
        target_signals: signals,
        sourced_facts: notes,
      },
      schema: freeWorkSchema,
    });
  } finally {
    await sink.release();
  }

  // Only URLs actually present in our sourced records can appear as cited sources.
  const sources: BriefSource[] = drafted.citedUrls
    .map((u) => u.trim())
    .filter((u) => validSources.has(u))
    .map((url) => ({ url, title: validSources.get(url)! }));

  const token = randomBytes(18).toString('base64url');
  const briefId = newId('fw');
  const bookingUrl = `${config.publicBaseUrl}/book/${encodeURIComponent(test.slug)}`;
  const publicUrl = `${config.publicBaseUrl}/briefs/${encodeURIComponent(token)}`;
  const dedupeKey = (input.targetEmail || input.targetDomain || input.targetOrg).trim().toLowerCase();

  await tx(async () => {
    await insert('free_work_briefs', {
      id: briefId,
      workspace_id: bp.workspace_id,
      test_id: testId,
      prospect_id: input.prospectId ?? null,
      token,
      target_org: input.targetOrg.trim().slice(0, 120),
      target_person: input.targetPerson?.trim().slice(0, 120) || null,
      headline: drafted.headline,
      subheadline: drafted.subheadline,
      slides_json: JSON.stringify(drafted.slides),
      sources_json: JSON.stringify(sources),
      cta_label: drafted.ctaLabel,
      cta_url: bookingUrl,
      views_count: 0,
      first_viewed_at: null,
      last_viewed_at: null,
      created_at: now(),
    });

    // Upgrade or create CRM contact as 'gifted' in the Warm Graph!
    const existing = await one<{ id: string; warmth: string }>(
      'SELECT id, warmth FROM company_crm_contacts WHERE test_id = ? AND dedupe_key = ?',
      testId,
      dedupeKey,
    );
    if (existing) {
      if (existing.warmth === 'cold') {
        await update('company_crm_contacts', existing.id, {
          warmth: 'gifted',
          next_step: `Share free-work brief (${publicUrl})`,
          last_touch_at: now(),
          updated_at: now(),
        });
      }
    } else {
      await insertIfAbsent('company_crm_contacts', {
        id: newId('crm'),
        workspace_id: bp.workspace_id,
        test_id: testId,
        dedupe_key: dedupeKey,
        name: input.targetPerson ?? input.targetOrg,
        title: null,
        company: input.targetOrg,
        domain: input.targetDomain ?? null,
        email: input.targetEmail ?? null,
        social_handle: null,
        warmth: 'gifted',
        deal_value_cents: 0,
        next_step: `Share free-work brief (${publicUrl})`,
        notes_json: JSON.stringify([{ at: now(), note: `Built 4-slide brief: ${drafted.headline}` }]),
        last_touch_at: now(),
        created_at: now(),
        updated_at: now(),
      });
    }

    if (input.queueForSwipe !== false) {
      const greeting = input.targetPerson ? `Hi ${input.targetPerson.split(' ')[0]},` : `Hi ${input.targetOrg} team,`;
      const giftEmail = `${greeting}\n\nPut together a 4-slide architectural brief on ${input.targetOrg} (${drafted.headline}): ${publicUrl}\n\nNo pitch attached — figured it might be useful. Open to a 15-min walkthrough if it hits close to home?\n\nReply "no" anytime to opt out.`;
      await insert('swipe_items', {
        id: newId('swp'),
        workspace_id: bp.workspace_id,
        test_id: testId,
        agent_id: null,
        approval_id: null,
        kind: 'free_work_gift',
        channel: 'email',
        recipient: input.targetEmail || input.targetOrg,
        title: `Gift 4-slide brief to ${input.targetOrg}`,
        body: giftEmail,
        why: `Preemptive free work (${sources.length} cited sources) converts cold targets into warm replies.`,
        evidence_url: sources[0]?.url ?? publicUrl,
        payload_json: JSON.stringify({ briefId, token, publicUrl }),
        status: 'waiting',
        skip_reason: null,
        edited_body: null,
        decided_at: null,
        created_at: now(),
      });
    }
  });

  return { id: briefId, token, url: publicUrl, headline: drafted.headline, slides: drafted.slides, sources };
}

/** Record a human view on `/briefs/:token`, promote CRM warmth from `cold`/`gifted` -> `warm`, and render HTML. */
export async function renderFreeWorkBriefByToken(token: string, opts: { isBot?: boolean } = {}): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await one<any>('SELECT * FROM free_work_briefs WHERE token = ?', token);
  if (!row) return null;

  if (!opts.isBot) {
    const t = now();
    await tx(async () => {
      await run(
        'UPDATE free_work_briefs SET views_count = views_count + 1, first_viewed_at = COALESCE(first_viewed_at, ?), last_viewed_at = ? WHERE id = ?',
        t,
        t,
        row.id,
      );
      await run(
        "UPDATE company_crm_contacts SET warmth = 'warm', last_touch_at = ?, updated_at = ? WHERE test_id = ? AND lower(company) = ? AND warmth IN ('cold', 'gifted')",
        t,
        t,
        row.test_id,
        String(row.target_org).toLowerCase(),
      );
    });
  }

  const bp = await one<{ display_name: string }>('SELECT display_name FROM company_blueprints WHERE test_id = ?', row.test_id);
  const slides = JSON.parse(row.slides_json || '[]') as BriefSlide[];
  const sources = JSON.parse(row.sources_json || '[]') as BriefSource[];
  const brand = bp?.display_name || 'Executive Brief';

  const slideHtml = slides
    .map(
      (s, i) => `<article class="slide" data-slide="${i}">
      <div class="slide-top"><span class="kicker">${escapeHtml(s.kicker)}</span><span class="num">0${i + 1} / 0${slides.length}</span></div>
      <h2>${escapeHtml(s.title)}</h2>
      <p class="summary">${escapeHtml(s.summary)}</p>
      <ul>${s.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>
      ${s.callout ? `<div class="callout">${escapeHtml(s.callout)}</div>` : ''}
    </article>`,
    )
    .join('\n');

  const sourcesHtml = sources.length
    ? `<footer class="sources"><h3>Verified public sources</h3><ol>${sources
        .map((s) => `<li><a href="${escapeHtml(s.url)}" rel="noopener noreferrer nofollow">${escapeHtml(s.title)}</a></li>`)
        .join('')}</ol></footer>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(row.target_org)} — ${escapeHtml(row.headline)}</title>
<style>
  :root{color-scheme:light;--ink:#111318;--muted:#525866;--bg:#f7f6f2;--card:#ffffff;--line:#e2e0d8;--accent:#155eef}
  *{box-sizing:border-box}
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink);line-height:1.55}
  .shell{max-width:880px;margin:0 auto;padding:36px 20px 64px}
  header{border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:24px;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;align-items:flex-end}
  .eyebrow{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);font-weight:600}
  h1{margin:6px 0 8px;font-size:clamp(24px,4vw,34px);line-height:1.18}
  .sub{margin:0;color:var(--muted);max-width:640px}
  .actions{display:flex;gap:10px;align-items:center}
  .btn{display:inline-block;padding:9px 15px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);text-decoration:none;font-size:14px;font-weight:600;cursor:pointer}
  .btn-primary{background:var(--ink);color:#fff;border-color:var(--ink)}
  .deck{display:grid;gap:18px}
  .slide{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px 28px;box-shadow:0 1px 3px rgba(0,0,0,.03)}
  .slide-top{display:flex;justify-content:space-between;font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin-bottom:8px}
  .kicker{color:var(--accent);font-weight:700}
  .slide h2{margin:0 0 10px;font-size:21px}
  .summary{margin:0 0 14px;color:var(--muted)}
  ul{margin:0;padding-left:20px;display:grid;gap:7px}
  .callout{margin-top:16px;padding:12px 14px;background:#f0f4ff;border-left:3px solid var(--accent);border-radius:6px;font-size:14px;font-weight:500}
  .sources{margin-top:28px;padding-top:18px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
  .sources h3{margin:0 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.06em}
  @media print{body{background:#fff}.actions{display:none}.slide{break-inside:avoid;box-shadow:none;margin-bottom:14px}}
</style>
</head>
<body>
  <main class="shell">
    <header>
      <div>
        <div class="eyebrow">Prepared for ${escapeHtml(row.target_org)} · by ${escapeHtml(brand)}</div>
        <h1>${escapeHtml(row.headline)}</h1>
        <p class="sub">${escapeHtml(row.subheadline)}</p>
      </div>
      <div class="actions">
        <button type="button" class="btn" id="print-btn">Save PDF</button>
        ${row.cta_url ? `<a class="btn btn-primary" href="${escapeHtml(row.cta_url)}">${escapeHtml(row.cta_label)}</a>` : ''}
      </div>
    </header>
    <section class="deck">${slideHtml}</section>
    ${sourcesHtml}
  </main>
  <script>document.getElementById('print-btn')?.addEventListener('click',function(){window.print();});</script>
</body>
</html>`;
}

export async function listFreeWorkBriefs(testId: string) {
  const rows = await all<any>('SELECT * FROM free_work_briefs WHERE test_id = ? ORDER BY created_at DESC LIMIT 50', testId);
  return rows.map((r) => ({
    ...r,
    url: `${config.publicBaseUrl}/briefs/${encodeURIComponent(r.token)}`,
    slides: JSON.parse(r.slides_json || '[]'),
    sources: JSON.parse(r.sources_json || '[]'),
  }));
}
