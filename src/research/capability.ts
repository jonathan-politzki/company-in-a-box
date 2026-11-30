// A small adapter for the find_capability tool (src/capabilities/tool.ts): a
// search of Pivot's index of software by what it can do.
//
// That module is built separately and may not exist yet, or may change shape.
// This file is the only place that knows about it. It loads the module at run
// time, looks for a factory that returns an agent tool, and wraps it so that:
//   - every URL in what the tool returned to the model counts as read in this
//     line's read log (the model saw that text), like find_open_source;
//   - a failure to load is a log line, never a failed stage.
// When there is no such tool, the building-blocks line uses find_open_source
// (the GitHub search in src/tools/github.ts) alone.

import type { AgentTool, CostSink } from '../llm';
import { normalizeUrl, type ReadLog } from '../tools/exa';

import * as capabilityModule from '../capabilities/tool';

export const CAPABILITY_TOOL_NAME = 'find_capability';

/** Whatever src/capabilities/tool.ts exports. Read loosely: its shape is not fixed here. */
type Module = Record<string, unknown>;

/** Replaceable in tests. A static import, so the bundled deployment includes it. */
export const loader = {
  load: async (): Promise<Module | null> => capabilityModule as unknown as Module,
};

const isTool = (v: unknown): v is AgentTool =>
  !!v && typeof v === 'object' && typeof (v as AgentTool).name === 'string' && typeof (v as AgentTool).run === 'function' && !!(v as AgentTool).inputSchema;

/** The agent tool a factory gave, whether it returned the tool or { tool }. */
function toolOf(made: unknown): AgentTool | null {
  if (isTool(made)) return made;
  if (made && typeof made === 'object' && isTool((made as { tool?: unknown }).tool)) return (made as { tool: AgentTool }).tool;
  return null;
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

/** Record every URL in a tool's output as seen by the model. */
export function recordUrls(log: ReadLog, text: string): void {
  for (const raw of text.match(URL_RE) ?? []) {
    const url = raw.replace(/[.,;:]+$/, '');
    const key = normalizeUrl(url);
    if (!log.has(key)) log.set(key, { url, title: null, via: 'search' });
  }
}

/**
 * The find_capability tool for one line, or null when it is not available.
 * Tries, in order: findCapabilityTool, makeFindCapabilityTool, capabilityTool,
 * then any exported function whose name mentions "capabilit".
 */
export async function capabilityTool(ctx: CostSink, log: ReadLog): Promise<AgentTool | null> {
  let mod: Module | null;
  try {
    mod = await loader.load();
  } catch (e) {
    ctx.log(`find_capability could not be loaded (${(e as Error).message.slice(0, 160)}); using find_open_source alone`);
    return null;
  }
  if (!mod) return null;
  const names = ['findCapabilityTool', 'makeFindCapabilityTool', 'capabilityTool', ...Object.keys(mod).filter((k) => /capabilit/i.test(k))];
  let tool: AgentTool | null = null;
  for (const name of [...new Set(names)]) {
    const v = mod[name];
    try {
      tool = typeof v === 'function' ? toolOf(await (v as (c: CostSink, d: unknown) => unknown)(ctx, { log })) : toolOf(v);
    } catch (e) {
      ctx.log(`find_capability: ${name} failed to build (${(e as Error).message.slice(0, 160)})`);
      tool = null;
    }
    if (tool) break;
  }
  if (!tool) {
    ctx.log('src/capabilities/tool.ts has no usable find_capability tool; using find_open_source alone');
    return null;
  }
  const inner = tool;
  return {
    name: CAPABILITY_TOOL_NAME,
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
