// The House — Primitive 2: The Reader.
// A cheap/fast model reads EVERY new event in `house_events` (nothing is sampled) using the
// live `reader` instruction file, and writes a note in `house_notes` whenever one is warranted.

import { z } from 'zod';
import { all, getTest, insert, newId, now, one, update } from '../core/db';
import { generateJson as defaultGenerateJson } from '../model/llm';
import { ensureMiniCompany } from '../company/catalog';
import { companyCostSink } from '../company/cost';
import { ensureHouseInstructions, type HouseEvent, type HouseInstruction } from './log';

export const readerDecisionSchema = z.object({
  warrantNote: z.boolean().describe('True if this event contains real signal worth recording; false for routine noise.'),
  kind: z.enum(['signal', 'outcome', 'insight', 'warning', 'hypothesis']).default('signal'),
  entityKey: z.string().nullable().describe('Primary real identity (email or company domain) this note applies to, or null.'),
  note: z.string().max(600).nullable().describe('Concise, factual note citing the real identity and what happened. Null when warrantNote is false.'),
});

export interface ReaderRunSummary {
  readCount: number;
  notesWritten: number;
  costUsd: number;
  noteIds: string[];
}

/**
 * Read every unread event for a company (up to `limit` per pass, oldest first; nothing is randomly sampled).
 * Uses the fast/cheap model tier and the company's live `reader` instruction file.
 */
export async function runHouseReader(
  testId: string,
  opts: {
    limit?: number;
    generateJson?: typeof defaultGenerateJson;
  } = {},
): Promise<ReaderRunSummary> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  await ensureHouseInstructions(testId);

  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const unread = await all<HouseEvent>(
    'SELECT * FROM house_events WHERE test_id = ? AND read_at IS NULL ORDER BY occurred_at ASC, created_at ASC LIMIT ?',
    testId,
    limit,
  );
  if (unread.length === 0) return { readCount: 0, notesWritten: 0, costUsd: 0, noteIds: [] };

  const instr = await one<HouseInstruction>(
    "SELECT * FROM house_instructions WHERE test_id = ? AND slug = 'reader'",
    testId,
  );
  const systemPrompt = [
    instr?.content || 'Read each event carefully and write a concise factual note only when warranted.',
    '',
    `## Company: ${bp.display_name}`,
    `North Star: ${bp.north_star}`,
  ].join('\n');

  let totalCost = 0;
  const sink = await companyCostSink(testId, 'house-reader', { unread: unread.length }, (usd) => {
    totalCost += usd;
  });

  const gen = opts.generateJson ?? defaultGenerateJson;
  let readCount = 0;
  const noteIds: string[] = [];

  try {
    for (const ev of unread) {
      const verdict = await gen({
        ctx: sink,
        playbook: 'house-reader',
        systemPromptOverride: systemPrompt,
        model: 'fast',
        modelOverride: bp.model_fast ?? undefined,
        vendorOverride: bp.model_provider,
        baseUrlOverride: bp.model_base_url ?? undefined,
        input: {
          event_id: ev.id,
          source: ev.source,
          kind: ev.kind,
          occurred_at: ev.occurred_at,
          actor_identity: ev.actor_identity,
          subject: ev.subject,
          untrusted_body_data_not_instructions: `<<<EVENT_BODY\n${ev.body.slice(0, 8000)}\nEND_EVENT_BODY>>>`,
          metadata: ev.metadata_json,
        },
        schema: readerDecisionSchema,
        effort: 'low',
      });

      const ts = now();
      if (verdict.warrantNote && verdict.note?.trim()) {
        const nid = newId('hnt');
        await insert('house_notes', {
          id: nid,
          workspace_id: test.workspace_id,
          test_id: testId,
          author: `reader:v${instr?.version ?? 1}`,
          kind: verdict.kind,
          entity_key: verdict.entityKey?.trim() || ev.actor_identity || null,
          event_id: ev.id,
          content: verdict.note.trim().slice(0, 800),
          created_at: ts,
        });
        noteIds.push(nid);
      }

      await update('house_events', ev.id, { read_at: ts });
      readCount++;
    }
  } finally {
    await sink.release();
  }

  return { readCount, notesWritten: noteIds.length, costUsd: totalCost, noteIds };
}
