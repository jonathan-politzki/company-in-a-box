// Fakes shared by the capability and repo index tests. Never imported by running code.

import { EMBEDDING_DIMS, normalize, type Embedder } from '../tools/embeddings';
import type { GithubRepo } from '../tools/github';
import type { CostSink } from '../model/llm';

export const quietSink: CostSink = { log: () => {}, addCost: async () => {} };

/** Words hashed into the vector, so texts that share words are near. Records what it embedded. */
export function fakeEmbedder(opts: { fail?: Error; costEach?: number } = {}): Embedder & { texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    model: 'fake-embed',
    dims: EMBEDDING_DIMS,
    async embed(input, ctx) {
      if (opts.fail) throw opts.fail;
      texts.push(...input);
      await ctx.addCost((opts.costEach ?? 0.000001) * input.length, 'fake embeddings');
      const vectors = input.map((t) => {
        const v = new Array(EMBEDDING_DIMS).fill(0);
        for (const w of t.toLowerCase().match(/[a-z]{3,}/g) ?? []) v[[...w.replace(/s$/, '')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % EMBEDDING_DIMS, 0)] += 1;
        return normalize(v);
      });
      return { vectors, model: 'fake-embed', tokens: 1, costUsd: 0 };
    },
  };
}

/** A GitHub search result, with the defaults a test overrides. */
export const ghRepo = (fullName: string, over: Partial<GithubRepo> = {}): GithubRepo => ({
  fullName,
  url: `https://github.com/${fullName}`,
  description: null,
  homepage: null,
  language: 'TypeScript',
  topics: [],
  stars: 5000,
  forks: 100,
  openIssues: 10,
  licenseSpdx: 'MIT',
  ownerType: 'Organization',
  createdAt: '2025-01-01T00:00:00Z',
  pushedAt: '2026-11-28T00:00:00Z',
  archived: false,
  isFork: false,
  ...over,
});
