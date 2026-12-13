// The House — Primitive 3: Traced Tools.
// Every Resident gets open search, read-only SQL over the company's House tables, full entity
// timelines, instruction read/rewrite, note writing, web search, and outward action proposals
// routed strictly through the existing send gate. Every tool invocation is recorded verbatim
// into `house_traces` so runs can be audited and measured later.

import { all, insert, newId, now, one, run, update } from '../core/db';
import type { AgentTool } from '../model/llm';
import { dispatchApprovedSwipeItem } from '../company/dispatcher';
import { ensureMiniCompany } from '../company/catalog';
import { assertSafeOutboundUrl } from '../company/provisioner';
import { exa } from '../tools/exa';
import { entityTimeline, searchHouse, type HouseInstruction } from './log';

const ALLOWED_SQL_TABLES = /\b(house_events|house_notes|house_runs|house_traces|house_instructions)\b/i;
const FORBIDDEN_SQL = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|pg_|information_schema|users|sessions|approvals|secrets)\b/i;

export interface HouseToolContext {
  workspaceId: string;
  testId: string;
  runId: string;
  goalSlug: string;
  onToolCall?: () => void;
}

/** Wrap any tool handler so every call is timed and recorded verbatim in `house_traces`. */
function traced(
  ctx: HouseToolContext,
  seqRef: { n: number },
  def: { name: string; description: string; inputSchema: Record<string, unknown>; run: (input: Record<string, unknown>) => Promise<unknown> },
): AgentTool {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    async run(input) {
      const seq = ++seqRef.n;
      const t0 = Date.now();
      ctx.onToolCall?.();
      try {
        const result = await def.run(input);
        const serialized = JSON.stringify(result);
        await insert('house_traces', {
          id: newId('htr'),
          run_id: ctx.runId,
          test_id: ctx.testId,
          seq,
          tool_name: def.name,
          args_json: JSON.stringify(input ?? {}).slice(0, 8000),
          result_json: serialized.slice(0, 16_000),
          error: null,
          duration_ms: Date.now() - t0,
          created_at: now(),
        });
        return serialized.slice(0, 16_000);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await insert('house_traces', {
          id: newId('htr'),
          run_id: ctx.runId,
          test_id: ctx.testId,
          seq,
          tool_name: def.name,
          args_json: JSON.stringify(input ?? {}).slice(0, 8000),
          result_json: null,
          error: msg.slice(0, 1000),
          duration_ms: Date.now() - t0,
          created_at: now(),
        }).catch(() => {});
        return JSON.stringify({ error: msg });
      }
    },
  };
}

/** Build the complete traced toolset handed to every House Resident. */
export function buildHouseTools(ctx: HouseToolContext): AgentTool[] {
  const seqRef = { n: 0 };

  return [
    traced(ctx, seqRef, {
      name: 'search_house',
      description: 'Full-text search across all raw house_events (mail, calls, payments, CRM, signals, actions) and house_notes.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keyword, email, domain, or phrase to search for.' },
          limit: { type: 'integer', description: 'Max rows per table (1-50, default 20).' },
        },
        required: ['query'],
      },
      async run(input) {
        return searchHouse(ctx.testId, String(input.query ?? ''), Number(input.limit || 20));
      },
    }),

    traced(ctx, seqRef, {
      name: 'entity_timeline',
      description: 'Read the complete chronological timeline for a person (email or name) or company (domain or name) across every channel.',
      inputSchema: {
        type: 'object',
        properties: {
          entity: { type: 'string', description: 'Email address, domain, person name, or company name.' },
          limit: { type: 'integer', description: 'Max events (default 50).' },
        },
        required: ['entity'],
      },
      async run(input) {
        return entityTimeline(ctx.testId, String(input.entity ?? ''), Number(input.limit || 50));
      },
    }),

    traced(ctx, seqRef, {
      name: 'query_house_sql',
      description: 'Run a read-only SELECT query over this company\'s House tables (house_events, house_notes, house_runs, house_traces, house_instructions). Use $1 for test_id (automatically bound).',
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'Read-only SELECT query referencing house_* tables and filtering WHERE test_id = $1.' },
        },
        required: ['sql'],
      },
      async run(input) {
        const sql = String(input.sql ?? '').trim().replace(/;+\s*$/, '');
        if (!/^select\b/i.test(sql)) throw new Error('Only read-only SELECT statements are allowed.');
        if (FORBIDDEN_SQL.test(sql)) throw new Error('Query references a disallowed keyword or table.');
        if (!ALLOWED_SQL_TABLES.test(sql)) throw new Error('Query must read from house_* tables.');
        if (!/test_id\s*=\s*(\$1|\?)/i.test(sql)) throw new Error('Query must scope rows with test_id = $1.');
        const normalized = sql.replace(/\$1\b/g, '?');
        const rows = await all<Record<string, unknown>>(`${normalized} LIMIT 100`, ctx.testId);
        return { rowCount: rows.length, rows };
      },
    }),

    traced(ctx, seqRef, {
      name: 'write_note',
      description: 'Record a factual outcome, signal, insight, or hypothesis into house_notes, citing an event_id when applicable.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['signal', 'outcome', 'insight', 'warning', 'hypothesis'] },
          entity_key: { type: 'string', description: 'Real identity (email or domain) this note applies to, if any.' },
          event_id: { type: 'string', description: 'Optional house_events.id backing this note.' },
          content: { type: 'string', description: 'Concise factual note.' },
        },
        required: ['kind', 'content'],
      },
      async run(input) {
        const id = newId('hnt');
        await insert('house_notes', {
          id,
          workspace_id: ctx.workspaceId,
          test_id: ctx.testId,
          author: `resident:${ctx.goalSlug}`,
          kind: String(input.kind || 'insight'),
          entity_key: typeof input.entity_key === 'string' && input.entity_key.trim() ? input.entity_key.trim() : null,
          event_id: typeof input.event_id === 'string' && input.event_id.trim() ? input.event_id.trim() : null,
          content: String(input.content ?? '').trim().slice(0, 1200),
          created_at: now(),
        });
        return { noteId: id };
      },
    }),

    traced(ctx, seqRef, {
      name: 'read_instruction',
      description: 'Read the current markdown instruction file for `reader` or any resident goal slug.',
      inputSchema: {
        type: 'object',
        properties: { slug: { type: 'string', description: 'Instruction slug (e.g. "reader", "answer-replies").' } },
        required: ['slug'],
      },
      async run(input) {
        const row = await one<HouseInstruction>(
          'SELECT * FROM house_instructions WHERE test_id = ? AND slug = ?',
          ctx.testId,
          String(input.slug ?? ''),
        );
        if (!row) return { found: false };
        return { found: true, slug: row.slug, version: row.version, updatedBy: row.updated_by, content: row.content };
      },
    }),

    traced(ctx, seqRef, {
      name: 'rewrite_instruction',
      description: 'Update the markdown instruction file for `reader` or a resident goal based on evidence of what is working. Bumps version automatically.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Instruction slug to update (e.g. "reader").' },
          content: { type: 'string', description: 'Complete updated markdown instruction text.' },
        },
        required: ['slug', 'content'],
      },
      async run(input) {
        const slug = String(input.slug ?? '').trim();
        const content = String(input.content ?? '').trim();
        if (!slug || content.length < 30) throw new Error('Instruction slug and at least 30 chars of content are required.');
        const existing = await one<HouseInstruction>(
          'SELECT * FROM house_instructions WHERE test_id = ? AND slug = ?',
          ctx.testId,
          slug,
        );
        const ts = now();
        if (existing) {
          const nextVer = Number(existing.version) + 1;
          await update('house_instructions', existing.id, {
            content,
            version: nextVer,
            updated_by: `resident:${ctx.goalSlug}`,
            updated_at: ts,
          });
          return { slug, version: nextVer, updated: true };
        }
        const id = newId('hin');
        await insert('house_instructions', {
          id,
          workspace_id: ctx.workspaceId,
          test_id: ctx.testId,
          slug,
          kind: slug === 'reader' ? 'reader' : 'goal',
          version: 1,
          content,
          updated_by: `resident:${ctx.goalSlug}`,
          created_at: ts,
          updated_at: ts,
        });
        return { slug, version: 1, created: true };
      },
    }),

    traced(ctx, seqRef, {
      name: 'propose_outward_action',
      description: 'Propose an outward email, reply, free-work gift, or social post. Always passes through the existing send gate, suppression list, daily caps, and per-company autonomy policy.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['email_outreach', 'reply_booking', 'free_work_gift', 'social_post'] },
          channel: { type: 'string', description: 'e.g. email, x, linkedin' },
          recipient: { type: 'string', description: 'Real recipient email address or handle.' },
          title: { type: 'string', description: 'Email subject line or post title.' },
          body: { type: 'string', description: 'Plain-text body to send.' },
          why: { type: 'string', description: 'Evidence-backed reason for this action.' },
        },
        required: ['kind', 'channel', 'title', 'body', 'why'],
      },
      async run(input) {
        const bp = await ensureMiniCompany(ctx.testId);
        const sid = newId('swp');
        const ts = now();
        const autoApprove = bp.autonomy_mode === 'auto';
        await insert('swipe_items', {
          id: sid,
          workspace_id: ctx.workspaceId,
          test_id: ctx.testId,
          agent_id: null,
          approval_id: null,
          kind: String(input.kind),
          channel: String(input.channel || 'email'),
          recipient: typeof input.recipient === 'string' ? input.recipient.trim() : null,
          title: String(input.title).slice(0, 180),
          body: String(input.body).slice(0, 4000),
          why: String(input.why).slice(0, 400),
          evidence_url: null,
          payload_json: JSON.stringify({ source: 'house_resident', goalSlug: ctx.goalSlug, runId: ctx.runId }),
          status: autoApprove ? 'approved' : 'waiting',
          skip_reason: null,
          edited_body: null,
          decided_at: autoApprove ? ts : null,
          created_at: ts,
        });

        let dispatch: unknown = null;
        if (autoApprove) {
          dispatch = await dispatchApprovedSwipeItem(sid, { operatorApproved: false });
        }
        return { swipeId: sid, status: autoApprove ? 'approved' : 'waiting', autonomyMode: bp.autonomy_mode, dispatch };
      },
    }),

    traced(ctx, seqRef, {
      name: 'web_search',
      description: 'Search the live web for public buyer discussions, RFPs, company news, or market signals.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query.' },
          num_results: { type: 'integer', description: 'Number of results (1-10, default 5).' },
        },
        required: ['query'],
      },
      async run(input) {
        if (!process.env.EXA_API_KEY?.trim()) return { configured: false, results: [], note: 'EXA_API_KEY is not configured.' };
        const res = await exa.search(String(input.query ?? ''), {
          numResults: Math.max(1, Math.min(10, Number(input.num_results || 5))),
        });
        return { configured: true, results: res.results };
      },
    }),

    traced(ctx, seqRef, {
      name: 'dispatch_computer_use',
      description: 'Queue a sandboxed cloud Computer-Use browser task (Playwright/Chromium seat) for workflows without an API. Stops automatically at CAPTCHA or human-auth gates.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short task title.' },
          target_url: { type: 'string', description: 'HTTPS URL to open in the cloud browser seat.' },
          instructions: { type: 'string', description: 'Step-by-step goal for the browser seat.' },
          allowed_domains: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional domain allowlist (e.g. ["example.com"]).',
          },
        },
        required: ['title', 'target_url', 'instructions'],
      },
      async run(input) {
        const safeUrl = assertSafeOutboundUrl(String(input.target_url ?? ''));
        const allowed = Array.isArray(input.allowed_domains)
          ? input.allowed_domains.map((x) => String(x).trim()).filter(Boolean)
          : [new URL(safeUrl).hostname];
        const taskId = newId('opt');
        const ts = now();
        await insert('operator_tasks', {
          id: taskId,
          workspace_id: ctx.workspaceId,
          test_id: ctx.testId,
          connector_id: null,
          kind: 'web_workflow',
          title: String(input.title).slice(0, 160),
          target_url: safeUrl,
          instructions: String(input.instructions).slice(0, 4000),
          allowed_domains_json: JSON.stringify(allowed),
          status: 'queued',
          live_view_note: `Queued by House Resident (${ctx.goalSlug}) for cloud Computer-Use seat.`,
          result_json: null,
          created_at: ts,
          updated_at: ts,
        });
        return { taskId, status: 'queued', targetUrl: safeUrl, allowedDomains: allowed };
      },
    }),
  ];
}
