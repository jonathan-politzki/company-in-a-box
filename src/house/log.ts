// The House — Primitive 1: One unified, append-only log, whole, with real identities.
// Every event the company sees (mail, calls, CRM, payments, site events, signals, agent runs)
// lands in `house_events` intact so the Reader and Residents never work from rationed excerpts.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { all, getTest, insertIfAbsent, newId, now, one } from '../core/db';

export interface HouseEvent {
  id: string;
  workspace_id: string;
  test_id: string;
  source: string;
  kind: string;
  external_id: string;
  actor_identity: string | null;
  subject: string | null;
  body: string;
  metadata_json: string;
  occurred_at: string;
  read_at: string | null;
  created_at: string;
}

export interface HouseNote {
  id: string;
  workspace_id: string;
  test_id: string;
  author: string;
  kind: string;
  entity_key: string | null;
  event_id: string | null;
  content: string;
  created_at: string;
}

export interface HouseInstruction {
  id: string;
  workspace_id: string;
  test_id: string;
  slug: string;
  kind: 'reader' | 'goal';
  version: number;
  content: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

const HOUSE_PLAYBOOKS_DIR = join(process.cwd(), 'playbooks', 'house');

/** Seed default reader.md and goal files into `house_instructions` for a company (idempotent). */
export async function ensureHouseInstructions(testId: string): Promise<HouseInstruction[]> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);

  const ts = now();
  const readerPath = join(HOUSE_PLAYBOOKS_DIR, 'reader.md');
  if (existsSync(readerPath)) {
    await insertIfAbsent('house_instructions', {
      id: newId('hin'),
      workspace_id: test.workspace_id,
      test_id: testId,
      slug: 'reader',
      kind: 'reader',
      version: 1,
      content: readFileSync(readerPath, 'utf8'),
      updated_by: 'seed',
      created_at: ts,
      updated_at: ts,
    });
  }

  const goalsDir = join(HOUSE_PLAYBOOKS_DIR, 'goals');
  if (existsSync(goalsDir)) {
    for (const file of readdirSync(goalsDir).sort()) {
      if (!file.endsWith('.md')) continue;
      const slug = file.slice(0, -3);
      await insertIfAbsent('house_instructions', {
        id: newId('hin'),
        workspace_id: test.workspace_id,
        test_id: testId,
        slug,
        kind: 'goal',
        version: 1,
        content: readFileSync(join(goalsDir, file), 'utf8'),
        updated_by: 'seed',
        created_at: ts,
        updated_at: ts,
      });
    }
  }

  return all<HouseInstruction>(
    'SELECT * FROM house_instructions WHERE test_id = ? ORDER BY kind DESC, slug ASC',
    testId,
  );
}

/** Append one raw event into `house_events` whole, idempotently keyed by (test_id, source, external_id). */
export async function ingestHouseEvent(input: {
  workspaceId: string;
  testId: string;
  source: string;
  kind: string;
  externalId: string;
  actorIdentity?: string | null;
  subject?: string | null;
  body: string;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
}): Promise<{ id: string; inserted: boolean }> {
  const id = newId('hev');
  const ts = now();
  const inserted = await insertIfAbsent('house_events', {
    id,
    workspace_id: input.workspaceId,
    test_id: input.testId,
    source: input.source,
    kind: input.kind,
    external_id: input.externalId,
    actor_identity: input.actorIdentity?.trim() || null,
    subject: input.subject?.trim() || null,
    body: input.body,
    metadata_json: JSON.stringify(input.metadata ?? {}),
    occurred_at: input.occurredAt ?? ts,
    read_at: null,
    created_at: ts,
  });
  return { id, inserted };
}

/**
 * Mirror all existing company records (mail, calls, payments, CRM, signals, product events,
 * research notes, swipe actions, and agent runs) whole into `house_events` with real identities.
 * Safe to call repeatedly: every row is deduplicated by (test_id, source, external_id).
 */
export async function syncCompanyToHouse(testId: string): Promise<{ ingested: number; totalEvents: number }> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const ws = test.workspace_id;
  let ingested = 0;

  const add = async (ev: Omit<Parameters<typeof ingestHouseEvent>[0], 'workspaceId' | 'testId'>) => {
    const res = await ingestHouseEvent({ workspaceId: ws, testId, ...ev });
    if (res.inserted) ingested++;
  };

  // 1. Sent & received emails with real prospect identities
  const msgs = await all<any>(
    `SELECT m.*, p.email AS prospect_email, p.first_name AS prospect_name, p.company AS prospect_company
       FROM messages m
       LEFT JOIN prospects p ON p.id = m.prospect_id
      WHERE m.test_id = ?
      ORDER BY m.created_at ASC`,
    testId,
  );
  for (const m of msgs) {
    await add({
      source: 'mail',
      kind: m.direction === 'in' ? 'email_received' : `email_${m.status}`,
      externalId: m.id,
      actorIdentity: m.prospect_email || m.prospect_company || null,
      subject: m.subject || `(no subject)`,
      body: m.body || '',
      metadata: {
        direction: m.direction,
        status: m.status,
        classification: m.classification,
        prospectName: m.prospect_name,
        prospectCompany: m.prospect_company,
        variantId: m.variant_id,
      },
      occurredAt: m.sent_at || m.created_at,
    });
  }

  // 2. Booked calls & call notes
  const calls = await all<any>(
    'SELECT * FROM company_calls WHERE test_id = ?',
    testId,
  );
  for (const c of calls) {
    await add({
      source: 'calendar',
      kind: `call_${c.state}`,
      externalId: c.id,
      actorIdentity: c.prospect_email || c.email || c.prospect_name || c.name || null,
      subject: `Call (${c.state}) with ${c.prospect_name || c.name || c.prospect_email || c.email || 'prospect'}`,
      body: c.notes || `Scheduled slot ${c.slot_start || c.starts_at || ''} (${c.state})`,
      metadata: { state: c.state, slotStart: c.slot_start || c.starts_at, slotEnd: c.slot_end || c.ends_at, prospectId: c.prospect_id },
      occurredAt: c.booked_at || c.starts_at || c.created_at || now(),
    });
  }

  // 3. Verified payments
  const pays = await all<any>(
    'SELECT * FROM payments_received WHERE test_id = ?',
    testId,
  );
  for (const p of pays) {
    await add({
      source: 'payments',
      kind: 'payment_received',
      externalId: `${p.source}:${p.id}`,
      actorIdentity: p.customer_email || null,
      subject: `Payment $${(Number(p.amount_cents || 0) / 100).toFixed(2)} ${(p.currency || 'usd').toUpperCase()}`,
      body: `Verified payment of $${(Number(p.amount_cents || 0) / 100).toFixed(2)} via ${p.source}.`,
      metadata: { amountCents: p.amount_cents, currency: p.currency, source: p.source },
      occurredAt: p.paid_at || p.created_at || now(),
    });
  }

  // 4. Site / product events (signups, clicks, page views)
  const evs = await all<any>('SELECT * FROM events WHERE test_id = ? ORDER BY created_at ASC', testId);
  for (const e of evs) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(e.data_json || '{}');
    } catch {
      parsed = {};
    }
    const actor = typeof parsed.email === 'string' ? parsed.email : null;
    await add({
      source: 'product',
      kind: e.kind,
      externalId: e.id,
      actorIdentity: actor,
      subject: `Product event: ${e.kind}`,
      body: e.data_json || '{}',
      metadata: parsed,
      occurredAt: e.created_at,
    });
  }

  // 5. CRM contacts
  const contacts = await all<any>(
    'SELECT * FROM company_crm_contacts WHERE test_id = ? ORDER BY created_at ASC',
    testId,
  );
  for (const ct of contacts) {
    await add({
      source: 'crm',
      kind: `contact_${ct.warmth || 'cold'}`,
      externalId: ct.id,
      actorIdentity: ct.email || ct.domain || ct.name || null,
      subject: `${ct.name || 'Contact'} (${ct.title || ''} @ ${ct.company || ct.domain || ''})`.trim(),
      body: [ct.next_step, ct.notes].filter(Boolean).join('\n') || `CRM contact (${ct.warmth || 'cold'})`,
      metadata: { email: ct.email, company: ct.company, domain: ct.domain, warmth: ct.warmth },
      occurredAt: ct.updated_at || ct.created_at,
    });
  }

  // 6. Buying signals
  const sigs = await all<any>(
    'SELECT * FROM company_signals WHERE test_id = ? ORDER BY created_at ASC',
    testId,
  );
  for (const s of sigs) {
    await add({
      source: 'signals',
      kind: `signal_grade_${s.grade || 'C'}`,
      externalId: s.id,
      actorIdentity: s.target_domain || s.target_org || null,
      subject: s.title,
      body: [s.summary, s.excerpt, s.source_url].filter(Boolean).join('\n'),
      metadata: { grade: s.grade, sourceUrl: s.source_url, status: s.status },
      occurredAt: s.created_at,
    });
  }

  // 7. Agent actions & outcomes (swipe_items)
  const swipes = await all<any>(
    'SELECT * FROM swipe_items WHERE test_id = ? ORDER BY created_at ASC',
    testId,
  );
  for (const sw of swipes) {
    await add({
      source: 'agent_action',
      kind: `${sw.kind}_${sw.status}`,
      externalId: sw.id,
      actorIdentity: sw.recipient || null,
      subject: sw.title,
      body: sw.edited_body || sw.body || '',
      metadata: { channel: sw.channel, status: sw.status, skipReason: sw.skip_reason, why: sw.why },
      occurredAt: sw.decided_at || sw.created_at,
    });
  }

  const totalRow = await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM house_events WHERE test_id = ?', testId);
  return { ingested, totalEvents: Number(totalRow?.n ?? 0) };
}

/** Case-insensitive full-log search across both `house_events` and `house_notes`. */
export async function searchHouse(
  testId: string,
  query: string,
  limit = 25,
): Promise<{ events: HouseEvent[]; notes: HouseNote[] }> {
  const cap = Math.max(1, Math.min(100, limit));
  const q = `%${query.trim().toLowerCase()}%`;
  const [events, notes] = await Promise.all([
    all<HouseEvent>(
      `SELECT * FROM house_events
        WHERE test_id = ?
          AND (lower(COALESCE(actor_identity, '')) LIKE ?
               OR lower(COALESCE(subject, '')) LIKE ?
               OR lower(body) LIKE ?
               OR lower(source) LIKE ?
               OR lower(kind) LIKE ?)
        ORDER BY occurred_at DESC
        LIMIT ?`,
      testId,
      q,
      q,
      q,
      q,
      q,
      cap,
    ),
    all<HouseNote>(
      `SELECT * FROM house_notes
        WHERE test_id = ?
          AND (lower(COALESCE(entity_key, '')) LIKE ?
               OR lower(content) LIKE ?
               OR lower(kind) LIKE ?)
        ORDER BY created_at DESC
        LIMIT ?`,
      testId,
      q,
      q,
      q,
      cap,
    ),
  ]);
  return { events, notes };
}

/** Full chronological timeline for a person (email/name) or company (domain/name) across every channel. */
export async function entityTimeline(
  testId: string,
  entity: string,
  limit = 50,
): Promise<{ entity: string; events: HouseEvent[]; notes: HouseNote[] }> {
  const cap = Math.max(1, Math.min(200, limit));
  const pattern = `%${entity.trim().toLowerCase()}%`;
  const [events, notes] = await Promise.all([
    all<HouseEvent>(
      `SELECT * FROM house_events
        WHERE test_id = ?
          AND (lower(COALESCE(actor_identity, '')) LIKE ?
               OR lower(COALESCE(subject, '')) LIKE ?
               OR lower(body) LIKE ?)
        ORDER BY occurred_at ASC
        LIMIT ?`,
      testId,
      pattern,
      pattern,
      pattern,
      cap,
    ),
    all<HouseNote>(
      `SELECT * FROM house_notes
        WHERE test_id = ?
          AND (lower(COALESCE(entity_key, '')) LIKE ?
               OR lower(content) LIKE ?)
        ORDER BY created_at ASC
        LIMIT ?`,
      testId,
      pattern,
      pattern,
      cap,
    ),
  ]);
  return { entity, events, notes };
}

/** High-level counts for the `/house` dashboard. */
export async function houseStats(testId: string) {
  const [sources, unread, notes, runs] = await Promise.all([
    all<{ source: string; count: number }>(
      'SELECT source, COUNT(*)::int AS count FROM house_events WHERE test_id = ? GROUP BY source ORDER BY count DESC',
      testId,
    ),
    one<{ n: number }>('SELECT COUNT(*)::int AS n FROM house_events WHERE test_id = ? AND read_at IS NULL', testId),
    one<{ n: number }>('SELECT COUNT(*)::int AS n FROM house_notes WHERE test_id = ?', testId),
    one<{ n: number }>('SELECT COUNT(*)::int AS n FROM house_runs WHERE test_id = ?', testId),
  ]);
  return {
    sources,
    totalEvents: sources.reduce((s, r) => s + Number(r.count), 0),
    unreadEvents: Number(unread?.n ?? 0),
    totalNotes: Number(notes?.n ?? 0),
    totalRuns: Number(runs?.n ?? 0),
  };
}
