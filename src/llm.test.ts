import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { config } from './config';
import { all, closeDb, insert, now } from './db';
import { CircuitOpenError, breakerOpenUntil, resetBreaker } from './http';
import { LLM_PROVIDER, costUsd, deps, extractJson, generateJson, loadPlaybook, playbookHash, runAgent, setClientForTests, toJsonSchema, type AgentTool } from './llm';
import { log } from './log';
import { addLearning, LEARNINGS_HEADING } from './memory';

const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const text = (t: string, extra: object = {}) => ({ model: config.modelSmart, stop_reason: 'end_turn', content: [{ type: 'text', text: t }], usage, ...extra });
const toolUse = (calls: { id: string; name: string; input: unknown }[]) => ({
  model: config.modelSmart,
  stop_reason: 'tool_use',
  content: calls.map((c) => ({ type: 'tool_use', ...c })),
  usage,
});

/** A fake client that answers from a script and records every request. */
function script(replies: (object | Error)[]) {
  const requests: any[] = [];
  setClientForTests({
    beta: {
      messages: {
        async create(params: any, options?: any) {
          requests.push({ ...structuredClone(params), __options: options });
          const next = replies.shift();
          if (!next) throw new Error('the script ran out of replies');
          if (next instanceof Error) throw next;
          return next as any;
        },
      },
    },
  });
  return requests;
}

function sink(budget?: { left: number }) {
  const costs: { usd: number; label: string }[] = [];
  const lines: string[] = [];
  return {
    costs,
    lines,
    async addCost(usd: number, label: string) {
      costs.push({ usd, label });
      if (budget) budget.left -= usd;
    },
    log(line: string) {
      lines.push(line);
    },
    ...(budget ? { remainingBudgetUsd: async () => budget.left } : {}),
  };
}

const schema = z.object({ answer: z.string(), score: z.number() });
const echo: AgentTool = {
  name: 'echo',
  description: 'Echo the input.',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  run: async (input) => `echo:${input.q}`,
};

interface CallRow {
  playbook: string;
  playbook_hash: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  ok: number;
  duration_ms: number;
  test_id: string | null;
  run_id: string | null;
}
/** In insertion order: ids are random, so rows written in the same millisecond are told apart by ctid. */
const calls = () => all<CallRow>('SELECT * FROM llm_calls ORDER BY created_at, ctid');
const apiError = (status: number, type: string, headers: Record<string, string> = {}) =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type, message: type } }, type, new Headers(headers));

let slept: number[] = [];
beforeEach(async () => {
  slept = [];
  deps.sleep = async (ms) => void slept.push(ms);
  await resetBreaker(LLM_PROVIDER);
});
afterEach(() => setClientForTests(null));
after(closeDb);

test('without a fake client, a test cannot reach the model', async () => {
  await assert.rejects(generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }), /must not call the model/);
});

test('costUsd prices input, output, cache writes and cache reads per model', () => {
  const u = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 };
  assert.equal(costUsd('claude-opus-5-5', u), 4 + 20 + 5 + 0.2);
  assert.equal(costUsd('claude-opus-5', u), 5 + 25 + 6.25 + 0.5);
  assert.ok(Math.abs(costUsd('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1000 }) - (0.005 + 0.0005)) < 1e-12);
  // Over 100K prompt tokens Haiku 5.5 moves to its second rate card.
  assert.ok(Math.abs(costUsd('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: 0 }) - 0.1) < 1e-12);
  assert.ok(costUsd('some-unknown-model', { input_tokens: 1000, output_tokens: 0 }) > 0);
  assert.equal(costUsd('claude-opus-5-5', null), 0);
});

test('extractJson reads bare, fenced and wrapped JSON', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here it is: {"a":{"b":2}} done'), { a: { b: 2 } });
  assert.throws(() => extractJson('no json here'));
});

test('toJsonSchema converts a zod schema and says when it cannot be exact', () => {
  const s = toJsonSchema(z.object({ a: z.string(), b: z.array(z.enum(['x', 'y'])), c: z.number().nullable(), d: z.string().optional() }));
  assert.equal(s.exact, true);
  assert.equal(s.schema.type, 'object');
  assert.deepEqual(s.schema.required, ['a', 'b', 'c']);
  assert.equal(s.schema.additionalProperties, false);
  assert.equal(toJsonSchema(z.object({ a: z.record(z.string()) })).exact, false);
});

test('generateJson sends the playbook as a cached system prompt and charges the cost', async () => {
  const requests = script([text('{"answer":"yes","score":2}')]);
  const ctx = sink();
  const out = await generateJson({ ctx, playbook: 'learn', input: { idea: 'An idea' }, schema });
  assert.deepEqual(out, { answer: 'yes', score: 2 });

  const [req] = requests;
  assert.equal(req.model, config.modelSmart);
  assert.equal(req.system.length, 1);
  assert.match(req.system[0].text, /^# Learn/);
  assert.deepEqual(req.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(req.fallbacks, 'default');
  assert.deepEqual(req.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.equal(req.output_config.effort, 'medium', 'effort is always stated: the default differs by model');
  assert.equal(req.__options.timeout, deps.timeoutMs, 'every request carries a timeout');
  assert.match(req.messages[0].content, /<input>[\s\S]*An idea[\s\S]*<\/input>/);
  assert.equal(req.thinking, undefined);
  assert.equal(req.temperature, undefined);

  assert.equal(ctx.costs.length, 1);
  assert.ok(Math.abs(ctx.costs[0].usd - costUsd(config.modelSmart, usage)) < 1e-12);
  assert.match(ctx.costs[0].label, /learn/);
});

test('generateJson uses the fast model when asked', async () => {
  const requests = script([text('{"answer":"a","score":1}', { model: config.modelFast })]);
  const ctx = sink();
  await generateJson({ ctx, playbook: 'learn', input: 'x', schema, model: 'fast', maxTokens: 500 });
  assert.equal(requests[0].model, config.modelFast);
  assert.equal(requests[0].max_tokens, 500);
  assert.equal(requests[0].fallbacks, undefined, 'Claude Haiku has no server-side fallback');
  assert.equal(requests[0].betas, undefined);
  assert.ok(Math.abs(ctx.costs[0].usd - costUsd(config.modelFast, usage)) < 1e-12);
});

test('generateJson retries once with the validation error, then succeeds', async () => {
  const requests = script([text('{"answer":"yes","score":"high"}'), text('{"answer":"yes","score":3}')]);
  const ctx = sink();
  const out = await generateJson({ ctx, playbook: 'learn', input: {}, schema });
  assert.equal(out.score, 3);
  assert.equal(requests.length, 2);
  const retry = requests[1].messages;
  assert.equal(retry.length, 3);
  assert.equal(retry[1].role, 'assistant');
  assert.match(retry[2].content, /not valid[\s\S]*score/);
  assert.equal(ctx.costs.length, 2);
});

test('generateJson gives up after the second invalid reply', async () => {
  const requests = script([text('not json'), text('{"answer":1}')]);
  await assert.rejects(generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }), /invalid output twice/);
  assert.equal(requests.length, 2);
});

test('a refusal is an error, and its cost is still charged', async () => {
  script([{ model: config.modelSmart, stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, content: [], usage }]);
  const ctx = sink();
  await assert.rejects(generateJson({ ctx, playbook: 'learn', input: {}, schema }), /declined.*cyber/);
  assert.equal(ctx.costs.length, 1);
});

test('when the API rejects the output schema, the call goes on without it', async () => {
  const rejected = new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'output_config.format.schema: unsupported' } }, 'output_config.format.schema: unsupported', new Headers());
  const requests = script([rejected, text('{"answer":"ok","score":1}')]);
  const out = await generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema });
  assert.equal(out.answer, 'ok');
  assert.ok(requests[0].output_config);
  assert.equal(requests[1].output_config.format, undefined);
});

test('runAgent runs tools, returns their results in one message, then validates the answer', async () => {
  const requests = script([
    toolUse([
      { id: 'tu_1', name: 'echo', input: { q: 'one' } },
      { id: 'tu_2', name: 'echo', input: { q: 'two' } },
      { id: 'tu_3', name: 'missing', input: {} },
    ]),
    text('{"answer":"done","score":1}'),
  ]);
  const ctx = sink();
  const out = await runAgent({ ctx, playbook: 'research', input: { idea: 'x' }, tools: [echo], schema });
  assert.equal(out.answer, 'done');

  assert.equal(requests[0].tools[0].name, 'echo');
  assert.deepEqual(requests[0].tools[0].input_schema, echo.inputSchema);
  assert.deepEqual(requests[0].cache_control, { type: 'ephemeral' });
  assert.equal(requests[0].tool_choice, undefined);

  const results = requests[1].messages[2].content;
  assert.equal(requests[1].messages[1].role, 'assistant');
  assert.deepEqual(results.map((r: any) => r.tool_use_id), ['tu_1', 'tu_2', 'tu_3']);
  assert.equal(results[0].content, 'echo:one');
  assert.equal(results[2].is_error, true);
  assert.equal(ctx.costs.length, 2);
});

test('a tool that throws is reported to the model as an error', async () => {
  const boom: AgentTool = { ...echo, name: 'boom', run: async () => { throw new Error('it broke'); } };
  const requests = script([toolUse([{ id: 'tu_1', name: 'boom', input: {} }]), text('{"answer":"a","score":0}')]);
  await runAgent({ ctx: sink(), playbook: 'research', input: {}, tools: [boom], schema });
  const [result] = requests[1].messages[2].content;
  assert.equal(result.is_error, true);
  assert.match(result.content, /it broke/);
});

test('runAgent closes tool use at maxTurns and asks for the final JSON', async () => {
  const requests = script([
    toolUse([{ id: 'tu_1', name: 'echo', input: { q: 'a' } }]),
    toolUse([{ id: 'tu_2', name: 'echo', input: { q: 'b' } }]),
    text('{"answer":"final","score":5}'),
  ]);
  let ran = 0;
  const counted: AgentTool = { ...echo, run: async () => `ran ${++ran}` };
  const ctx = sink();
  const out = await runAgent({ ctx, playbook: 'research', input: {}, tools: [counted], schema, maxTurns: 2 });
  assert.equal(out.answer, 'final');
  assert.equal(ran, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].tool_choice, undefined);
  assert.deepEqual(requests[2].tool_choice, { type: 'none' });
  assert.ok(requests[2].tools.length, 'the tools stay in the request so the cached prefix is unchanged');
  const last = requests[2].messages.at(-1).content;
  assert.equal(last[0].type, 'tool_result');
  assert.match(last.at(-1).text, /Tool use is now closed/);
});

test('runAgent stops tool use when the remaining budget falls below minBudgetUsd', async () => {
  const requests = script([toolUse([{ id: 'tu_1', name: 'echo', input: { q: 'a' } }]), text('{"answer":"cheap","score":1}')]);
  const budget = { left: 0.5 };
  const pricey: AgentTool = { ...echo, run: async () => { budget.left = 0.1; return 'ok'; } };
  const ctx = sink(budget);
  const out = await runAgent({ ctx, playbook: 'research', input: {}, tools: [pricey], schema, minBudgetUsd: 0.25 });
  assert.equal(out.answer, 'cheap');
  assert.deepEqual(requests[1].tool_choice, { type: 'none' });
  assert.match(requests[1].messages.at(-1).content.at(-1).text, /budget/);
});

test('runAgent with too little budget from the start never opens tool use', async () => {
  const requests = script([text('{"answer":"guess","score":0}')]);
  const out = await runAgent({ ctx: sink({ left: 0.01 }), playbook: 'research', input: {}, tools: [echo], schema, minBudgetUsd: 0.25 });
  assert.equal(out.answer, 'guess');
  assert.deepEqual(requests[0].tool_choice, { type: 'none' });
});

test('runAgent ignores minBudgetUsd when the sink has no budget', async () => {
  const requests = script([toolUse([{ id: 'tu_1', name: 'echo', input: { q: 'a' } }]), text('{"answer":"a","score":1}')]);
  await runAgent({ ctx: sink(), playbook: 'research', input: {}, tools: [echo], schema, minBudgetUsd: 100 });
  assert.equal(requests[1].tool_choice, undefined);
});

test('runAgent retries once when the final answer is invalid', async () => {
  const requests = script([text('{"answer":"a"}'), text('{"answer":"a","score":1}')]);
  const out = await runAgent({ ctx: sink(), playbook: 'research', input: {}, tools: [echo], schema });
  assert.equal(out.score, 1);
  assert.match(requests[1].messages.at(-1).content, /not valid/);
});

test('loadPlaybook appends global learnings on its topics, and rejects bad names', async () => {
  assert.ok(!(await loadPlaybook('research')).includes(LEARNINGS_HEADING));
  await addLearning({ scope: 'global', testId: null, topic: 'market', text: 'Buyers in trades reply to texts, not email.', evidence: '1 reply from 40 sent' });
  await addLearning({ scope: 'global', testId: null, topic: 'page', text: 'Short pages convert.', evidence: '3 sign-ups from 20 views' });
  const research = await loadPlaybook('research');
  assert.ok(research.startsWith('# Research'));
  assert.ok(research.includes(LEARNINGS_HEADING));
  assert.ok(research.includes('Buyers in trades'));
  assert.ok(!research.includes('Short pages convert'), 'a page learning is not shown to the research playbook');
  assert.ok((await loadPlaybook('learn')).includes('Short pages convert'));
  assert.ok(!(await loadPlaybook('learn', 'ws_other')).includes('Short pages convert'), 'another workspace does not see it');
  await assert.rejects(loadPlaybook('../.env'), /Bad playbook name/);
  await assert.rejects(loadPlaybook('no-such-playbook'), /No playbook/);
});

test('every request is recorded with the hash of the playbook as sent, tokens, cost and its test and run', async () => {
  const t = now();
  await insert('tests', { id: 't_llm', slug: 'llm', idea: 'An idea', budget_usd: 5, created_at: t, updated_at: t });
  await insert('runs', { id: 'r_llm', test_id: 't_llm', stage: 'screen', status: 'running', started_at: t });
  const before = (await calls()).length;
  const requests = script([text('{"answer":"yes","score":"high"}'), text('{"answer":"yes","score":3}')]);
  const ctx = { ...sink(), test: { id: 't_llm', workspace_id: 'ws_default' }, runId: 'r_llm' };
  await generateJson({ ctx: ctx as any, playbook: 'screen', input: {}, schema });

  const rows = (await calls()).slice(before);
  assert.equal(rows.length, 2, 'the first reply and the retry are both recorded');
  for (const row of rows) {
    assert.equal(row.playbook, 'screen');
    assert.equal(row.playbook_hash, playbookHash(requests[0].system[0].text));
    assert.match(row.playbook_hash, /^[0-9a-f]{64}$/);
    assert.equal(row.model, config.modelSmart);
    assert.equal(row.input_tokens, 1000);
    assert.equal(row.output_tokens, 100);
    assert.ok(Math.abs(row.cost_usd - costUsd(config.modelSmart, usage)) < 1e-12);
    assert.equal(row.ok, 1);
    assert.ok(row.duration_ms >= 0);
    assert.equal(row.test_id, 't_llm');
    assert.equal(row.run_id, 'r_llm');
  }
});

test('a call with no stage context takes its test and run from the log context, and survives ids that do not exist', async () => {
  const before = (await calls()).length;
  script([text('{"answer":"a","score":1}'), text('{"answer":"a","score":1}')]);
  await log.with({ test: 't_llm', run: 'r_llm' }, () => generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }));
  await log.with({ test: 't_missing', run: 'r_missing' }, () => generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }));
  const rows = (await calls()).slice(before);
  assert.deepEqual([rows[0].test_id, rows[0].run_id], ['t_llm', 'r_llm']);
  assert.deepEqual([rows[1].test_id, rows[1].run_id], [null, null], 'the call is still recorded, without the link');
});

test('a rate limit is retried with backoff, honours retry-after, and does not count against the breaker', async () => {
  const before = (await calls()).length;
  const requests = script([apiError(429, 'rate_limit_error', { 'retry-after': '7' }), apiError(429, 'rate_limit_error'), text('{"answer":"ok","score":1}')]);
  const ctx = sink();
  const out = await generateJson({ ctx, playbook: 'learn', input: {}, schema });
  assert.equal(out.answer, 'ok');
  assert.equal(requests.length, 3);
  assert.deepEqual(slept, [7000, 4000]);
  assert.equal(ctx.costs.length, 1, 'only the answered request costs anything');
  assert.deepEqual((await calls()).slice(before).map((r) => r.ok).sort(), [0, 0, 1], 'each attempt is recorded');
  assert.equal(await breakerOpenUntil(LLM_PROVIDER), null);
});

test('a rate limit that does not lift is given up on after a bounded number of retries', async () => {
  const requests = script(Array.from({ length: 10 }, () => apiError(429, 'rate_limit_error')));
  await assert.rejects(generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }), Anthropic.RateLimitError);
  assert.equal(requests.length, 1 + deps.rateLimitRetries);
});

test('an overloaded answer is retried with backoff and then succeeds', async () => {
  const requests = script([apiError(529, 'overloaded_error'), text('{"answer":"ok","score":1}')]);
  const out = await generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema });
  assert.equal(out.answer, 'ok');
  assert.equal(requests.length, 2);
  assert.equal(slept.length, 1);
  assert.ok(slept[0] >= 1000 && slept[0] <= 30_000);
  assert.equal(await breakerOpenUntil(LLM_PROVIDER), null, 'a success closes the count');
});

test('a timeout is retried once; a bad request is not retried at all', async () => {
  const timeouts = script([new Anthropic.APIConnectionTimeoutError(), new Anthropic.APIConnectionTimeoutError(), text('{"answer":"late","score":1}')]);
  await assert.rejects(generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }), Anthropic.APIConnectionTimeoutError);
  assert.equal(timeouts.length, 2);
  await resetBreaker(LLM_PROVIDER);

  const bad = script([apiError(400, 'invalid_request_error'), text('{"answer":"never","score":1}')]);
  await assert.rejects(generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }), Anthropic.BadRequestError);
  assert.equal(bad.length, 1);
  assert.equal(await breakerOpenUntil(LLM_PROVIDER), null, 'a refused request is not an outage');
});

test('repeated failures open the breaker; calls then fail fast without reaching the model', async () => {
  const requests = script(Array.from({ length: 10 }, () => apiError(503, 'api_error')));
  await assert.rejects(generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema }), (e: Error) => e instanceof Anthropic.InternalServerError || e instanceof CircuitOpenError);
  assert.equal(requests.length, 3, 'the first try and two retries');
  assert.ok(await breakerOpenUntil(LLM_PROVIDER));

  const after = script([text('{"answer":"ok","score":1}')]);
  const ctx = sink();
  await assert.rejects(generateJson({ ctx, playbook: 'learn', input: {}, schema }), CircuitOpenError);
  assert.equal(after.length, 0);
  assert.equal(ctx.costs.length, 0);

  await resetBreaker(LLM_PROVIDER);
  assert.equal((await generateJson({ ctx: sink(), playbook: 'learn', input: {}, schema })).answer, 'ok');
});
