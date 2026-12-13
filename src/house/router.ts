// The House HTTP API (/api/house/*) and standalone /house inspector view.
// Runs cleanly alongside the existing engine without importing any rigid stage logic.

import { Hono, type Context } from 'hono';
import { all, newId, now, one, update } from '../core/db';
import { escapeHtml } from '../market/page-template';
import {
  ensureHouseInstructions,
  entityTimeline,
  houseStats,
  ingestHouseEvent,
  searchHouse,
  syncCompanyToHouse,
  type HouseInstruction,
} from './log';
import { runHouseReader } from './reader';
import { runHouseResident } from './resident';

const ws = (c: Context): string => (c.get('workspaceId' as never) as string | undefined) || 'ws_default';

async function findWorkspaceCompany(workspaceId: string, idOrSlug: string) {
  const row = await one<{ id: string; slug: string; workspace_id: string }>(
    'SELECT id, slug, workspace_id FROM tests WHERE workspace_id = ? AND (id = ? OR slug = ?) LIMIT 1',
    workspaceId,
    idOrSlug,
    idOrSlug,
  );
  if (!row) throw Object.assign(new Error(`No company ${idOrSlug}`), { status: 404 });
  return row;
}

export function createHouseApi(): Hono {
  const h = new Hono();

  h.get('/:id/overview', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const [instructions, stats, notes, runs] = await Promise.all([
      ensureHouseInstructions(co.id),
      houseStats(co.id),
      all('SELECT * FROM house_notes WHERE test_id = ? ORDER BY created_at DESC LIMIT 30', co.id),
      all('SELECT * FROM house_runs WHERE test_id = ? ORDER BY started_at DESC LIMIT 20', co.id),
    ]);
    return c.json({ companyId: co.id, slug: co.slug, stats, instructions, notes, runs });
  });

  h.post('/:id/sync', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    return c.json(await syncCompanyToHouse(co.id));
  });

  h.post('/:id/events', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    const res = await ingestHouseEvent({
      workspaceId: co.workspace_id,
      testId: co.id,
      source: String(body?.source || 'manual'),
      kind: String(body?.kind || 'event'),
      externalId: String(body?.externalId || newId('ext')),
      actorIdentity: typeof body?.actorIdentity === 'string' ? body.actorIdentity : null,
      subject: typeof body?.subject === 'string' ? body.subject : null,
      body: String(body?.body || ''),
      metadata: body?.metadata && typeof body.metadata === 'object' ? body.metadata : {},
    });
    return c.json(res, 201);
  });

  h.post('/:id/read', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(await runHouseReader(co.id, { limit: Number(body?.limit || 50) }));
  });

  h.post('/:id/residents/:goalSlug/run', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(
      await runHouseResident(co.id, c.req.param('goalSlug'), {
        directive: typeof body?.directive === 'string' ? body.directive : undefined,
        syncFirst: body?.syncFirst !== false,
      }),
    );
  });

  h.get('/:id/search', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const q = c.req.query('q') || '';
    const limit = Number(c.req.query('limit') || 25);
    return c.json(await searchHouse(co.id, q, limit));
  });

  h.get('/:id/timeline', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const entity = c.req.query('entity') || '';
    if (!entity.trim()) return c.json({ error: 'Provide ?entity=<email-or-domain>' }, 400);
    return c.json(await entityTimeline(co.id, entity, Number(c.req.query('limit') || 50)));
  });

  h.get('/:id/runs/:runId/traces', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const traces = await all(
      'SELECT * FROM house_traces WHERE test_id = ? AND run_id = ? ORDER BY seq ASC',
      co.id,
      c.req.param('runId'),
    );
    return c.json({ runId: c.req.param('runId'), traces });
  });

  h.put('/:id/instructions/:slug', async (c) => {
    const co = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const slug = c.req.param('slug').trim();
    const body = await c.req.json();
    const content = String(body?.content ?? '').trim();
    if (content.length < 20) return c.json({ error: 'Instruction content must be at least 20 characters.' }, 400);

    const existing = await one<HouseInstruction>(
      'SELECT * FROM house_instructions WHERE test_id = ? AND slug = ?',
      co.id,
      slug,
    );
    if (!existing) return c.json({ error: `No instruction "${slug}"` }, 404);
    const nextVer = Number(existing.version) + 1;
    await update('house_instructions', existing.id, {
      content,
      version: nextVer,
      updated_by: 'operator',
      updated_at: now(),
    });
    return c.json({ slug, version: nextVer });
  });

  return h;
}

/** Lightweight HTML inspector page for `/house` showing goals, sources, search, and run traces. */
export async function renderHousePageHtml(testId?: string): Promise<string> {
  const companies = await all<{ id: string; slug: string; idea: string }>(
    'SELECT id, slug, idea FROM tests ORDER BY created_at DESC LIMIT 20',
  );
  const selected = (testId ? companies.find((c) => c.id === testId || c.slug === testId) : companies[0]) ?? null;
  if (!selected) {
    return '<!doctype html><html><body style="font-family:system-ui;padding:40px"><h1>The House</h1><p>No companies created yet. Create one in Studio first.</p></body></html>';
  }

  const [instructions, stats, runs, notes] = await Promise.all([
    ensureHouseInstructions(selected.id),
    houseStats(selected.id),
    all<any>('SELECT * FROM house_runs WHERE test_id = ? ORDER BY started_at DESC LIMIT 12', selected.id),
    all<any>('SELECT * FROM house_notes WHERE test_id = ? ORDER BY created_at DESC LIMIT 15', selected.id),
  ]);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>The House — ${escapeHtml(selected.slug)}</title>
<style>
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#0f1218;color:#f3f4f6;line-height:1.5}
  .wrap{max-width:1080px;margin:0 auto;padding:32px 20px 64px}
  h1{margin:0 0 6px;font-size:28px}
  .muted{color:#9ca3af;font-size:14px}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:22px}
  @media(max-width:780px){.grid{grid-template-columns:1fr}}
  .card{background:#171c26;border:1px solid #273042;border-radius:14px;padding:18px}
  .card h2{margin:0 0 10px;font-size:17px}
  .pill{display:inline-block;padding:3px 9px;border-radius:99px;background:#1f2a40;color:#93c5fd;font-size:12px;margin:2px 4px 2px 0}
  .row{padding:8px 0;border-bottom:1px solid #232a38;font-size:13px}
  .row:last-child{border-bottom:0}
  a{color:#93c5fd;text-decoration:none}
</style>
</head>
<body>
<main class="wrap">
  <h1>The House · ${escapeHtml(selected.slug)}</h1>
  <div class="muted">${escapeHtml(selected.idea)}</div>
  <div style="margin-top:10px">
    ${companies.slice(0, 8).map((c) => `<a class="pill" href="/house?company=${encodeURIComponent(c.id)}">${escapeHtml(c.slug)}</a>`).join('')}
  </div>
  <section class="grid">
    <div class="card">
      <h2>Sources &amp; Unified Log (${stats.totalEvents} events · ${stats.unreadEvents} unread)</h2>
      ${stats.sources.length ? stats.sources.map((s) => `<div class="row"><b>${escapeHtml(s.source)}</b>: ${s.count} events</div>`).join('') : '<div class="muted">No events synced yet. POST /api/house/' + escapeHtml(selected.id) + '/sync</div>'}
    </div>
    <div class="card">
      <h2>Goals &amp; Instructions (${instructions.length})</h2>
      ${instructions.map((g) => `<div class="row"><b>${escapeHtml(g.slug)}</b> <span class="pill">v${g.version}</span> <span class="muted">(${escapeHtml(g.kind)} · by ${escapeHtml(g.updated_by)})</span></div>`).join('')}
    </div>
    <div class="card">
      <h2>Resident Runs &amp; Traces (${runs.length})</h2>
      ${runs.length ? runs.map((r) => `<div class="row"><b>${escapeHtml(r.goal_slug)}</b> <span class="pill">${escapeHtml(r.status)}</span> ${r.tool_calls} tool calls · $${Number(r.cost_usd || 0).toFixed(4)}<div class="muted">${escapeHtml(String(r.summary || ''))}</div></div>`).join('') : '<div class="muted">No resident runs yet.</div>'}
    </div>
    <div class="card">
      <h2>Reader &amp; Resident Notes (${notes.length})</h2>
      ${notes.length ? notes.map((n) => `<div class="row"><span class="pill">${escapeHtml(n.kind)}</span> <b>${escapeHtml(n.entity_key || n.author)}</b><div class="muted">${escapeHtml(n.content)}</div></div>`).join('') : '<div class="muted">No notes written yet.</div>'}
    </div>
  </section>
</main>
</body>
</html>`;
}
