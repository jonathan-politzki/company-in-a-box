// Multi-provider & local-first model gateway.
// Lets any mini-company or custom agent run on Anthropic (Claude), OpenAI (GPT / o-series),
// Google Gemini, or any OpenAI-compatible / local server (Ollama, vLLM, LM Studio, OpenRouter)
// while keeping src/model/llm.ts's single LlmClient contract, tool-calling loop, circuit breakers,
// cost accounting, and offline test-mode guarantees intact.

import type Anthropic from '@anthropic-ai/sdk';
import { config, PROVIDER_MODELS } from '../core/config';
import { request } from '../core/http';

export type ModelVendor = 'anthropic' | 'openai' | 'gemini' | 'openai_compatible';

export interface RouteTarget {
  vendor: ModelVendor;
  providerKey: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

const OPENAI_DEFAULT_URL = 'https://api.openai.com/v1';
const GEMINI_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const LOCAL_DEFAULT_URL = 'http://127.0.0.1:11434/v1';

function envCompatibleBaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const explicit = (env.PIVOT_LLM_BASE_URL || env.OPENAI_COMPATIBLE_BASE_URL || '').trim();
  if (explicit) return explicit;
  const ollama = (env.OLLAMA_BASE_URL || '').trim();
  if (ollama) return ollama.endsWith('/v1') ? ollama : `${ollama.replace(/\/+$/, '')}/v1`;
  return undefined;
}

function assertSafeModelBaseUrl(rawUrl: string): string {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid model base URL: ${rawUrl}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Model base URL must use http:// or https://');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === '0.0.0.0' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.startsWith('169.254.')
  ) {
    throw new Error('Refused restricted cloud metadata or wildcard address for model base URL.');
  }
  return u.toString().replace(/\/+$/, '');
}

/** Infer which vendor serves a model identifier when no explicit vendor override is given. `env` is a parameter so the startup check can ask the same question of the environment it was handed. */
export function detectVendor(model: string, explicitVendor?: string, baseUrlOverride?: string, env: Record<string, string | undefined> = process.env): ModelVendor {
  const v = (explicitVendor ?? env.PIVOT_LLM_PROVIDER ?? '').trim().toLowerCase();
  if (v === 'openai' || v === 'gemini' || v === 'openai_compatible' || v === 'anthropic') return v;
  if (baseUrlOverride?.trim() || envCompatibleBaseUrl(env)) return 'openai_compatible';
  const m = model.trim().toLowerCase();
  if (m.startsWith('claude-')) return 'anthropic';
  if (m.startsWith('gemini-')) return 'gemini';
  if (/^(gpt-|o1-|o3-|o4-|chatgpt-)/.test(m)) return 'openai';
  if (/^(ollama:|local:|vllm:|lmstudio:|openrouter:)/.test(m)) return 'openai_compatible';
  return 'anthropic';
}

const stripPrefix = (model: string): string => model.replace(/^(?:ollama|local|vllm|lmstudio|openrouter):/i, '');

/** Resolve endpoint, credential, and clean model name for a non-Anthropic call. Never leaks OPENAI_API_KEY to custom hosts. */
export function resolveTarget(model: string, opts: { vendor?: string; baseUrl?: string } = {}): RouteTarget {
  const vendor = detectVendor(model, opts.vendor, opts.baseUrl);
  const cleanModel = stripPrefix(model.trim());
  if (vendor === 'openai') {
    const base = assertSafeModelBaseUrl(process.env.OPENAI_BASE_URL || OPENAI_DEFAULT_URL);
    const resolvedModel = cleanModel.toLowerCase().startsWith('claude-')
      ? (process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini')
      : cleanModel;
    return {
      vendor,
      providerKey: 'openai_llm',
      baseUrl: base,
      apiKey: process.env.OPENAI_API_KEY?.trim() ?? '',
      model: resolvedModel,
    };
  }
  if (vendor === 'gemini') {
    const base = assertSafeModelBaseUrl(process.env.GEMINI_BASE_URL || GEMINI_OPENAI_URL);
    const resolvedModel = cleanModel.toLowerCase().startsWith('claude-')
      ? (process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash')
      : cleanModel;
    return {
      vendor,
      providerKey: 'gemini_llm',
      baseUrl: base,
      apiKey: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim(),
      model: resolvedModel,
    };
  }
  const compatBase = assertSafeModelBaseUrl(opts.baseUrl || envCompatibleBaseUrl() || LOCAL_DEFAULT_URL);
  return {
    vendor: 'openai_compatible',
    providerKey: 'compatible_llm',
    baseUrl: compatBase,
    apiKey: (process.env.PIVOT_LLM_API_KEY || process.env.OPENAI_COMPATIBLE_API_KEY || 'local').trim(),
    model: cleanModel,
  };
}

interface OaiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

/** Translate Anthropic beta message params into OpenAI-compatible Chat Completions messages. */
export function toOpenAiMessages(
  system: Anthropic.Beta.BetaTextBlockParam[] | string | undefined,
  messages: Anthropic.Beta.BetaMessageParam[],
): OaiMessage[] {
  const out: OaiMessage[] = [];
  const sysText =
    typeof system === 'string'
      ? system
      : (system ?? [])
          .filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text)
          .join('\n\n');
  if (sysText) out.push({ role: 'system', content: sysText });

  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant') {
      const texts: string[] = [];
      const calls: NonNullable<OaiMessage['tool_calls']> = [];
      for (const b of blocks as any[]) {
        if (b.type === 'text' && b.text) texts.push(String(b.text));
        else if (b.type === 'tool_use') {
          calls.push({
            id: String(b.id),
            type: 'function',
            function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      out.push({
        role: 'assistant',
        content: texts.length ? texts.join('\n') : null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
    } else {
      const texts: string[] = [];
      for (const b of blocks as any[]) {
        if (b.type === 'text' && b.text) texts.push(String(b.text));
        else if (b.type === 'tool_result') {
          const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
          out.push({ role: 'tool', tool_call_id: String(b.tool_use_id), content: text });
        }
      }
      if (texts.length) out.push({ role: 'user', content: texts.join('\n') });
    }
  }
  return out;
}

/** Execute an OpenAI / Gemini / Ollama-compatible completion and normalize it to Anthropic BetaMessage shape. */
export async function callCompatibleModel(
  params: Anthropic.Beta.MessageCreateParamsNonStreaming,
  opts: { vendor?: string; baseUrl?: string; timeoutMs?: number } = {},
): Promise<Anthropic.Beta.BetaMessage> {
  if (config.isTest) throw new Error('Tests must not call an external model endpoint: inject a fake LlmClient');
  const target = resolveTarget(params.model, opts);
  if (target.vendor !== 'openai_compatible' && !target.apiKey) {
    throw new Error(`Model ${target.model} requires ${target.vendor === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY'} to be set.`);
  }

  const messages = toOpenAiMessages(params.system as Anthropic.Beta.BetaTextBlockParam[] | string | undefined, params.messages);
  const toolChoiceDisabled = (params as any).tool_choice?.type === 'none';
  const tools =
    !toolChoiceDisabled && Array.isArray(params.tools) && params.tools.length > 0
      ? params.tools.map((t: any) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description ?? '',
            parameters: t.input_schema ?? { type: 'object', properties: {} },
          },
        }))
      : undefined;

  const formatSchema = (params as any).output_config?.format?.schema as Record<string, unknown> | undefined;
  const body: Record<string, unknown> = {
    model: target.model,
    messages,
    max_tokens: params.max_tokens,
    ...(tools ? { tools, tool_choice: 'auto' } : {}),
    ...(!tools && formatSchema
      ? target.vendor === 'openai'
        ? { response_format: { type: 'json_schema', json_schema: { name: 'output', schema: formatSchema, strict: false } } }
        : { response_format: { type: 'json_object' } }
      : {}),
  };

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;

  const raw = await request<any>(target.providerKey, `${target.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body,
    timeoutMs: opts.timeoutMs ?? 240_000,
    retries: 0,
    label: `${target.vendor} chat.completions (${target.model})`,
  });

  const choice = raw?.choices?.[0];
  const msg = choice?.message ?? {};
  const content: Anthropic.Beta.BetaContentBlock[] = [];
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content, citations: null } as unknown as Anthropic.Beta.BetaTextBlock);
  }
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const tc of toolCalls) {
    let input: unknown = {};
    try {
      input = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
    } catch {
      input = {};
    }
    content.push({
      type: 'tool_use',
      id: String(tc?.id || `call_${Math.random().toString(36).slice(2, 10)}`),
      name: String(tc?.function?.name || 'unknown'),
      input,
    } as unknown as Anthropic.Beta.BetaToolUseBlock);
  }

  const finishReason = String(choice?.finish_reason ?? 'stop');
  const stopReason: Anthropic.Beta.BetaStopReason =
    toolCalls.length > 0 || finishReason === 'tool_calls'
      ? 'tool_use'
      : finishReason === 'length'
        ? 'max_tokens'
        : 'end_turn';

  return {
    id: String(raw?.id || `msg_${Date.now()}`),
    type: 'message',
    role: 'assistant',
    model: String(raw?.model || target.model),
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: Number(raw?.usage?.prompt_tokens ?? 0),
      output_tokens: Number(raw?.usage?.completion_tokens ?? 0),
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: Number(raw?.usage?.prompt_tokens_details?.cached_tokens ?? 0),
    } as Anthropic.Beta.BetaUsage,
  } as Anthropic.Beta.BetaMessage;
}

/** Catalog of supported model providers for the Company in a Box setup wizard & blueprint selector. */
export function availableModelProviders() {
  return [
    {
      id: 'anthropic' as const,
      name: 'Anthropic Claude',
      configured: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
      envVar: 'ANTHROPIC_API_KEY',
      defaultSmart: config.modelSmart,
      defaultFast: config.modelFast,
      local: false,
    },
    {
      id: 'openai' as const,
      name: 'OpenAI GPT / o-Series',
      configured: Boolean(process.env.OPENAI_API_KEY?.trim()),
      envVar: 'OPENAI_API_KEY',
      defaultSmart: PROVIDER_MODELS.openai.smart,
      defaultFast: PROVIDER_MODELS.openai.fast,
      local: false,
    },
    {
      id: 'gemini' as const,
      name: 'Google Gemini',
      configured: Boolean((process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim()),
      envVar: 'GEMINI_API_KEY',
      defaultSmart: PROVIDER_MODELS.gemini.smart,
      defaultFast: PROVIDER_MODELS.gemini.fast,
      local: false,
    },
    {
      id: 'openai_compatible' as const,
      name: 'Local / OpenAI-Compatible (Ollama, vLLM, OpenRouter)',
      configured: Boolean(process.env.PIVOT_LLM_BASE_URL?.trim()) || true,
      envVar: 'PIVOT_LLM_BASE_URL',
      defaultSmart: 'ollama:qwen2.5-coder:32b',
      defaultFast: 'ollama:llama3.2:8b',
      local: true,
    },
  ];
}
