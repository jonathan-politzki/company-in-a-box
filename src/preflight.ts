// Checks configuration when a process starts, and refuses to start with a
// plain message naming the variable when something the role needs is missing
// or wrong. A typo in a limit, or live sending without a postal address,
// should stop the process at second one, not surface in a send at 3am.
//
// src/config.ts is forgiving on purpose (a bad number silently becomes the
// default); this is the strict reading of the same environment.

import { z } from 'zod';
import { parseDomainList } from './config';
import { log } from './log';

export type Role = 'api' | 'public' | 'worker' | 'serve' | 'migrate';

/**
 * The most emails Pivot will ever send in a day, whatever PIVOT_DAILY_SEND_CAP
 * says. One warmed mailbox carries about 20 cold emails a day; a cap far above
 * what the sending account can carry burns the domain. Raising this is a code
 * change on purpose, made together with adding mailboxes.
 */
export const DAILY_SEND_CAP_CEILING = 200;

type Env = Record<string, string | undefined>;

export class PreflightError extends Error {
  constructor(
    public role: Role,
    public problems: string[],
  ) {
    super(`Pivot (${role}) cannot start. ${problems.length === 1 ? 'Fix this' : `Fix these ${problems.length}`}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'PreflightError';
  }
}

// ---------- the schema ----------

const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : typeof v === 'string' ? v.trim() : v);

/** A number written in the environment. Rejects "abc", "12px" and anything out of range. */
function numeric(name: string, opts: { min: number; max: number; int?: boolean; exclusiveMin?: boolean }) {
  const range = `${opts.int ? 'a whole number' : 'a number'} ${opts.exclusiveMin ? 'above' : 'from'} ${opts.min} ${opts.exclusiveMin ? 'and up to' : 'to'} ${opts.max}`;
  return z.preprocess(
    blank,
    z
      .string()
      .optional()
      .superRefine((v, ctx) => {
        if (v === undefined) return;
        const n = Number(v);
        const ok = Number.isFinite(n) && (!opts.int || Number.isInteger(n)) && (opts.exclusiveMin ? n > opts.min : n >= opts.min) && n <= opts.max;
        if (!ok) ctx.addIssue({ code: 'custom', message: `${name} must be ${range} (it is "${v.slice(0, 20)}").` });
      }),
  );
}

/** A URL. The value is never echoed: several of these carry credentials. */
function url(name: string, protocols: string[], what: string) {
  return z.preprocess(
    blank,
    z
      .string()
      .optional()
      .superRefine((v, ctx) => {
        if (v === undefined) return;
        let ok = false;
        try {
          ok = protocols.includes(new URL(v).protocol);
        } catch {
          /* not a URL */
        }
        if (!ok) ctx.addIssue({ code: 'custom', message: `${name} must be ${what}.` });
      }),
  );
}

const text = z.preprocess(blank, z.string().optional());

/** One of a few words. A typo is refused instead of quietly meaning the default. */
function oneOf(name: string, allowed: string[], why: string) {
  return z.preprocess(
    blank,
    z
      .string()
      .optional()
      .superRefine((v, ctx) => {
        if (v !== undefined && !allowed.includes(v)) {
          ctx.addIssue({ code: 'custom', message: `${name} must be ${allowed.map((a) => `"${a}"`).join(' or ')} (it is "${v.slice(0, 20)}"). ${why}` });
        }
      }),
  );
}

const Schema = z.object({
  NODE_ENV: text,
  DATABASE_URL: url('DATABASE_URL', ['postgres:', 'postgresql:'], 'a Postgres connection string starting with postgres://'),
  PG_POOL_MAX: numeric('PG_POOL_MAX', { min: 1, max: 200, int: true }),

  ANTHROPIC_API_KEY: text,
  EXA_API_KEY: text,
  APOLLO_API_KEY: text,
  CRUSTDATA_API_KEY: text,
  APIFY_TOKEN: text,
  PIVOT_APIFY_MAX_USD_PER_DAY: numeric('PIVOT_APIFY_MAX_USD_PER_DAY', { min: 0, max: 100 }),
  PIVOT_PEOPLE_PROVIDER: oneOf('PIVOT_PEOPLE_PROVIDER', ['apollo', 'apify', 'crustdata'], 'It names where prospects and their work emails come from; leave it unset to use whichever key is set.'),
  INSTANTLY_API_KEY: text,

  PIVOT_SEND_MODE: oneOf('PIVOT_SEND_MODE', ['dry_run', 'instantly'], 'Anything else is treated as dry_run, which is probably not what was meant.'),
  INSTANTLY_SENDING_ACCOUNT: text,
  PIVOT_SHARED_SENDER: oneOf('PIVOT_SHARED_SENDER', ['allow', 'refuse'], 'Only "allow" lets a test without its own mailbox send from INSTANTLY_SENDING_ACCOUNT; anything else refuses.'),
  PIVOT_PROTECTED_DOMAINS: text,
  OUTBOUND_POSTAL_ADDRESS: text,
  SENDER_NAME: text,
  SENDER_COMPANY: text,
  PIVOT_WEBHOOK_SECRET: text,
  PIVOT_ACK_NO_WEBHOOK_SECRET: text,

  PIVOT_DAILY_SEND_CAP: numeric('PIVOT_DAILY_SEND_CAP', { min: 0, max: DAILY_SEND_CAP_CEILING, int: true }),
  PIVOT_BATCH_SIZE: numeric('PIVOT_BATCH_SIZE', { min: 1, max: 100, int: true }),
  PIVOT_TEST_BUDGET_USD: numeric('PIVOT_TEST_BUDGET_USD', { min: 0, max: 1000, exclusiveMin: true }),
  PIVOT_MAX_CYCLES: numeric('PIVOT_MAX_CYCLES', { min: 1, max: 20, int: true }),
  PIVOT_SIGNAL_WINDOW_HOURS: numeric('PIVOT_SIGNAL_WINDOW_HOURS', { min: 0, max: 720, exclusiveMin: true }),
  PIVOT_MAX_IN_MARKET: numeric('PIVOT_MAX_IN_MARKET', { min: 1, max: 100_000, int: true }),
  PIVOT_TAKEOFF_MIN_SENT: numeric('PIVOT_TAKEOFF_MIN_SENT', { min: 1, max: 100_000, int: true }),
  PIVOT_TAKEOFF_BAR: numeric('PIVOT_TAKEOFF_BAR', { min: 0, max: 1, exclusiveMin: true }),

  PIVOT_WORKER_CONCURRENCY: numeric('PIVOT_WORKER_CONCURRENCY', { min: 1, max: 64, int: true }),
  PIVOT_JOB_LEASE_MS: numeric('PIVOT_JOB_LEASE_MS', { min: 10_000, max: 3_600_000, int: true }),
  PIVOT_JOB_MAX_ATTEMPTS: numeric('PIVOT_JOB_MAX_ATTEMPTS', { min: 1, max: 20, int: true }),

  PORT: numeric('PORT', { min: 1, max: 65_535, int: true }),
  PUBLIC_PORT: numeric('PUBLIC_PORT', { min: 1, max: 65_535, int: true }),
  PIVOT_SHUTDOWN_GRACE_MS: numeric('PIVOT_SHUTDOWN_GRACE_MS', { min: 1000, max: 600_000, int: true }),
  PIVOT_TRUST_PROXY: oneOf('PIVOT_TRUST_PROXY', ['1', '0'], 'Only "1" turns it on; anything else is ignored, which behind a proxy makes every visitor look like one address.'),
  PIVOT_AUTO_APPROVE: oneOf('PIVOT_AUTO_APPROVE', ['off', 'earned'], 'Anything but "earned" leaves every batch held for a person.'),
  PIVOT_AUTO_APPROVE_MIN_BATCHES: numeric('PIVOT_AUTO_APPROVE_MIN_BATCHES', { min: 1, max: 10_000, int: true }),
  PIVOT_AUTO_APPROVE_CONTROL_SHARE: numeric('PIVOT_AUTO_APPROVE_CONTROL_SHARE', { min: 0, max: 1 }),
  PIVOT_APOLLO_CREDIT_USD: numeric('PIVOT_APOLLO_CREDIT_USD', { min: 0, max: 100 }),
  PIVOT_CRUSTDATA_CREDIT_USD: numeric('PIVOT_CRUSTDATA_CREDIT_USD', { min: 0, max: 100 }),
  PUBLIC_BASE_URL: url('PUBLIC_BASE_URL', ['http:', 'https:'], 'a URL starting with https:// (or http://)'),
  PIVOT_DASHBOARD_URL: url('PIVOT_DASHBOARD_URL', ['http:', 'https:'], 'a URL starting with https:// (or http://)'),
  PIVOT_DASHBOARD_TOKEN: text,
  PIVOT_SLACK_WEBHOOK_URL: url('PIVOT_SLACK_WEBHOOK_URL', ['https:'], 'a Slack incoming webhook URL starting with https://'),
});

/** Names whose values are credentials. The summary says only whether each is set. */
const SECRETS = [
  'DATABASE_URL',
  'ANTHROPIC_API_KEY',
  'EXA_API_KEY',
  'APOLLO_API_KEY',
  'CRUSTDATA_API_KEY',
  'APIFY_TOKEN',
  'INSTANTLY_API_KEY',
  'PIVOT_WEBHOOK_SECRET',
  'PIVOT_DASHBOARD_TOKEN',
  'PIVOT_SLACK_WEBHOOK_URL',
] as const;

function isLocalUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '::' || /^127\./.test(host) || host.endsWith('.localhost') || host.endsWith('.local');
  } catch {
    return true;
  }
}

const truthy = (v: string | undefined) => !!v && /^(1|true|yes)$/i.test(v);

export interface PreflightReport {
  problems: string[];
  warnings: string[];
  /** Safe to log: no secret values, only which are set. */
  summary: Record<string, unknown>;
  /** True when the API has no owner token in the environment, so a workspace token must exist in the database. */
  needsApiTokenInDatabase: boolean;
}

/**
 * The checks, as a pure function of the environment, so they can be tested.
 * Every problem names the variable to change.
 */
export function checkConfig(role: Role, env: Env = process.env): PreflightReport {
  const problems: string[] = [];
  const warnings: string[] = [];

  const parsed = Schema.safeParse(env);
  if (!parsed.success) for (const issue of parsed.error.issues) problems.push(issue.message);
  // Use what did parse for the checks across variables; a variable that failed is already reported.
  const bad = new Set(parsed.success ? [] : parsed.error.issues.map((i) => String(i.path[0])));
  const get = (name: keyof z.infer<typeof Schema>): string | undefined => {
    if (bad.has(name)) return undefined;
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  const number = (name: keyof z.infer<typeof Schema>, fallback: number) => (get(name) === undefined ? fallback : Number(get(name)));

  const production = get('NODE_ENV') === 'production';
  const live = get('PIVOT_SEND_MODE') === 'instantly';
  const runsStages = role === 'worker' || role === 'serve';
  const servesApi = role === 'api' || role === 'serve';
  const servesPublic = role === 'public' || role === 'serve';
  const need = (name: keyof z.infer<typeof Schema>, why: string) => {
    if (!get(name) && !bad.has(name)) problems.push(`${name} is not set. ${why}`);
  };

  // What each role cannot work without.
  if (runsStages) {
    need('ANTHROPIC_API_KEY', 'A worker calls the model at every stage.');
    if (!get('EXA_API_KEY')) warnings.push('EXA_API_KEY is not set: the research stage will fail and tests will pause there.');
    // Prospects and their work emails come from one people provider (src/tools/people.ts). A worker needs at least one.
    // Unset, the first of these with a key is used, in this order (the same order as in people.ts).
    const peopleKey = { apollo: 'APOLLO_API_KEY', apify: 'APIFY_TOKEN', crustdata: 'CRUSTDATA_API_KEY' } as const;
    type PeopleProvider = keyof typeof peopleKey;
    const wanted = get('PIVOT_PEOPLE_PROVIDER') as PeopleProvider | undefined;
    const inUse = wanted ?? (Object.keys(peopleKey) as PeopleProvider[]).find((p) => !!get(peopleKey[p]));
    if (wanted && !get(peopleKey[wanted])) {
      warnings.push(`PIVOT_PEOPLE_PROVIDER is "${wanted}" but ${peopleKey[wanted]} is not set: no prospects can be found and tests will pause at the prospects stage.`);
    } else if (!inUse && !bad.has('PIVOT_PEOPLE_PROVIDER')) {
      warnings.push('None of APOLLO_API_KEY, APIFY_TOKEN and CRUSTDATA_API_KEY is set: there is no people provider, so no prospects can be found and tests will pause at the prospects stage.');
    } else if (inUse === 'apify' && get(peopleKey.apify) && get('PIVOT_APIFY_MAX_USD_PER_DAY') !== undefined && number('PIVOT_APIFY_MAX_USD_PER_DAY', 2) === 0) {
      warnings.push('PIVOT_APIFY_MAX_USD_PER_DAY is 0 and Apify is the people provider: every people search costs money there, so none can run and tests will pause at the prospects stage.');
    }
  }

  // Live sending. The worker is the process that sends; the others build links people receive.
  if (live && role !== 'migrate') {
    if (runsStages) {
      const why = 'PIVOT_SEND_MODE=instantly sends real email, which needs it.';
      need('INSTANTLY_API_KEY', why);
      // Each test sends from its own mailbox (src/senders.ts). The shared one is needed only when it is allowed.
      if (get('PIVOT_SHARED_SENDER') === 'allow') {
        need('INSTANTLY_SENDING_ACCOUNT', `${why} With PIVOT_SHARED_SENDER=allow it is the shared mailbox a test without its own sends from.`);
      }
      need('OUTBOUND_POSTAL_ADDRESS', `${why} Commercial email must carry a postal address.`);
      need('SENDER_NAME', `${why} Email is signed by a real person.`);
    }
    const base = get('PUBLIC_BASE_URL');
    if (!bad.has('PUBLIC_BASE_URL')) {
      if (!base) problems.push('PUBLIC_BASE_URL is not set. With PIVOT_SEND_MODE=instantly, email carries links to it, so it must be the public address of the public edge (https://...).');
      else if (isLocalUrl(base)) problems.push('PUBLIC_BASE_URL points at this machine. With PIVOT_SEND_MODE=instantly, email carries links to it, so it must be the public address of the public edge (https://...).');
      else if (!base.startsWith('https://')) warnings.push('PUBLIC_BASE_URL is not https: links in email will be plain http and sign-up cookies will not be marked secure.');
    }
    if (number('PIVOT_DAILY_SEND_CAP', 20) === 0) warnings.push('PIVOT_DAILY_SEND_CAP is 0: live sending is on but nothing can be sent.');
    if (!parseDomainList(get('PIVOT_PROTECTED_DOMAINS') ?? '').length) {
      warnings.push(
        'PIVOT_PROTECTED_DOMAINS is not set: with live sending on, nothing stops a mailbox on your own company domain from being given to a test. Set it to your own domains (comma separated) so no cold email can ever go from them.',
      );
    }
  }
  // The shared mailbox on a protected domain is refused whatever the mode: it would be the owner's own email.
  {
    const shared = get('INSTANTLY_SENDING_ACCOUNT')?.toLowerCase();
    const domain = shared?.split('@')[1] ?? '';
    const hit = parseDomainList(get('PIVOT_PROTECTED_DOMAINS') ?? '').find((p) => domain === p || domain.endsWith(`.${p}`));
    if (hit && get('PIVOT_SHARED_SENDER') === 'allow') {
      problems.push(`INSTANTLY_SENDING_ACCOUNT is on ${hit}, which PIVOT_PROTECTED_DOMAINS protects, and PIVOT_SHARED_SENDER=allow would send cold email from it. Use a mailbox on another domain, or remove PIVOT_SHARED_SENDER.`);
    } else if (hit) {
      warnings.push(`INSTANTLY_SENDING_ACCOUNT is on ${hit}, a protected domain. It is never used to send.`);
    }
  }
  if (number('PIVOT_BATCH_SIZE', 10) > number('PIVOT_DAILY_SEND_CAP', 20) && number('PIVOT_DAILY_SEND_CAP', 20) > 0) {
    warnings.push('PIVOT_BATCH_SIZE is larger than PIVOT_DAILY_SEND_CAP: a batch can never be sent in one day.');
  }
  if (runsStages && get('DATABASE_URL') && number('PIVOT_WORKER_CONCURRENCY', 4) + 2 > number('PG_POOL_MAX', 10)) {
    warnings.push('PG_POOL_MAX is smaller than PIVOT_WORKER_CONCURRENCY + 2: jobs will wait for a database connection.');
  }

  // Production.
  let needsApiTokenInDatabase = false;
  if (production) {
    need(
      'DATABASE_URL',
      'In production (NODE_ENV=production) Pivot needs a Postgres server: the embedded database can be opened by one process only, and the API, the public edge and the workers are separate processes.',
    );
    if (servesApi) {
      const token = get('PIVOT_DASHBOARD_TOKEN');
      if (token && token.length < 24) problems.push('PIVOT_DASHBOARD_TOKEN is too short. It opens the whole system; use at least 24 random characters (openssl rand -base64 32).');
      // Without the owner's token, the API is only usable with a workspace token, so one must exist.
      if (!token) needsApiTokenInDatabase = true;
    }
    if (live && role !== 'migrate' && !get('PIVOT_WEBHOOK_SECRET') && !truthy(get('PIVOT_ACK_NO_WEBHOOK_SECRET'))) {
      problems.push(
        'PIVOT_WEBHOOK_SECRET is not set. With PIVOT_SEND_MODE=instantly in production, bounces and unsubscribes should arrive by a webhook nobody else can forge. Set it, or set PIVOT_ACK_NO_WEBHOOK_SECRET=1 to accept that replies, bounces and unsubscribes are only picked up by polling.',
      );
    }
    if (servesPublic && get('PIVOT_TRUST_PROXY') !== '1') {
      warnings.push('PIVOT_TRUST_PROXY is not 1: behind a TLS proxy every visitor will look like the proxy, so rate limits and custom domains will not work. Set it to 1 when (and only when) a proxy you control is in front.');
    }
    if (get('PIVOT_AUTO_APPROVE') === 'earned' && live) warnings.push('PIVOT_AUTO_APPROVE=earned with live sending: batches of a playbook version that has earned it are sent without a person approving each one.');
    if (servesPublic && get('PUBLIC_BASE_URL') && isLocalUrl(get('PUBLIC_BASE_URL')!)) {
      warnings.push('PUBLIC_BASE_URL points at this machine: landing page links will not work for anyone else.');
    }
  } else if (role !== 'serve' && role !== 'migrate' && !get('DATABASE_URL')) {
    warnings.push(`DATABASE_URL is not set: "pivot ${role}" will use the embedded database, which no other process can open at the same time. Use "pivot serve", or set DATABASE_URL.`);
  }

  const summary = {
    role,
    production,
    database: get('DATABASE_URL') ? 'postgres' : 'embedded',
    sendMode: live ? 'instantly' : 'dry_run',
    limits: {
      dailySendCap: number('PIVOT_DAILY_SEND_CAP', 20),
      dailySendCapCeiling: DAILY_SEND_CAP_CEILING,
      batchSize: number('PIVOT_BATCH_SIZE', 10),
      testBudgetUsd: number('PIVOT_TEST_BUDGET_USD', 5),
      maxCycles: number('PIVOT_MAX_CYCLES', 3),
      maxInMarket: number('PIVOT_MAX_IN_MARKET', 25),
      signalWindowHours: number('PIVOT_SIGNAL_WINDOW_HOURS', 72),
    },
    worker: runsStages ? { concurrency: number('PIVOT_WORKER_CONCURRENCY', 4), leaseMs: number('PIVOT_JOB_LEASE_MS', 300_000), maxAttempts: number('PIVOT_JOB_MAX_ATTEMPTS', 3) } : undefined,
    port: role === 'api' || role === 'serve' ? number('PORT', 4747) : role === 'public' ? number('PUBLIC_PORT', 4748) : undefined,
    trustProxy: get('PIVOT_TRUST_PROXY') === '1',
    autoApprove: get('PIVOT_AUTO_APPROVE') === 'earned' ? 'earned' : 'off',
    publicBaseUrl: get('PUBLIC_BASE_URL') ?? '(default: localhost)',
    // Names only. "configured" and "missing" are lists of variable names, never values.
    configured: SECRETS.filter((s) => !!env[s]?.trim()),
    missing: SECRETS.filter((s) => !env[s]?.trim()),
    sender: {
      account: get('INSTANTLY_SENDING_ACCOUNT') ? 'set' : 'unset',
      sharedSender: get('PIVOT_SHARED_SENDER') === 'allow' ? 'allow' : 'refuse',
      protectedDomains: parseDomainList(get('PIVOT_PROTECTED_DOMAINS') ?? '').length,
      postalAddress: get('OUTBOUND_POSTAL_ADDRESS') ? 'set' : 'unset', name: get('SENDER_NAME') ? 'set' : 'unset' },
    warnings: warnings.length,
  };

  return { problems, warnings, summary, needsApiTokenInDatabase };
}

/** Whether any live workspace token exists. Opens the database, so it runs only once the configuration is otherwise sound. */
async function hasWorkspaceToken(): Promise<boolean> {
  const { count } = await import('./db');
  return (await count('SELECT COUNT(*)::int AS n FROM api_tokens WHERE revoked_at IS NULL')) > 0;
}

/**
 * Check the configuration for this role. Throws PreflightError (the message
 * lists every problem) or returns after logging one line that summarises the
 * configuration, with secrets shown only as set or unset.
 */
export async function preflight(role: Role, opts: { env?: Env; hasWorkspaceToken?: () => Promise<boolean> } = {}): Promise<void> {
  const report = checkConfig(role, opts.env ?? process.env);
  if (!report.problems.length && report.needsApiTokenInDatabase) {
    let found = false;
    try {
      found = await (opts.hasWorkspaceToken ?? hasWorkspaceToken)();
    } catch (e) {
      report.problems.push(`The database could not be read to look for an API token: ${(e as Error).message}`);
    }
    if (!found && !report.problems.length) {
      report.problems.push(
        'PIVOT_DASHBOARD_TOKEN is not set and no workspace API token exists. In production the API must not be open: set PIVOT_DASHBOARD_TOKEN to at least 24 random characters (openssl rand -base64 32), or create a workspace token first.',
      );
    }
  }
  if (report.problems.length) throw new PreflightError(role, report.problems);
  for (const w of report.warnings) log.warn('preflight warning', { role, warning: w });
  log.info('preflight ok', report.summary);
}
