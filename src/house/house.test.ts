import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb, insert, newId, now, one, run } from '../core/db';
import { createTest } from '../core/engine';
import { ensureMiniCompany } from '../company/catalog';
import { ensureHouseInstructions, entityTimeline, houseStats, ingestHouseEvent, searchHouse, syncCompanyToHouse } from './log';
import { runHouseReader } from './reader';
import { runHouseResident } from './resident';
import { renderHousePageHtml } from './router';

after(closeDb);

test('1. House unified log ingests & mirrors mail, calls, signals whole with real identities and builds entity timelines', async () => {
  const t = await createTest('Commercial HVAC emergency intake automation', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'HouseHVAC' });

  const ts = now();
  const pid = newId('p');
  await insert('prospects', {
    id: pid,
    test_id: t.id,
    source: 'manual',
    source_id: pid,
    email: 'maria@lakefront-hvac.example',
    first_name: 'Maria',
    company: 'Lakefront HVAC',
    created_at: ts,
  });
  await insert('messages', {
    id: newId('m'),
    test_id: t.id,
    prospect_id: pid,
    direction: 'in',
    channel: 'email',
    subject: 'Re: After-hours dispatch',
    body: 'Yes — we missed 4 emergency calls last weekend. Can we talk Thursday?',
    status: 'received',
    classification: 'positive',
    created_at: ts,
  });

  const sync1 = await syncCompanyToHouse(t.id);
  assert.ok(sync1.ingested >= 1);
  // Idempotent second sync adds zero duplicates
  const sync2 = await syncCompanyToHouse(t.id);
  assert.equal(sync2.ingested, 0);
  assert.equal(sync2.totalEvents, sync1.totalEvents);

  const found = await searchHouse(t.id, 'missed 4 emergency calls');
  assert.equal(found.events.length, 1);
  assert.equal(found.events[0].actor_identity, 'maria@lakefront-hvac.example');

  const tl = await entityTimeline(t.id, 'maria@lakefront-hvac.example');
  assert.equal(tl.events.length, 1);
  assert.match(tl.events[0].body, /missed 4 emergency calls/);
});

test('2. House Reader reads EVERY unread event (nothing sampled), writes notes when warranted, and marks read_at', async () => {
  const t = await createTest('House Reader full-inflow test', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'ReaderCo' });

  await ingestHouseEvent({
    workspaceId: t.workspace_id,
    testId: t.id,
    source: 'mail',
    kind: 'email_received',
    externalId: 'mail-1',
    actorIdentity: 'buyer@clinic.example',
    subject: 'Interested in pilot',
    body: 'We want to run a 14-day pilot next Monday.',
  });
  await ingestHouseEvent({
    workspaceId: t.workspace_id,
    testId: t.id,
    source: 'product',
    kind: 'ping',
    externalId: 'ping-1',
    actorIdentity: null,
    subject: 'health',
    body: 'ok',
  });

  let calls = 0;
  const res = await runHouseReader(t.id, {
    generateJson: (async (args: any) => {
      calls++;
      if (args.input.source === 'mail') {
        return { warrantNote: true, kind: 'signal', entityKey: 'buyer@clinic.example', note: 'Buyer requested 14-day pilot starting Monday.' };
      }
      return { warrantNote: false, kind: 'signal', entityKey: null, note: null };
    }) as any,
  });

  assert.equal(calls, 2, 'Reader must read every unread event with zero sampling');
  assert.equal(res.readCount, 2);
  assert.equal(res.notesWritten, 1);

  const stats = await houseStats(t.id);
  assert.equal(stats.unreadEvents, 0);
  assert.equal(stats.totalNotes, 1);
});

test('3. House Resident runs with all traced tools, rewrites reader instructions, enforces read-only SQL, and gates outward actions', async () => {
  const t = await createTest('House Resident & traced tools test', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'ResidentCo' });
  await run("UPDATE company_blueprints SET autonomy_mode = 'review' WHERE test_id = ?", t.id);

  const instrs = await ensureHouseInstructions(t.id);
  assert.ok(instrs.some((i) => i.slug === 'reader'));
  assert.ok(instrs.some((i) => i.slug === 'what-is-working'));

  await ingestHouseEvent({
    workspaceId: t.workspace_id,
    testId: t.id,
    source: 'mail',
    kind: 'email_received',
    externalId: 'reply-42',
    actorIdentity: 'ops@acme-freight.example',
    subject: 'Re: Detention billing',
    body: 'Send over a quick booking link for Tuesday afternoon.',
  });

  const runRes = await runHouseResident(t.id, 'what-is-working', {
    syncFirst: false,
    runAgent: (async (args: any) => {
      const byName = new Map<string, any>(args.tools.map((tool: any) => [tool.name, tool]));

      // 1. Search house
      const sRaw = JSON.parse(await byName.get('search_house').run({ query: 'Detention billing' }));
      assert.equal(sRaw.events.length, 1);

      // 2. Read-only SQL works & blocks DROP/DELETE
      const sqlOk = JSON.parse(await byName.get('query_house_sql').run({ sql: 'SELECT source, kind FROM house_events WHERE test_id = $1' }));
      assert.equal(sqlOk.rowCount, 1);
      const sqlBlocked = JSON.parse(await byName.get('query_house_sql').run({ sql: 'DELETE FROM house_events WHERE test_id = $1' }));
      assert.match(sqlBlocked.error, /SELECT/i);

      // 3. Rewrite reader instruction -> bumps version to 2
      const rw = JSON.parse(await byName.get('rewrite_instruction').run({
        slug: 'reader',
        content: '# Updated Reader v2\nAlways prioritize detention billing replies with explicit booking requests.',
      }));
      assert.equal(rw.version, 2);

      // 4. Propose outward action -> held in review mode (never auto-sent)
      const prop = JSON.parse(await byName.get('propose_outward_action').run({
        kind: 'reply_booking',
        channel: 'email',
        recipient: 'ops@acme-freight.example',
        title: 'Re: Detention billing',
        body: 'Tuesday at 2 PM works — here is the booking link.',
        why: 'Prospect asked for Tuesday afternoon booking link',
      }));
      assert.equal(prop.status, 'waiting');
      assert.equal(prop.autonomyMode, 'review');

      return {
        summary: 'Audited log, updated reader v2, and queued booking reply for approval.',
        actionsProposed: 1,
        notesWritten: 0,
        instructionsRewritten: ['reader'],
      };
    }) as any,
  });

  assert.equal(runRes.toolCalls, 5);
  const traces = await all<any>('SELECT * FROM house_traces WHERE run_id = ? ORDER BY seq ASC', runRes.runId);
  assert.equal(traces.length, 5, 'Every tool call must be recorded verbatim in house_traces');

  const updatedReader = await one<{ version: number; updated_by: string }>(
    "SELECT version, updated_by FROM house_instructions WHERE test_id = ? AND slug = 'reader'",
    t.id,
  );
  assert.equal(updatedReader?.version, 2);
  assert.equal(updatedReader?.updated_by, 'resident:what-is-working');

  const html = await renderHousePageHtml(t.id);
  assert.match(html, /The House/);
  assert.match(html, /what-is-working/);
});
