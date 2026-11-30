import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { all, closeDb } from '../db';
import { deps as http, resetBreaker } from '../http';
import { EMBEDDING_DIMS, EMBEDDING_MODEL, EMBEDDINGS_PROVIDER, embeddingCost, EmbeddingsUnavailableError, makeEmbeddings, normalize } from './embeddings';

after(closeDb);
beforeEach(async () => {
  http.sleep = async () => {};
  await resetBreaker(EMBEDDINGS_PROVIDER);
});

const vec = (seed: number) => Array.from({ length: EMBEDDING_DIMS }, (_, i) => (i === seed ? 3 : 0));
function fakeFetch(answers: ({ status?: number; body: unknown } | Error)[]) {
  const calls: { url: string; init: any }[] = [];
  http.fetch = async (url: string, init: any) => {
    calls.push({ url, init });
    const a = answers.shift();
    if (!a) throw new Error('the script ran out of answers');
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  };
  return { calls };
}
const sink = () => {
  const costs: number[] = [];
  return { costs, ctx: { log: () => {}, addCost: async (usd: number) => void costs.push(usd) } };
};

test('texts are embedded in order, unit length, with the cost charged and recorded', async () => {
  const { calls } = fakeFetch([{ body: { data: [{ index: 1, embedding: vec(1) }, { index: 0, embedding: vec(0) }], usage: { total_tokens: 1000 } } }]);
  const { ctx, costs } = sink();
  const res = await makeEmbeddings({ apiKey: 'sk-test' }).embed(['first', 'second'], ctx);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/embeddings');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, EMBEDDING_MODEL);
  assert.deepEqual(body.input, ['first', 'second']);
  assert.equal(res.vectors[0][0], 1, 'sorted by index and normalised');
  assert.equal(res.vectors[1][1], 1);
  assert.equal(res.tokens, 1000);
  assert.deepEqual(costs, [embeddingCost(1000)]);
  assert.equal(embeddingCost(1_000_000), 0.02);
  const rows = await all<{ playbook: string; cost_usd: number; input_tokens: number }>("SELECT playbook, cost_usd, input_tokens FROM llm_calls WHERE playbook = 'embeddings'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].input_tokens, 1000);
});

test('without a key nothing is called and the error says so', async () => {
  const { calls } = fakeFetch([]);
  await assert.rejects(makeEmbeddings({ apiKey: '' }).embed(['x'], sink().ctx), EmbeddingsUnavailableError);
  assert.equal(calls.length, 0);
  // Tests never read OPENAI_API_KEY from the environment.
  process.env.OPENAI_API_KEY = 'sk-should-not-be-used';
  try {
    await assert.rejects(makeEmbeddings().embed(['x'], sink().ctx), EmbeddingsUnavailableError);
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
});

test('a 5xx is retried (the same text gives the same vector); a wrong-sized answer is refused', async () => {
  const { calls } = fakeFetch([{ status: 502, body: {} }, { body: { data: [{ index: 0, embedding: vec(2) }], usage: { total_tokens: 3 } } }]);
  const res = await makeEmbeddings({ apiKey: 'k' }).embed(['x'], sink().ctx);
  assert.equal(calls.length, 2);
  assert.equal(res.vectors[0][2], 1);
  fakeFetch([{ body: { data: [{ index: 0, embedding: [1, 2, 3] }] } }]);
  await assert.rejects(makeEmbeddings({ apiKey: 'k' }).embed(['x'], sink().ctx), /did not hold 1 vectors/);
});

test('an empty list costs nothing and calls nothing', async () => {
  const { calls } = fakeFetch([]);
  assert.deepEqual((await makeEmbeddings({ apiKey: 'k' }).embed([], sink().ctx)).vectors, []);
  assert.equal(calls.length, 0);
});

test('normalize gives unit length and leaves a zero vector alone', () => {
  assert.deepEqual(normalize([3, 4]), [0.6, 0.8]);
  assert.deepEqual(normalize([0, 0]), [0, 0]);
});
