// The find_capability tool (src/capabilities/tool.ts) for one research line. Every URL in
// what it returned counts as read in the line's log (the model saw that text), like
// find_open_source. A tool that cannot be built is a log line, never a failed stage:
// the building-blocks line then uses find_open_source alone.

import { findCapabilityTool } from '../capabilities/tool';
import type { AgentTool, CostSink } from '../model/llm';
import { normalizeUrl, type ReadLog } from '../tools/exa';

/** Replaceable in tests. */
export const loader = { make: (ctx: CostSink, log: ReadLog): { tool: AgentTool } => findCapabilityTool(ctx, { log }) };

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

function recordUrls(log: ReadLog, text: string): void {
  for (const raw of text.match(URL_RE) ?? []) {
    const url = raw.replace(/[.,;:]+$/, '');
    const key = normalizeUrl(url);
    if (!log.has(key)) log.set(key, { url, title: null, via: 'search' });
  }
}

/** The find_capability tool for one line, or null when it cannot be built. */
export async function capabilityTool(ctx: CostSink, log: ReadLog): Promise<AgentTool | null> {
  let inner: AgentTool;
  try {
    inner = loader.make(ctx, log).tool;
  } catch (e) {
    ctx.log(`find_capability could not be built (${(e as Error).message.slice(0, 160)}); using find_open_source alone`);
    return null;
  }
  return {
    name: 'find_capability',
    description: inner.description,
    inputSchema: inner.inputSchema,
    async run(input: unknown) {
      const out = await inner.run(input);
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      recordUrls(log, text);
      return text;
    },
  };
}
