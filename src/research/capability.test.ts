import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { ReadLog } from '../tools/exa';
import { capabilityTool, loader } from './capability';

const original = loader.load;
afterEach(() => void (loader.load = original));

const sink = (lines: string[] = []) => ({ log: (l: string) => void lines.push(l), addCost: async () => {} });

test('without src/capabilities/tool.ts there is no capability tool, and nothing fails', async () => {
  loader.load = async () => null;
  assert.equal(await capabilityTool(sink(), new Map()), null);
});

test('a factory that returns the tool (or { tool }) is used, and the URLs it returned count as seen by this line', async () => {
  for (const wrap of [(t: any) => t, (t: any) => ({ tool: t })]) {
    let given: any;
    loader.load = async () => ({
      findCapabilityTool: (ctx: unknown, deps: unknown) => {
        given = { ctx, deps };
        return wrap({ name: 'find_capability', description: 'Search the index', inputSchema: { type: 'object' }, run: async () => 'Found https://github.com/acme/flow and https://flow.dev/docs.' });
      },
    });
    const log: ReadLog = new Map();
    const tool = (await capabilityTool(sink(), log))!;
    assert.equal(tool.name, 'find_capability');
    assert.equal(given.deps.log, log);
    assert.match(await tool.run({ query: 'workflows' }), /acme\/flow/);
    assert.deepEqual([...log.keys()].sort(), ['flow.dev/docs', 'github.com/acme/flow']);
  }
});

test('a module with nothing usable, or a factory that throws, leaves the line with find_open_source alone', async () => {
  const lines: string[] = [];
  loader.load = async () => ({ somethingElse: 1 });
  assert.equal(await capabilityTool(sink(lines), new Map()), null);
  loader.load = async () => ({ findCapabilityTool: () => { throw new Error('index not built'); } });
  assert.equal(await capabilityTool(sink(lines), new Map()), null);
  assert.ok(lines.some((l) => /index not built/.test(l)));
  loader.load = async () => { throw new Error('syntax error in module'); };
  assert.equal(await capabilityTool(sink(lines), new Map()), null);
  assert.ok(lines.some((l) => /could not be loaded/.test(l)));
});

test('the real loader resolves to null while the module does not exist, or to a module when it does', async () => {
  const mod = await original();
  assert.ok(mod === null || typeof mod === 'object');
});
