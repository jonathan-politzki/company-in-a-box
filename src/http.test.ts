import { after, beforeEach, test } from 'node:test';
import { closeDb } from './db';
import assert from 'node:assert/strict';
import { CircuitOpenError, HttpError, breakerOpenUntil, deps, request, resetBreaker } from './http';

// Close the embedded database, or the process can stay alive after the last test and stall the run.
after(async () => {
  await closeDb();
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
let calls = 0;
function script(...responses: (Response | Error)[]) {
  calls = 0;
  deps.fetch = async () => {
    const r = responses[Math.min(calls++, responses.length - 1)];
    if (r instanceof Error) throw r;
    return r.clone();
  };
}
beforeEach(async () => {
  deps.sleep = async () => {};
  for (const p of ['p1', 'p2', 'p3', 'p4', 'p5']) await resetBreaker(p);
});

test('a GET is retried through a 500 and returns the body', async () => {
  script(json(500, {}), json(200, { ok: 1 }));
  assert.deepEqual(await request('p1', 'https://x.test/a'), { ok: 1 });
  assert.equal(calls, 2);
});

test('a POST is not repeated when the outcome is unknown', async () => {
  script(new Error('socket hang up'), json(200, {}));
  await assert.rejects(request('p2', 'https://x.test/send', { method: 'POST', body: {} }), (e: HttpError) => e.definite === false);
  assert.equal(calls, 1);
});

test('a 4xx is a definite refusal and does not count against the provider', async () => {
  script(json(422, { error: 'bad' }));
  for (let i = 0; i < 5; i++) await assert.rejects(request('p3', 'https://x.test/a', { method: 'POST' }), (e: HttpError) => e.definite && e.status === 422);
  assert.equal(await breakerOpenUntil('p3'), null);
});

test('a 429 is retried even for a POST', async () => {
  script(json(429, {}, { 'retry-after': '1' }), json(200, { ok: true }));
  assert.deepEqual(await request('p4', 'https://x.test/a', { method: 'POST' }), { ok: true });
});

test('repeated failures open the breaker; calls are refused without reaching the provider', async () => {
  script(json(503, {}));
  for (let i = 0; i < 3; i++) await assert.rejects(request('p5', 'https://x.test/a', { method: 'POST' }));
  const before = calls;
  await assert.rejects(request('p5', 'https://x.test/a'), CircuitOpenError);
  assert.equal(calls, before);
  await resetBreaker('p5');
  script(json(200, {}));
  await request('p5', 'https://x.test/a');
});
