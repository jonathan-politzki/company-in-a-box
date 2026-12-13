// Built-in accounts, workspaces, sessions & Google OAuth sign-in for Company in a Box.
// Local use (`npm run serve` on localhost) needs zero registration; hosted or multi-user
// setups get password & Google sign-in, workspace isolation, role-based access
// (owner | admin | member | viewer), and session cookies / bearer tokens (`pvs_...`).

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { all, insert, insertIfAbsent, newId, now, one, run, tx } from '../core/db';
import { DEFAULT_WORKSPACE, ensureWorkspace, hashToken, secretsEqual } from './auth';
import { request } from '../core/http';

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface OsUser {
  id: string;
  email: string;
  name: string;
  google_sub: string | null;
  avatar_url: string | null;
  created_at: string;
}

export interface OsSessionResolved {
  sessionId: string;
  user: OsUser;
  workspaceId: string;
  role: WorkspaceRole;
  workspaces: { id: string; name: string; role: WorkspaceRole }[];
}

const SESSION_DAYS = 30;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const key = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${key}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hex] = stored.split(':');
  if (!salt || !hex || hex.length !== 128) return false;
  const derived = scryptSync(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

const cleanEmail = (raw: string): string => {
  const e = String(raw ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(e)) throw new Error('Enter a valid email address.');
  return e;
};

const slugWs = (name: string): string => {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'company';
  return `ws_${base}_${randomBytes(3).toString('hex')}`;
};

async function mintSession(userId: string, workspaceId: string): Promise<{ token: string; sessionId: string; expiresAt: string }> {
  const token = `pvs_${randomBytes(32).toString('base64url')}`;
  const sessionId = newId('ses');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  await insert('os_sessions', {
    id: sessionId,
    user_id: userId,
    workspace_id: workspaceId,
    token_hash: hashToken(token),
    expires_at: expiresAt,
    revoked_at: null,
    created_at: now(),
  });
  return { token, sessionId, expiresAt };
}

export async function registerAccount(input: {
  email: string;
  password: string;
  name: string;
  workspaceName?: string;
}): Promise<{ token: string; session: OsSessionResolved }> {
  const email = cleanEmail(input.email);
  const name = String(input.name ?? '').trim().slice(0, 120) || email.split('@')[0]!;
  if (typeof input.password !== 'string' || input.password.length < 8) {
    throw new Error('Password must be at least 8 characters.');
  }
  const existing = await one<{ id: string }>('SELECT id FROM os_users WHERE email = ?', email);
  if (existing) throw new Error('An account with that email already exists. Sign in instead.');

  const totalUsers = await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM os_users');
  const firstEver = (totalUsers?.n ?? 0) === 0;
  const workspaceId = firstEver && !input.workspaceName?.trim() ? DEFAULT_WORKSPACE : slugWs(input.workspaceName?.trim() || `${name} Workspace`);
  const userId = newId('usr');
  const pwHash = hashPassword(input.password);

  await tx(async () => {
    await ensureWorkspace(workspaceId, input.workspaceName?.trim() || (firstEver ? 'Default' : `${name} Workspace`));
    await insert('os_users', {
      id: userId,
      email,
      name,
      password_hash: pwHash,
      google_sub: null,
      avatar_url: null,
      created_at: now(),
    });
    await insert('os_workspace_members', {
      workspace_id: workspaceId,
      user_id: userId,
      role: 'owner',
      created_at: now(),
    });
  });

  const minted = await mintSession(userId, workspaceId);
  const resolved = await resolveSessionToken(minted.token);
  if (!resolved) throw new Error('Session creation failed.');
  return { token: minted.token, session: resolved };
}

export async function loginWithPassword(input: { email: string; password: string }): Promise<{ token: string; session: OsSessionResolved }> {
  const email = cleanEmail(input.email);
  const row = await one<OsUser & { password_hash: string | null }>('SELECT * FROM os_users WHERE email = ?', email);
  if (!row || !verifyPassword(input.password ?? '', row.password_hash)) {
    throw new Error('Invalid email or password.');
  }
  const membership = await one<{ workspace_id: string }>(
    'SELECT workspace_id FROM os_workspace_members WHERE user_id = ? ORDER BY created_at LIMIT 1',
    row.id,
  );
  const workspaceId = membership?.workspace_id ?? DEFAULT_WORKSPACE;
  if (!membership) {
    await ensureWorkspace(workspaceId, 'Default');
    await insertIfAbsent('os_workspace_members', { workspace_id: workspaceId, user_id: row.id, role: 'owner', created_at: now() });
  }
  const minted = await mintSession(row.id, workspaceId);
  return { token: minted.token, session: (await resolveSessionToken(minted.token))! };
}

export interface VerifiedGoogleProfile {
  sub: string;
  email: string;
  name: string;
  picture?: string | null;
}

/** Verify a Google OAuth ID token against Google's tokeninfo endpoint (or an injected verifier in tests). */
export async function loginWithGoogle(
  idToken: string,
  verifyFn?: (token: string) => Promise<VerifiedGoogleProfile>,
): Promise<{ token: string; session: OsSessionResolved }> {
  if (!idToken?.trim()) throw new Error('Google ID token is required.');
  const verify =
    verifyFn ??
    (async (tok: string): Promise<VerifiedGoogleProfile> => {
      const info = await request<any>('google_oauth', 'https://oauth2.googleapis.com/tokeninfo', {
        method: 'GET',
        query: { id_token: tok },
        timeoutMs: 15_000,
        label: 'google tokeninfo',
      });
      const expectedAud = process.env.GOOGLE_CLIENT_ID?.trim();
      if (expectedAud && info?.aud !== expectedAud) throw new Error('Google token audience does not match GOOGLE_CLIENT_ID.');
      if (!info?.sub || !info?.email || String(info.email_verified) === 'false') {
        throw new Error('Google did not return a verified email address.');
      }
      return {
        sub: String(info.sub),
        email: String(info.email).toLowerCase(),
        name: String(info.name || info.email.split('@')[0]),
        picture: typeof info.picture === 'string' ? info.picture : null,
      };
    });

  const profile = await verify(idToken.trim());
  const email = cleanEmail(profile.email);

  let user = await one<OsUser>('SELECT id, email, name, google_sub, avatar_url, created_at FROM os_users WHERE google_sub = ? OR email = ? LIMIT 1', profile.sub, email);
  if (!user) {
    const totalUsers = await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM os_users');
    const firstEver = (totalUsers?.n ?? 0) === 0;
    const wsId = firstEver ? DEFAULT_WORKSPACE : slugWs(`${profile.name} Workspace`);
    const uid = newId('usr');
    await tx(async () => {
      await ensureWorkspace(wsId, firstEver ? 'Default' : `${profile.name} Workspace`);
      await insert('os_users', {
        id: uid,
        email,
        name: profile.name.slice(0, 120),
        password_hash: null,
        google_sub: profile.sub,
        avatar_url: profile.picture ?? null,
        created_at: now(),
      });
      await insert('os_workspace_members', { workspace_id: wsId, user_id: uid, role: 'owner', created_at: now() });
    });
    user = (await one<OsUser>('SELECT id, email, name, google_sub, avatar_url, created_at FROM os_users WHERE id = ?', uid))!;
  } else if (!user.google_sub) {
    await run('UPDATE os_users SET google_sub = ?, avatar_url = COALESCE(avatar_url, ?) WHERE id = ?', profile.sub, profile.picture ?? null, user.id);
  }

  const membership = await one<{ workspace_id: string }>(
    'SELECT workspace_id FROM os_workspace_members WHERE user_id = ? ORDER BY created_at LIMIT 1',
    user.id,
  );
  const wsId = membership?.workspace_id ?? DEFAULT_WORKSPACE;
  const minted = await mintSession(user.id, wsId);
  return { token: minted.token, session: (await resolveSessionToken(minted.token))! };
}

export async function resolveSessionToken(rawToken: string): Promise<OsSessionResolved | undefined> {
  if (!rawToken || !rawToken.startsWith('pvs_') || rawToken.length > 512) return undefined;
  const h = hashToken(rawToken);
  const row = await one<{
    id: string;
    user_id: string;
    workspace_id: string;
    token_hash: string;
    expires_at: string;
    revoked_at: string | null;
  }>('SELECT * FROM os_sessions WHERE token_hash = ?', h);
  if (!row || row.revoked_at || row.expires_at <= now() || !secretsEqual(row.token_hash, h)) return undefined;

  const user = await one<OsUser>('SELECT id, email, name, google_sub, avatar_url, created_at FROM os_users WHERE id = ?', row.user_id);
  if (!user) return undefined;

  const workspaces = await all<{ id: string; name: string; role: WorkspaceRole }>(
    `SELECT w.id, w.name, m.role
       FROM os_workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = ?
      ORDER BY w.created_at`,
    user.id,
  );
  const current = workspaces.find((w) => w.id === row.workspace_id) ?? workspaces[0];
  if (!current) return undefined;

  return {
    sessionId: row.id,
    user,
    workspaceId: current.id,
    role: current.role,
    workspaces,
  };
}

export async function revokeSessionToken(rawToken: string): Promise<boolean> {
  if (!rawToken?.startsWith('pvs_')) return false;
  return (await run('UPDATE os_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', now(), hashToken(rawToken))) > 0;
}

export async function createUserWorkspace(userId: string, name: string, sessionId?: string): Promise<{ id: string; name: string }> {
  const clean = String(name ?? '').trim().slice(0, 80);
  if (!clean) throw new Error('Workspace name is required.');
  const id = slugWs(clean);
  await tx(async () => {
    await ensureWorkspace(id, clean);
    await insert('os_workspace_members', { workspace_id: id, user_id: userId, role: 'owner', created_at: now() });
    if (sessionId) await run('UPDATE os_sessions SET workspace_id = ? WHERE id = ? AND user_id = ?', id, sessionId, userId);
  });
  return { id, name: clean };
}

export async function switchSessionWorkspace(sessionId: string, userId: string, workspaceId: string): Promise<boolean> {
  const member = await one('SELECT 1 AS x FROM os_workspace_members WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
  if (!member) throw new Error('You are not a member of that workspace.');
  return (await run('UPDATE os_sessions SET workspace_id = ? WHERE id = ? AND user_id = ?', workspaceId, sessionId, userId)) > 0;
}
