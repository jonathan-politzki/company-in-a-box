// Who may call the API, and for which workspace.
//
// Three ways in, tried in this order:
//   1. A workspace API token (table api_tokens). The request is scoped to that
//      token's workspace and may not touch anything shared by all workspaces.
//   2. PIVOT_DASHBOARD_TOKEN. The owner: default workspace, and the operator
//      of the whole system (queue, circuit breakers, the stop switch).
//   3. No token set and no token sent: only a direct request from this
//      machine, addressed to this machine. Also the owner.
//   4. PIVOT_PUBLIC_VIEW=1 and no token sent: a visitor to a public showcase.
//      They read everything the owner reads. They can change nothing: every
//      write still needs a token. The people Company in a Box found are shown by first
//      name and initial, and email addresses are masked (src/server.ts).
//
// A token is shown once, when it is made. Only its sha256 is stored. Secrets
// are compared in constant time.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { all, insert, insertIfAbsent, newId, now, one, run } from '../core/db';

export const DEFAULT_WORKSPACE = 'ws_default';
export const SESSION_COOKIE = 'pivot_session';

export interface Principal {
  workspaceId: string;
  via: 'loopback' | 'dashboard_token' | 'api_token' | 'viewer' | 'session';
  /** A visitor to a public dashboard or a 'viewer' member: may read what is shown, and change nothing. */
  readOnly?: boolean;
  /** May see and change what is shared by every workspace: the queue, circuit breakers, the stop switch, playbooks. */
  operator: boolean;
  tokenId?: string;
  userId?: string;
  userEmail?: string;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
}

export interface Refusal {
  status: 401 | 403;
  error: string;
}

export interface ApiTokenRow {
  id: string;
  workspace_id: string;
  token_hash: string;
  label: string;
  created_at: string;
  revoked_at: string | null;
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Constant-time comparison. Both sides are hashed first, so length leaks nothing either. */
export const secretsEqual = (given: string, expected: string): boolean =>
  timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(expected).digest());

// ---------- workspace tokens ----------

const WORKSPACE_ID = /^ws_[a-z0-9_]{1,40}$/;

/** Make sure a workspace exists. Ids look like ws_acme. */
export async function ensureWorkspace(id: string, name?: string): Promise<void> {
  if (!WORKSPACE_ID.test(id)) throw new Error('A workspace id is "ws_" followed by lower-case letters, digits or underscores.');
  await insertIfAbsent('workspaces', { id, name: name?.trim() || id.replace(/^ws_/, ''), created_at: now() });
}

/** Create a token for a workspace. The token itself is returned here and nowhere else, ever. */
export async function createToken(label: string, workspaceId = DEFAULT_WORKSPACE): Promise<{ id: string; token: string; workspaceId: string; label: string }> {
  const clean = label.trim().slice(0, 120);
  if (!clean) throw new Error('A token needs a label, so you can tell later what it is for.');
  if (!(await one('SELECT 1 AS x FROM workspaces WHERE id = ?', workspaceId))) throw new Error(`No workspace ${workspaceId}`);
  const token = `pvt_${randomBytes(32).toString('base64url')}`;
  const id = newId('tok');
  await insert('api_tokens', { id, workspace_id: workspaceId, token_hash: hashToken(token), label: clean, created_at: now(), revoked_at: null });
  return { id, token, workspaceId, label: clean };
}

/** Tokens without their hashes. */
export const listTokens = (workspaceId?: string): Promise<Omit<ApiTokenRow, 'token_hash'>[]> =>
  workspaceId
    ? all('SELECT id, workspace_id, label, created_at, revoked_at FROM api_tokens WHERE workspace_id = ? ORDER BY created_at, id', workspaceId)
    : all('SELECT id, workspace_id, label, created_at, revoked_at FROM api_tokens ORDER BY created_at, id');

/** Returns false when there is no such live token. */
export async function revokeToken(id: string): Promise<boolean> {
  return (await run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), id)) > 0;
}

/** The live token row for a presented token, or undefined. */
export async function findToken(token: string): Promise<ApiTokenRow | undefined> {
  if (!token || token.length > 512) return undefined;
  const hash = hashToken(token);
  const row = await one<ApiTokenRow>('SELECT * FROM api_tokens WHERE token_hash = ?', hash);
  // The lookup is by hash; compare again in constant time so nothing rests on how the index compares.
  if (!row || row.revoked_at || !secretsEqual(row.token_hash, hash)) return undefined;
  return row;
}

// ---------- the request ----------

const isLoopbackAddress = (addr: string | undefined): boolean =>
  !!addr && (addr === '::1' || /^127\.\d+\.\d+\.\d+$/.test(addr) || /^::ffff:127\.\d+\.\d+\.\d+$/.test(addr));

const isLocalHostName = (host: string): boolean => {
  const name = host.replace(/:\d+$/, '').toLowerCase();
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]';
};

/** Headers a proxy or tunnel adds. With one of these, a loopback socket says nothing about who is asking. */
const FORWARD_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'];

const hostOf = (c: Context): string => c.req.header('host') ?? new URL(c.req.url).host;

export const dashboardToken = (): string => process.env.PIVOT_DASHBOARD_TOKEN?.trim() ?? '';

/** State-changing requests must come from the dashboard itself (or a non-browser client), never another site. */
function crossOriginRefusal(c: Context): Refusal | null {
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return null;
  const no: Refusal = { status: 403, error: 'Cross-origin requests are not allowed.' };
  if (method === 'OPTIONS') return no;
  const site = c.req.header('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return no;
  const origin = c.req.header('origin');
  if (origin === undefined) return null;
  let originHost = '';
  try {
    originHost = new URL(origin).host;
  } catch {
    /* "null" or malformed: refuse */
  }
  return originHost && originHost.toLowerCase() === hostOf(c).toLowerCase() ? null : no;
}

type Answer = { principal: Principal } | { refusal: Refusal };
const refuse = (status: Refusal['status'], error: string): Answer => ({ refusal: { status, error } });
const NEED_TOKEN = 'A valid token is required.';
/** PIVOT_PUBLIC_VIEW=1: anyone may read the dashboard without a token. Only together with a dashboard token, so there is an owner. */
export const publicView = (): boolean => process.env.PIVOT_PUBLIC_VIEW === '1' && !!dashboardToken();

async function findSessionPrincipal(rawToken: string): Promise<Principal | null> {
  if (!rawToken || !rawToken.startsWith('pvs_') || rawToken.length > 512) return null;
  const h = hashToken(rawToken);
  const ses = await one<{
    id: string;
    user_id: string;
    workspace_id: string;
    token_hash: string;
    expires_at: string;
    revoked_at: string | null;
  }>('SELECT * FROM os_sessions WHERE token_hash = ?', h).catch(() => undefined);
  if (!ses || ses.revoked_at || ses.expires_at <= now() || !secretsEqual(ses.token_hash, h)) return null;
  const member = await one<{ role: 'owner' | 'admin' | 'member' | 'viewer'; email: string }>(
    `SELECT m.role, u.email
       FROM os_workspace_members m JOIN os_users u ON u.id = m.user_id
      WHERE m.workspace_id = ? AND m.user_id = ?`,
    ses.workspace_id,
    ses.user_id,
  );
  if (!member) return null;
  const isViewer = member.role === 'viewer';
  return {
    workspaceId: ses.workspace_id,
    via: 'session',
    readOnly: isViewer || undefined,
    operator: ses.workspace_id === DEFAULT_WORKSPACE && (member.role === 'owner' || member.role === 'admin'),
    tokenId: ses.id,
    userId: ses.user_id,
    userEmail: member.email,
    role: member.role,
  };
}

/** Who is asking, or why they are refused. */
export async function authenticate(c: Context): Promise<Answer> {
  const header = c.req.header('authorization') ?? '';
  const cookieToken = getCookie(c, SESSION_COOKIE)?.trim() ?? '';
  const given = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() || cookieToken;
  const owner = dashboardToken();
  let principal: Principal | null = null;

  if (given) {
    if (owner && secretsEqual(given, owner)) {
      principal = { workspaceId: DEFAULT_WORKSPACE, via: 'dashboard_token', operator: true };
    } else if (given.startsWith('pvs_')) {
      principal = await findSessionPrincipal(given);
      if (principal?.readOnly && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        return refuse(403, 'Your workspace role is view-only.');
      }
    } else {
      const row = await findToken(given);
      if (row) principal = { workspaceId: row.workspace_id, via: 'api_token', operator: false, tokenId: row.id };
    }
    // A token that was sent and is wrong is never excused by where the request came from.
    if (!principal) return refuse(401, NEED_TOKEN);
  } else if (!header.trim() && publicView() && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
    // A public showcase: anyone may look at all of it, the system pages included. Only GET and HEAD reach here.
    // The showcase exposes full test history. A private run would leak via
    // test detail, exports and approvals even if its own API were hidden.
    if(await one('SELECT 1 FROM company_runs c JOIN tests t ON t.id=c.test_id WHERE t.workspace_id=? LIMIT 1', DEFAULT_WORKSPACE))
      return refuse(401, 'This workspace has private company runs. Sign in with your token.');
    principal = { workspaceId: DEFAULT_WORKSPACE, via: 'viewer', operator: true, readOnly: true };
  } else if (header.trim() || owner) {
    return refuse(401, publicView() ? 'This dashboard is view only. Sign in with the owner\'s token to change anything.' : NEED_TOKEN);
  } else {
    // No token configured and none sent: only a direct request from this machine, addressed to this machine.
    const addr = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
    if (!isLoopbackAddress(addr)) {
      return refuse(403, 'The dashboard API only answers this machine. Set PIVOT_DASHBOARD_TOKEN, or use a workspace token, to reach it from elsewhere.');
    }
    if (FORWARD_HEADERS.some((h) => c.req.header(h) !== undefined)) {
      return refuse(403, 'This request came through a proxy. Set PIVOT_DASHBOARD_TOKEN to use the dashboard through one.');
    }
    // Stops another site from reaching the API by pointing its own name at 127.0.0.1.
    if (!isLocalHostName(hostOf(c))) return refuse(403, 'The dashboard API only answers requests addressed to localhost.');
    principal = { workspaceId: DEFAULT_WORKSPACE, via: 'loopback', operator: true };
  }

  const cross = crossOriginRefusal(c);
  return cross ? { refusal: cross } : { principal };
}
