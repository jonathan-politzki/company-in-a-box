import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { ReadLog } from '../tools/exa';
import { capabilityTool, loader } from './capability';

const original = loader.make;
afterEach(() => void (loader.make = original));

const sink = (lines: string[] = []) => ({ log: (l: string) => void lines.push(l), addCost: async () => {} });

test('the real tool is used, and the URLs it returned count as seen by this line', async () => {
  assert.equal((await capabilityTool(sink(), new Map()))!.name, 'find_capability');
  let given: ReadLog | undefined;
  loader.make = (_ctx, log) => {
    given = log;
    return { tool: { name: 'x', description: 'Search the index', inputSchema: { type: 'object' }, run: async () => 'Found https://github.com/acme/flow and https://flow.dev/docs.' } };
  };
  const log: ReadLog = new Map();
  const tool = (await capabilityTool(sink(), log))!;
  assert.equal(tool.name, 'find_capability');
  assert.equal(given, log);
  assert.match(await tool.run({ need: 'workflows' }), /acme\/flow/);
  assert.deepEqual([...log.keys()].sort(), ['flow.dev/docs', 'github.com/acme/flow']);
});

test('a tool that cannot be built leaves the line with find_open_source alone', async () => {
  const lines: string[] = [];
  loader.make = () => {
    throw new Error('index not built');
  };
  assert.equal(await capabilityTool(sink(lines), new Map()), null);
  assert.ok(lines.some((l) => /index not built.*find_open_source alone/.test(l)));
});
