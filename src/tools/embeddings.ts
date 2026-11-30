// Embeddings: text in, vectors out. https://api.openai.com/v1/embeddings
//
// Used by the capability index (src/capabilities/) to describe each project's
// card as a vector, and to turn a need into one at search time.
//
// Model: text-embedding-3-small (checked against OpenAI's embeddings guide,
// 2026-11-29): 1536 dimensions, 8192 input tokens, $0.02 per million tokens.
// The table's column is vector(1536); a different model needs a migration.
//
// Key: OPENAI_API_KEY from the environment. Never logged. Tests never read it.
//
// An embedding changes nothing outside and is only charged for, like a model
// call, so it is not written to the effects ledger. It is repeated on a
// timeout or 5xx (the same text gives the same vector), its cost is charged
// to the caller's sink, and each request is recorded in llm_calls (playbook
// "embeddings") so its spend shows with the model's.

import { config } from '../config';
import { insert, newId, now } from '../db';
import { request } from '../http';
import type { CostSink } from '../llm';
import { log } from '../log';

export const EMBEDDINGS_PROVIDER = 'openai';
export const EMBEDDING_MODEL = 'text-embedding-3-small';
export const EMBEDDING_DIMS = 1536;
/** USD per million input tokens. */
export const EMBEDDING_PRICE_PER_MTOK = 0.02;
const URL_ = 'https://api.openai.com/v1/embeddings';
/** OpenAI takes up to 2048 inputs a request; smaller batches keep one failure small. */
const BATCH = 96;
/** About 8192 tokens; text is cut well under it. */
const MAX_CHARS = 24_000;

export interface EmbeddingResult {
  vectors: number[][];
  model: string;
  tokens: number;
  costUsd: number;
}

export interface Embedder {
  readonly model: string;
  readonly dims: number;
  /** One vector per text, in order. Charges the sink. */
  embed(texts: string[], ctx: CostSink): Promise<EmbeddingResult>;
}

export class EmbeddingsUnavailableError extends Error {}

export interface EmbeddingsDeps {
  /** Overrides OPENAI_API_KEY. */
  apiKey?: string;
  timeoutMs?: number;
}

export const embeddingCost = (tokens: number): number => (tokens * EMBEDDING_PRICE_PER_MTOK) / 1_000_000;

/** Unit length, so cosine similarity is a dot product and every vector compares alike. */
export function normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n > 0 ? v.map((x) => x / n) : v;
}

export function makeEmbeddings(deps: EmbeddingsDeps = {}): Embedder {
  const key = () => deps.apiKey ?? (config.isTest ? '' : (process.env.OPENAI_API_KEY ?? '').trim());
  return {
    model: EMBEDDING_MODEL,
    dims: EMBEDDING_DIMS,
    async embed(texts, ctx) {
      if (!texts.length) return { vectors: [], model: EMBEDDING_MODEL, tokens: 0, costUsd: 0 };
      const apiKey = key();
      if (!apiKey) throw new EmbeddingsUnavailableError('OPENAI_API_KEY is not set, so nothing can be embedded. Search falls back to keywords.');
      const vectors: number[][] = [];
      let tokens = 0;
      for (let i = 0; i < texts.length; i += BATCH) {
        const input = texts.slice(i, i + BATCH).map((t) => (t.trim() || '(empty)').slice(0, MAX_CHARS));
        const started = Date.now();
        const data = await request<any>(EMBEDDINGS_PROVIDER, URL_, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}` },
          body: { model: EMBEDDING_MODEL, input, encoding_format: 'float' },
          timeoutMs: deps.timeoutMs ?? 60_000,
          // Repeating gives the same vectors and changes nothing outside.
          retries: 2,
          label: '/v1/embeddings',
        });
        const rows = Array.isArray(data?.data) ? [...data.data].sort((a: any, b: any) => (a?.index ?? 0) - (b?.index ?? 0)) : [];
        if (rows.length !== input.length || rows.some((r: any) => !Array.isArray(r?.embedding) || r.embedding.length !== EMBEDDING_DIMS)) {
          throw new Error(`The embeddings answer did not hold ${input.length} vectors of ${EMBEDDING_DIMS} numbers`);
        }
        for (const r of rows) vectors.push(normalize(r.embedding.map(Number)));
        const used = Number(data?.usage?.total_tokens ?? data?.usage?.prompt_tokens ?? 0) || Math.ceil(input.join(' ').length / 4);
        tokens += used;
        const cost = embeddingCost(used);
        await ctx.addCost(cost, `${EMBEDDING_MODEL} embeddings`);
        await insert('llm_calls', {
          id: newId('lc'),
          test_id: null,
          run_id: null,
          playbook: 'embeddings',
          playbook_hash: EMBEDDING_MODEL,
          model: EMBEDDING_MODEL,
          input_tokens: used,
          output_tokens: 0,
          cache_read_tokens: 0,
          cost_usd: cost,
          ok: 1,
          duration_ms: Date.now() - started,
          created_at: now(),
        }).catch((e) => log.warn('embedding call not recorded', { error: (e as Error).message }));
      }
      return { vectors, model: EMBEDDING_MODEL, tokens, costUsd: embeddingCost(tokens) };
    },
  };
}

export const embeddings = makeEmbeddings();
