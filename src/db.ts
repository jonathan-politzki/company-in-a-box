// The database. Postgres is the system of record.
//
//   DATABASE_URL set   -> a real Postgres server (production; API and workers
//                         are separate processes sharing it)
//   DATABASE_URL unset -> an embedded Postgres (PGlite) stored under data/, or
//                         in memory for tests. Same SQL, one process only.
//
// Every helper is async. Inside tx(), helpers use the transaction on their own
// (it is carried in async context), so code reads the same in or out of one.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config';
import type { Hypothesis, HypothesisRow, Test } from './types';

type Param = string | number | bigint | boolean | null | undefined;
interface QueryResult {
  rows: any[];
  count: number;
}
interface Executor {
  query(sql: string, params: unknown[]): Promise<QueryResult>;
  /** Several statements, no parameters. */
  exec(sql: string): Promise<void>;
}
interface Driver extends Executor {
  transaction<T>(fn: (ex: Executor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** "?" placeholders become $1, $2, ... Question marks inside quoted strings are left alone. */
export function toPg(sql: string): string {
  let n = 0;
  let out = '';
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

const clean = (params: Param[]) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));

async function pgliteDriver(dataDir: string | undefined): Promise<Driver> {
  const { PGlite } = await import('@electric-sql/pglite');
  // pgvector, for the capability index (migrations/007). Loaded here so the embedded database has what Neon has.
  const { vector } = await import('@electric-sql/pglite-pgvector');
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const db = await PGlite.create({ dataDir, extensions: { vector } });
  const wrap = (q: { query: (sql: string, params?: any[]) => Promise<any>; exec: (sql: string) => Promise<any> }): Executor => ({
    async query(sql, params) {
      const r = await q.query(sql, params as any[]);
      return { rows: r.rows, count: r.affectedRows ?? 0 };
    },
    exec: async (sql) => void (await q.exec(sql)),
  });
  return {
    ...wrap(db),
    transaction: (fn) => db.transaction((t) => fn(wrap(t))) as Promise<any>,
    close: () => db.close(),
  };
}

async function pgDriver(url: string): Promise<Driver> {
  const pg = (await import('pg')).default;
  pg.types.setTypeParser(20, (v: string) => Number(v)); // int8 (COUNT) as a number
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX ?? 10), allowExitOnIdle: true });
  pool.on('error', (e) => console.error(JSON.stringify({ level: 'error', msg: 'postgres pool error', error: e.message })));
  const wrap = (c: { query: (sql: string, params?: any[]) => Promise<any> }): Executor => ({
    async query(sql, params) {
      const r = await c.query(sql, params as any[]);
      return { rows: r.rows, count: r.rowCount ?? 0 };
    },
    exec: async (sql) => void (await c.query(sql)),
  });
  return {
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

let driverPromise: Promise<Driver> | null = null;
const txStore = new AsyncLocalStorage<Executor>();

/**
 * Apply every migration in migrations/ that has not run yet, in file-name
 * order. The whole run is one transaction holding a database-wide lock, so
 * several processes starting at once apply each migration exactly once, and a
 * failed migration leaves nothing half-applied.
 */
async function migrate(d: Driver): Promise<void> {
  const dir = join(config.root, 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  await d.transaction(async (ex) => {
    await ex.query('SELECT pg_advisory_xact_lock($1)', [724819301]);
    await ex.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const done = new Set((await ex.query('SELECT name FROM schema_migrations', [])).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      try {
        await ex.exec(readFileSync(join(dir, f), 'utf8'));
      } catch (e) {
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
      await ex.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)', [f, new Date().toISOString()]);
    }
  });
}

function driver(): Promise<Driver> {
  if (!driverPromise) {
    driverPromise = (async () => {
      const url = config.databaseUrl;
      const d = url ? await pgDriver(url) : await pgliteDriver(config.isTest ? undefined : join(config.dataDir, 'pg'));
      await migrate(d);
      return d;
    })();
  }
  return driverPromise;
}

/** Connect and migrate. Call once at startup so a bad database fails fast. */
export const initDb = async (): Promise<void> => void (await driver());
export async function closeDb(): Promise<void> {
  if (!driverPromise) return;
  const d = await driverPromise;
  driverPromise = null;
  await d.close();
}

async function exec(sql: string, params: Param[]): Promise<QueryResult> {
  const ex = txStore.getStore() ?? (await driver());
  return ex.query(toPg(sql), clean(params));
}

export const now = (): string => new Date().toISOString();

/** A short id with a prefix naming what it is, e.g. newId('t') -> "t_k3f9x2ab". */
export const newId = (prefix: string): string =>
  `${prefix}_${randomBytes(8).toString('base64url').replace(/[-_]/g, 'x').toLowerCase()}`;

/** First row, or undefined. */
export async function one<T>(sql: string, ...params: Param[]): Promise<T | undefined> {
  return (await exec(sql, params)).rows[0] as T | undefined;
}

/** All rows. */
export async function all<T>(sql: string, ...params: Param[]): Promise<T[]> {
  return (await exec(sql, params)).rows as T[];
}

/** Run a statement; returns the number of rows changed. */
export async function run(sql: string, ...params: Param[]): Promise<number> {
  return (await exec(sql, params)).count;
}

/** A COUNT or other single number. Write the column as "AS n". */
export async function count(sql: string, ...params: Param[]): Promise<number> {
  return Number((await one<{ n: number | string }>(sql, ...params))?.n ?? 0);
}

/** Insert an object as a row. Keys are column names. Returns the row as given. */
export async function insert<T extends object>(table: string, row: T): Promise<T> {
  const keys = Object.keys(row);
  await run(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, ...(Object.values(row) as Param[]));
  return row;
}

/** Insert unless a row with the same key exists. Returns true when a row was inserted. */
export async function insertIfAbsent(table: string, row: object): Promise<boolean> {
  const keys = Object.keys(row);
  const changed = await run(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`,
    ...(Object.values(row) as Param[]),
  );
  return changed > 0;
}

/** Update columns of the row with this id. */
export async function update(table: string, id: string, patch: object): Promise<void> {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  await run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(patch) as Param[]), id);
}

/**
 * Run fn in one transaction: everything in it commits together or not at all.
 * Nested calls join the outer transaction. Do not call outside services
 * inside a transaction; it holds a connection (and, embedded, the database).
 */
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  if (txStore.getStore()) return fn();
  const d = await driver();
  return d.transaction((ex) => txStore.run(ex, fn));
}

export const inTx = (): boolean => !!txStore.getStore();

export const getTest = (idOrSlug: string): Promise<Test | undefined> =>
  one<Test>('SELECT * FROM tests WHERE id = ? OR slug = ? ORDER BY created_at LIMIT 1', idOrSlug, idOrSlug);

export function parseHypothesis(row: HypothesisRow): Hypothesis {
  const { icp_json, angles_json, ...rest } = row;
  return { ...rest, icp: JSON.parse(icp_json), angles: JSON.parse(angles_json) };
}

export async function getActiveHypothesis(testId: string): Promise<Hypothesis | null> {
  const row = await one<HypothesisRow>("SELECT * FROM hypotheses WHERE test_id = ? AND status = 'active'", testId);
  return row ? parseHypothesis(row) : null;
}

const DEFAULT_WS = 'ws_default';

export async function isSuppressed(email: string, workspaceId = DEFAULT_WS): Promise<boolean> {
  return !!(await one('SELECT 1 AS x FROM suppression WHERE workspace_id = ? AND email = ?', workspaceId, email.trim().toLowerCase()));
}

export async function suppress(email: string, reason: 'unsubscribe' | 'bounce' | 'replied' | 'manual', workspaceId = DEFAULT_WS): Promise<void> {
  await insertIfAbsent('suppression', { workspace_id: workspaceId, email: email.trim().toLowerCase(), reason, created_at: now() });
}
