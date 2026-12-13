// Shared by the API tests: requests made the way @hono/node-server hands them to the app.
import { createToken, ensureWorkspace } from '../access/auth';
import { run } from '../core/db';
import { createApp } from '../server';

export const app = createApp();

/** What @hono/node-server passes as env: the socket the request arrived on. */
export const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
export const LOCAL = from('127.0.0.1');
export const REMOTE = from('203.0.113.9');
export const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

type Headers = Record<string, string>;
export type Init = { method?: string; body?: unknown; headers?: Headers; app?: { request: typeof app.request } };

export async function call(path: string, init: Init = {}, env: object = LOCAL) {
  const headers: Headers = { host: 'localhost:4747', ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  const res = await (init.app ?? app).request(`http://localhost:4747${path}`, { method: init.method ?? 'GET', headers, body }, env);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

export const post = (path: string, body: unknown = {}, headers?: Headers, env?: object) => call(path, { method: 'POST', body, headers }, env);
/** Just the status code of a request. */
export const code = async (path: string, init: Init = {}, env?: object) => (await call(path, init, env)).status;

/** A token for a workspace, made if it does not exist yet, as request headers. */
export async function tokenFor(workspaceId: string, label = workspaceId): Promise<Headers> {
  await ensureWorkspace(workspaceId);
  return { authorization: `Bearer ${(await createToken(label, workspaceId)).token}` };
}

export async function wipe(tables: string[]) {
  for (const t of tables) await run(`DELETE FROM ${t}`);
  await run("DELETE FROM workspaces WHERE id <> 'ws_default'");
}

/** The named fields of a response object, for one deepEqual instead of many equals. */
export const fields = (o: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(keys.map((k) => [k, o?.[k]]));
