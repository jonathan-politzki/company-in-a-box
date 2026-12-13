import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { portfolioServer } from './mcp';

test('stdio tool contract redacts private data and disables paid research by default', async () => {
  for (const research of [false, true]) {
    let calls = 0;
    const server = portfolioServer({
      research,
      token: 'owner',
      request: async (url, options) => {
        assert.ok(String(url).startsWith('http://127.0.0.1:4747/api/'));
        assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer owner');
        assert.equal(options?.redirect, 'error');
        calls++;
        if (options?.method === 'POST') {
          assert.deepEqual(JSON.parse(String(options.body)), { kind: 'population', prompt: 'Chicago', budgetUsd: 2 });
          return Response.json({ id: 'e1' });
        }
        return Response.json({ runs: [{ plan: { name: 'My company', idea: 'private' }, booking_url: 'secret', calls: 2 }] });
      },
    });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      assert.equal(tools.includes('hunt_population'), research);
      assert.ok(!tools.some((t) => /send|approve|publish/.test(t)));
      const result = JSON.stringify(await client.callTool({ name: 'portfolio_scoreboard', arguments: {} }));
      assert.match(result, /My company/);
      assert.doesNotMatch(result, /secret|private/);
      if (research) {
        assert.ok((await client.callTool({ name: 'hunt_population', arguments: { prompt: 'Chicago', budgetUsd: 200 } })).isError);
        await client.callTool({ name: 'hunt_population', arguments: { prompt: 'Chicago', budgetUsd: 2 } });
      }
      assert.equal(calls, research ? 2 : 1);
    } finally {
      await client.close();
      await server.close();
    }
  }
});
