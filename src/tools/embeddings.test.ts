import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { all, closeDb } from '../core/db';
import { EMBEDDING_DIMS, EMBEDDING_MODEL, EMBEDDINGS_PROVIDER, embeddingCost, EmbeddingsUnavailableError, makeEmbeddings, normalize } from './embeddings';
import { fakeFetch, sink, useProviders } from './testkit';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

useProviders(EMBEDDINGS_PROVIDER);

const vec = (seed: number) => Array.from({ length: EMBEDDING_DIMS }, (_, i) => (i === seed ? 3 : 0));

test('texts are embedded in order, unit length, with the cost charged and recorded', async () => {
  const { seen } = fakeFetch([{ body: { data: [{ index: 1, embedding: vec(1) }, { index: 0, embedding: vec(0) }], usage: { total_tokens: 1000 } } }]);
  const ctx = sink();
  const res = await makeEmbeddings({ apiKey: 'sk-test' }).embed(['first', 'second'], ctx);
  const { url, init, headers, body } = seen[0];
  assert.deepEqual([url.href, init.method, headers.authorization], ['https://api.openai.com/v1/embeddings', 'POST', 'Bearer sk-test']);
  assert.deepEqual([body.model, body.input], [EMBEDDING_MODEL, ['first', 'second']]);
  assert.deepEqual([res.vectors[0][0], res.vectors[1][1]], [1, 1], 'sorted by index and normalised');
  assert.equal(res.tokens, 1000);
  assert.deepEqual(ctx.costs.map((c) => c.usd), [embeddingCost(1000)]);
  assert.equal(embeddingCost(1_000_000), 0.02);
  const rows = await all<{ input_tokens: number }>("SELECT input_tokens FROM llm_calls WHERE playbook = 'embeddings'");
  assert.deepEqual(rows.map((r) => r.input_tokens), [1000]);
});

test('without a key nothing is called and the error says so; an empty list calls nothing', async () => {
  const { seen } = fakeFetch([]);
  await assert.rejects(makeEmbeddings({ apiKey: '' }).embed(['x'], sink()), EmbeddingsUnavailableError);
  // Tests never read OPENAI_API_KEY from the environment.
  process.env.OPENAI_API_KEY = 'sk-should-not-be-used';
  try {
    await assert.rejects(makeEmbeddings().embed(['x'], sink()), EmbeddingsUnavailableError);
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
  assert.deepEqual((await makeEmbeddings({ apiKey: 'k' }).embed([], sink())).vectors, []);
  assert.equal(seen.length, 0);
});

test('a 5xx is retried (the same text gives the same vector); a wrong-sized answer is refused', async () => {
  const { seen } = fakeFetch([{ status: 502, body: {} }, { body: { data: [{ index: 0, embedding: vec(2) }], usage: { total_tokens: 3 } } }]);
  const res = await makeEmbeddings({ apiKey: 'k' }).embed(['x'], sink());
  assert.equal(seen.length, 2);
  assert.equal(res.vectors[0][2], 1);
  fakeFetch([{ body: { data: [{ index: 0, embedding: [1, 2, 3] }] } }]);
  await assert.rejects(makeEmbeddings({ apiKey: 'k' }).embed(['x'], sink()), /did not hold 1 vectors/);
});

test('normalize gives unit length and leaves a zero vector alone', () => {
  assert.deepEqual(normalize([3, 4]), [0.6, 0.8]);
  assert.deepEqual(normalize([0, 0]), [0, 0]);
});
