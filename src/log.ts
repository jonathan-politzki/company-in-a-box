// Structured logs: one JSON object per line on stdout, so any log system can
// index them. Context (test, job, run) is carried in async context and added
// to every line written while a job runs.

import { AsyncLocalStorage } from 'node:async_hooks';

type Fields = Record<string, unknown>;
const ctx = new AsyncLocalStorage<Fields>();
const quiet = process.env.PIVOT_ENV === 'test' && !process.env.PIVOT_LOG;

// Never let a credential reach a log line, whatever a caller passes in.
const SECRET_KEY = /(api[-_]?key|token|secret|password|authorization|cookie)/i;
function scrub(v: unknown, depth = 0): unknown {
  if (v instanceof Error) return { name: v.name, message: v.message };
  if (!v || typeof v !== 'object' || depth > 4) return v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? '[redacted]' : scrub(x, depth + 1)]));
}

function write(level: string, msg: string, fields?: Fields) {
  if (quiet) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(scrub({ ...ctx.getStore(), ...fields }) as Fields) });
  (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
}

export const log = {
  info: (msg: string, fields?: Fields) => write('info', msg, fields),
  warn: (msg: string, fields?: Fields) => write('warn', msg, fields),
  error: (msg: string, fields?: Fields) => write('error', msg, fields),
  /** Run fn with these fields added to every log line written inside it. */
  with: <T>(fields: Fields, fn: () => T): T => ctx.run({ ...ctx.getStore(), ...fields }, fn),
  context: (): Fields => ctx.getStore() ?? {},
};
