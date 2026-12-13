// Search the capability index by need. Hybrid: the nearest cards by meaning (cosine over embedded card text) and the
// best keyword matches (Postgres full-text) are merged by reciprocal rank fusion, which needs no tuning between
// scores on different scales. Without an embedding the keyword list alone is used, and the result says so. Vectors
// are pgvector where available (HNSW, cosine) and real[] otherwise (migrations/007).

import { all, now, one, run } from '../core/db';
import type { CostSink } from '../model/llm';
import { log } from '../core/log';
import { embeddings as defaultEmbedder, EmbeddingsUnavailableError, type Embedder } from '../tools/embeddings';
import type { LicenseClass } from '../core/types';
import { sha256, type CapabilityCard, type DeployKind } from './card';

/** RRF's constant: how much the top few places count over the rest. 60 is the usual choice. */
const RRF_K = 60;
/** How deep each list goes before they are merged. */
const POOL = 60;

let mode: Promise<'vector' | 'array'> | null = null;
/** Whether this database stores vectors with pgvector, or as plain arrays. Read once. */
export function vectorMode(): Promise<'vector' | 'array'> {
  if (!mode) {
    mode = one<{ udt_name: string }>("SELECT udt_name FROM information_schema.columns WHERE table_name = 'capability_embeddings' AND column_name = 'embedding'").then(
      (r) => (r?.udt_name === 'vector' ? 'vector' : 'array'),
    );
    mode.catch(() => (mode = null));
  }
  return mode;
}

const literal = (v: number[], m: 'vector' | 'array'): string => {
  const nums = v.map((x) => (Number.isFinite(x) ? Number(x.toFixed(7)) : 0)).join(',');
  return m === 'vector' ? `[${nums}]` : `{${nums}}`;
};

/** Store a project's vector. Safe to repeat; replaced when the text changes. */
export async function saveEmbedding(repoId: string, text: string, vector: number[], model: string): Promise<void> {
  const m = await vectorMode();
  await run(
    `INSERT INTO capability_embeddings (repo_id, model, dims, text_hash, embedding, created_at) VALUES (?, ?, ?, ?, ${m === 'vector' ? '?::vector' : '?::real[]'}, ?)
     ON CONFLICT (repo_id) DO UPDATE SET model = EXCLUDED.model, dims = EXCLUDED.dims, text_hash = EXCLUDED.text_hash,
       embedding = EXCLUDED.embedding, created_at = EXCLUDED.created_at`,
    repoId, model, vector.length, sha256(text), literal(vector, m), now(),
  );
}

/** Cards whose text has no vector yet, or a vector of other text or another model. */
export function cardsNeedingEmbedding(model: string, limit: number): Promise<{ repo_id: string; search_text: string }[]> {
  return all<{ repo_id: string; search_text: string }>(
    `SELECT c.repo_id, c.search_text FROM capability_cards c LEFT JOIN capability_embeddings e ON e.repo_id = c.repo_id
     WHERE e.repo_id IS NULL OR e.model != ? OR e.text_hash != encode(sha256(convert_to(c.search_text, 'UTF8')), 'hex')
     ORDER BY c.updated_at LIMIT ?`,
    model, Math.max(1, limit),
  );
}

/** Embed every card that needs it, in batches, within a spend cap. Returns how many were embedded and what it cost. */
export async function embedCards(opts: { embedder?: Embedder; ctx: CostSink; maxSpendUsd?: number; limit?: number }): Promise<{ embedded: number; spentUsd: number; stopped: string | null }> {
  const embedder = opts.embedder ?? defaultEmbedder;
  const cap = opts.maxSpendUsd ?? 1;
  let spent = 0;
  let embedded = 0;
  const done = (stopped: string | null) => ({ embedded, spentUsd: spent, stopped });
  const sink: CostSink = { log: opts.ctx.log, addCost: async (usd, what) => ((spent += usd), opts.ctx.addCost(usd, what)) };
  const pending = await cardsNeedingEmbedding(embedder.model, opts.limit ?? 5000);
  for (let i = 0; i < pending.length; i += 50) {
    const batch = pending.slice(i, i + 50);
    // About four characters a token: stop before a batch could pass the cap.
    const estimate = (batch.reduce((s, b) => s + b.search_text.length, 0) / 4) * (0.02 / 1_000_000);
    if (spent + estimate > cap) return done(`The embedding budget ($${cap.toFixed(2)}) would be passed; ${pending.length - i} cards wait.`);
    try {
      const res = await embedder.embed(batch.map((b) => b.search_text), sink);
      for (const [j, b] of batch.entries()) await saveEmbedding(b.repo_id, b.search_text, res.vectors[j], res.model);
      embedded += batch.length;
    } catch (e) {
      if (e instanceof EmbeddingsUnavailableError) return done(e.message);
      log.warn('embedding batch failed', { error: (e as Error).message.slice(0, 300) });
      return done(`Embedding stopped: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  return done(null);
}

export interface CapabilityFilters {
  /** 'permissive' only, 'restricted' only, or both (the default). Projects with no licence are never in the index. */
  licenseClass?: Exclude<LicenseClass, 'none'> | 'any';
  minStars?: number;
  deployKind?: DeployKind;
  limit?: number;
}

export interface CapabilityHit {
  fullName: string;
  url: string;
  stars: number;
  starsPerDay: number | null;
  licence: string | null;
  licenceClass: LicenseClass;
  gapScore: number | null;
  card: CapabilityCard;
  /** The merged rank score. Comparable only within one search. */
  score: number;
  /** Cosine similarity of the need to the card, when it was embedded. */
  similarity: number | null;
  /** Which lists it came from. */
  matched: 'both' | 'meaning' | 'keywords';
}

export interface SearchResult {
  hits: CapabilityHit[];
  /** 'hybrid', or 'keywords' when the need could not be embedded. */
  method: 'hybrid' | 'keywords';
  note: string | null;
}

const STOP = new Set(['a', 'an', 'the', 'for', 'to', 'of', 'and', 'or', 'in', 'on', 'with', 'that', 'which', 'tool', 'tools', 'something', 'need', 'want', 'way', 'my', 'our', 'we', 'i', 'can', 'is', 'it', 'be', 'by', 'from', 'like']);

/** Words a full-text query can carry: letters and digits only, so the query cannot be malformed. */
export function keywordQuery(need: string): string | null {
  const words = need.toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));
  const unique = [...new Set(words)].slice(0, 16);
  return unique.length ? unique.join(' | ') : null;
}

export interface SearchDeps {
  embedder?: Embedder;
  ctx?: CostSink;
}

const silent: CostSink = { log: () => {}, addCost: async () => {} };

type HitRow = {
  id: string;
  full_name: string;
  url: string;
  stars: number;
  stars_per_day: number | null;
  license_spdx: string | null;
  license_class: LicenseClass;
  gtm_gap_score: number | null;
  card_json: string;
};

/** The best few admitted projects for a need, with their card and licence. The need is data, only ever a parameter. */
export async function searchCapabilities(need: string, filters: CapabilityFilters = {}, deps: SearchDeps = {}): Promise<SearchResult> {
  const text = need.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!text) throw new Error('searchCapabilities needs a need');
  const limit = Math.max(1, Math.min(Math.trunc(filters.limit ?? 5), 25));
  const ctx = deps.ctx ?? silent;

  let vec: number[] | null = null;
  let note: string | null = null;
  try {
    vec = (await (deps.embedder ?? defaultEmbedder).embed([text], ctx)).vectors[0] ?? null;
  } catch (e) {
    note = e instanceof EmbeddingsUnavailableError ? e.message : `The need could not be embedded (${(e as Error).message.slice(0, 160)}); ranked by keywords only.`;
    ctx.log(`find capability: ${note}`);
  }
  const tsq = keywordQuery(text);
  const method = vec ? 'hybrid' : 'keywords';
  if (!vec && !tsq) return { hits: [], method, note: note ?? 'The need has no searchable words.' };

  const m = await vectorMode();
  const lic = filters.licenseClass && filters.licenseClass !== 'any' ? filters.licenseClass : null;
  const where = `r.gate_status = 'admitted' AND r.status != 'dismissed' AND r.license_class IN ('permissive', 'restricted')
    AND (?::text IS NULL OR r.license_class = ?::text) AND r.stars >= ?::int AND (?::text IS NULL OR c.deploy_kinds LIKE '%,' || ?::text || ',%')`;
  const params = [lic, lic, Math.max(0, Math.trunc(filters.minStars ?? 0)), filters.deployKind ?? null, filters.deployKind ?? null];
  const sim =
    m === 'vector'
      ? '(1 - (e.embedding <=> ?::vector))'
      : '(SELECT SUM(a * b) / NULLIF(SQRT(SUM(a * a)) * SQRT(SUM(b * b)), 0) FROM unnest(e.embedding, ?::real[]) AS u(a, b))';
  const meaning = vec
    ? await all<{ repo_id: string; sim: number }>(
        `SELECT e.repo_id, ${sim} AS sim FROM capability_embeddings e JOIN capability_cards c ON c.repo_id = e.repo_id JOIN repos r ON r.id = e.repo_id
         WHERE ${where} ORDER BY sim DESC NULLS LAST, r.stars DESC LIMIT ?`,
        literal(vec, m), ...params, POOL,
      )
    : [];
  const keywords = tsq
    ? await all<{ repo_id: string }>(
        `SELECT c.repo_id, ts_rank_cd(c.search_tsv, q) AS rank FROM capability_cards c JOIN repos r ON r.id = c.repo_id, to_tsquery('english', ?) q
         WHERE c.search_tsv @@ q AND ${where} ORDER BY rank DESC, r.stars DESC LIMIT ?`,
        tsq, ...params, POOL,
      )
    : [];

  const fused = new Map<string, { score: number; sim: number | null; inMeaning: boolean; inKeywords: boolean }>();
  meaning.forEach((r, i) => fused.set(r.repo_id, { score: 1 / (RRF_K + i + 1), sim: r.sim == null ? null : Number(r.sim), inMeaning: true, inKeywords: false }));
  keywords.forEach((r, i) => {
    const f = fused.get(r.repo_id) ?? { score: 0, sim: null, inMeaning: false, inKeywords: false };
    f.score += 1 / (RRF_K + i + 1);
    f.inKeywords = true;
    fused.set(r.repo_id, f);
  });
  const top = [...fused.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit);
  if (!top.length) return { hits: [], method, note };

  const rows = await all<HitRow>(
    `SELECT r.id, r.full_name, r.url, r.stars, r.stars_per_day, r.license_spdx, r.license_class, r.gtm_gap_score, c.card_json
     FROM repos r JOIN capability_cards c ON c.repo_id = r.id WHERE r.id IN (${top.map(() => '?').join(', ')})`,
    ...top.map(([id]) => id),
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const hits = top.flatMap(([id, f]): CapabilityHit[] => {
    const r = byId.get(id);
    if (!r) return [];
    const matched = f.inMeaning && f.inKeywords ? 'both' : f.inMeaning ? 'meaning' : 'keywords';
    return [
      {
        fullName: r.full_name,
        url: r.url,
        stars: r.stars,
        starsPerDay: r.stars_per_day,
        licence: r.license_spdx,
        licenceClass: r.license_class,
        gapScore: r.gtm_gap_score,
        card: JSON.parse(r.card_json),
        score: f.score,
        similarity: f.sim,
        matched,
      },
    ];
  });
  return { hits, method, note };
}
