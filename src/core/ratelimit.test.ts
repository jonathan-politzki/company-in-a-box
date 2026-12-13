import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { all, closeDb, count, run } from './db';
import { createRateLimiter } from './ratelimit';

after(() => closeDb());

const rule = { limit: 3, windowMs: 60_000 };
const rows = (bucket: string) => all<{ key: string; hits: number; window_start: string; expires_at: string }>('SELECT * FROM rate_limits WHERE bucket = ? ORDER BY window_start', bucket);

function clock(start = Date.parse('2026-03-01T12:00:10.000Z')) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

test('allows up to the limit in a window, refuses after, and starts again in the next window', async () => {
  const c = clock();
  const rl = createRateLimiter({ now: c.now });
  const seen = [];
  for (let i = 0; i < 5; i++) seen.push(await rl.hit('t1', 'a', rule));
  assert.deepEqual(seen.map((d) => d.allowed), [true, true, true, false, false]);
  assert.deepEqual(seen.map((d) => d.firstDenial), [false, false, false, true, false]);
  assert.equal(seen[3].retryAfterSec, 50);
  assert.equal((await rl.hit('t1', 'b', rule)).allowed, true, 'another key has its own allowance');
  assert.equal((await rl.hit('t1-other', 'a', rule)).allowed, true, 'another bucket has its own allowance');
  c.advance(50_000);
  const next = await rl.hit('t1', 'a', rule);
  assert.equal(next.allowed, true);
  assert.equal(next.hits, 1);
});

test('two processes share one count', async () => {
  const c = clock();
  const p1 = createRateLimiter({ now: c.now });
  const p2 = createRateLimiter({ now: c.now });
  assert.equal((await p1.hit('t2', 'a', rule)).allowed, true);
  assert.equal((await p2.hit('t2', 'a', rule)).allowed, true);
  assert.equal((await p1.hit('t2', 'a', rule)).allowed, true);
  // p2 has only counted one itself; the table says three were used.
  assert.equal((await p2.hit('t2', 'a', rule)).allowed, false);
  assert.equal((await p1.hit('t2', 'a', rule)).allowed, false);
});

test('a flood does not become a flood of writes', async () => {
  const c = clock();
  const rl = createRateLimiter({ now: c.now });
  for (let i = 0; i < 500; i++) await rl.hit('t3', 'flood', rule);
  const [row] = await rows('t3');
  // Three allowed requests were written; the 497 refusals touched nothing.
  assert.equal(row.hits, 3);
  assert.equal((await rows('t3')).length, 1);
});

test('requests racing in one process cannot all get through', async () => {
  const rl = createRateLimiter({ now: clock().now });
  const results = await Promise.all(Array.from({ length: 20 }, () => rl.hit('t4', 'race', rule)));
  assert.equal(results.filter((d) => d.allowed).length, 3);
});

test('the key is stored hashed, never as given', async () => {
  const rl = createRateLimiter({ now: clock().now });
  await rl.hit('t5', '203.0.113.77', rule);
  const [row] = await rows('t5');
  assert.match(row.key, /^[0-9a-f]{40}$/);
  assert.ok(!JSON.stringify(row).includes('203.0.113.77'));
});

test('old windows are deleted, by hand and on their own', async () => {
  const c = clock();
  const rl = createRateLimiter({ now: c.now, cleanupEveryMs: 120_000 });
  await rl.hit('t6', 'a', rule);
  await rl.hit('t6', 'b', rule);
  assert.equal((await rows('t6')).length, 2);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM rate_limits WHERE bucket = 't6' AND expires_at < ?", new Date(c.now()).toISOString()), 0);

  c.advance(180_000);
  await rl.hit('t6', 'c', rule); // overdue for a sweep: this hit starts one
  for (let i = 0; i < 50 && (await rows('t6')).length > 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await rows('t6')).length, 1, 'only the live window is left');

  c.advance(180_000);
  assert.ok((await rl.cleanup()) >= 1);
  assert.equal((await rows('t6')).length, 0);
});

test('when the database fails it still limits, from memory', async () => {
  const rl = createRateLimiter({ now: clock().now });
  await run('ALTER TABLE rate_limits RENAME TO rate_limits_gone');
  try {
    const got = [];
    for (let i = 0; i < 5; i++) got.push((await rl.hit('t7', 'a', rule)).allowed);
    assert.deepEqual(got, [true, true, true, false, false]);
  } finally {
    await run('ALTER TABLE rate_limits_gone RENAME TO rate_limits');
  }
});

test('memory stays bounded however many keys are seen', async () => {
  const rl = createRateLimiter({ now: clock().now, maxLocalKeys: 50 });
  for (let i = 0; i < 300; i++) await rl.hit('t8', `k${i}`, rule);
  // Forgotten keys are still limited: the table remembers them.
  for (let i = 0; i < 3; i++) await rl.hit('t8', 'k0', rule);
  assert.equal((await rl.hit('t8', 'k0', rule)).allowed, false);
});

test('a limit of zero refuses everything without writing', async () => {
  const rl = createRateLimiter({ now: clock().now });
  assert.equal((await rl.hit('t9', 'a', { limit: 0, windowMs: 60_000 })).allowed, false);
  assert.equal((await rows('t9')).length, 0);
});
