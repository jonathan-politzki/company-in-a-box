// Checks configuration when a process starts and refuses to start, naming the variable, when something
// the role needs is missing or wrong: a typo in a limit should stop the process at second one, not
// surface in a send at 3am. src/core/config.ts is forgiving on purpose; this is the strict reading.

import { z } from 'zod';
import { defaultModels, parseDomainList } from './config';
import { detectVendor, type ModelVendor } from '../model/model-gateway';
import { log } from './log';

export type Role = 'api' | 'public' | 'worker' | 'serve' | 'migrate';

/**
 * The most emails Company in a Box will ever send in a day, whatever PIVOT_DAILY_SEND_CAP says. One warmed mailbox
 * carries about 20 cold emails a day; a cap far above that burns the domain. Raising this is a code
 * change on purpose, made together with adding mailboxes.
 */
export const DAILY_SEND_CAP_CEILING = 200;

type Env = Record<string, string | undefined>;

export class PreflightError extends Error {
  constructor(
    public role: Role,
    public problems: string[],
  ) {
    super(`Company in a Box (${role}) cannot start. ${problems.length === 1 ? 'Fix this' : `Fix these ${problems.length}`}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'PreflightError';
  }
}

// ---------- the schema ----------

const blank = (v: unknown) => (typeof v === 'string' ? v.trim() || undefined : v);
const text = z.preprocess(blank, z.string().optional());

/** A variable that, when set, must pass `problem` (which returns the message, or null when the value is fine). */
const checked = (problem: (v: string) => string | null) =>
  z.preprocess(
    blank,
    z
      .string()
      .optional()
      .superRefine((v, ctx) => {
        const message = v === undefined ? null : problem(v);
        if (message) ctx.addIssue({ code: 'custom', message });
      }),
  );

/** A number written in the environment. Rejects "abc", "12px" and anything out of range. */
function numeric(name: string, opts: { min: number; max: number; int?: boolean; exclusiveMin?: boolean }) {
  const range = `${opts.int ? 'a whole number' : 'a number'} ${opts.exclusiveMin ? 'above' : 'from'} ${opts.min} ${opts.exclusiveMin ? 'and up to' : 'to'} ${opts.max}`;
  return checked((v) => {
    const n = Number(v);
    const ok = Number.isFinite(n) && (!opts.int || Number.isInteger(n)) && (opts.exclusiveMin ? n > opts.min : n >= opts.min) && n <= opts.max;
    return ok ? null : `${name} must be ${range} (it is "${v.slice(0, 20)}").`;
  });
}

/** A URL. The value is never echoed: several of these carry credentials. */
const url = (name: string, protocols: string[], what: string) =>
  checked((v) => {
    try {
      if (protocols.includes(new URL(v).protocol)) return null;
    } catch {
      /* not a URL */
    }
    return `${name} must be ${what}.`;
  });

/** One of a few words. A typo is refused instead of quietly meaning the default. */
const oneOf = (name: string, allowed: string[], why: string) =>
  checked((v) => (allowed.includes(v) ? null : `${name} must be ${allowed.map((a) => `"${a}"`).join(' or ')} (it is "${v.slice(0, 20)}"). ${why}`));

const webUrl = (name: string) => url(name, ['http:', 'https:'], 'a URL starting with https:// (or http://)');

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
  PIVOT_AUTO_APPROVE: oneOf('PIVOT_AUTO_APPROVE', ['off', 'earned', 'auto', 'full'], '"earned" lets a playbook version that has earned it send without a person; "auto" (or "full") approves every batch; "off" holds every batch for a person.'),
  PIVOT_AUTO_APPROVE_MIN_BATCHES: numeric('PIVOT_AUTO_APPROVE_MIN_BATCHES', { min: 1, max: 10_000, int: true }),
  PIVOT_AUTO_APPROVE_CONTROL_SHARE: numeric('PIVOT_AUTO_APPROVE_CONTROL_SHARE', { min: 0, max: 1 }),
  PIVOT_APOLLO_CREDIT_USD: numeric('PIVOT_APOLLO_CREDIT_USD', { min: 0, max: 100 }),
  PIVOT_CRUSTDATA_CREDIT_USD: numeric('PIVOT_CRUSTDATA_CREDIT_USD', { min: 0, max: 100 }),
  PUBLIC_BASE_URL: webUrl('PUBLIC_BASE_URL'),
  PIVOT_LLM_BASE_URL: webUrl('PIVOT_LLM_BASE_URL'),
  OPENAI_COMPATIBLE_BASE_URL: webUrl('OPENAI_COMPATIBLE_BASE_URL'),
  OLLAMA_BASE_URL: webUrl('OLLAMA_BASE_URL'),
  PIVOT_DASHBOARD_URL: webUrl('PIVOT_DASHBOARD_URL'),
  PIVOT_DASHBOARD_TOKEN: text,
  PIVOT_SLACK_WEBHOOK_URL: url('PIVOT_SLACK_WEBHOOK_URL', ['https:'], 'a Slack incoming webhook URL starting with https://'),
});

/** Keys of the other model providers. Listed as configured when set; never as missing, since one provider is enough. */
const OTHER_MODEL_KEYS = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'PIVOT_LLM_API_KEY', 'OPENAI_COMPATIBLE_API_KEY'];

/** Names whose values are credentials. The summary says only whether each is set. */
const SECRETS = [
  ...['DATABASE_URL', 'ANTHROPIC_API_KEY', 'EXA_API_KEY', 'APOLLO_API_KEY', 'CRUSTDATA_API_KEY', 'APIFY_TOKEN'],
  ...['INSTANTLY_API_KEY', 'PIVOT_WEBHOOK_SECRET', 'PIVOT_DASHBOARD_TOKEN', 'PIVOT_SLACK_WEBHOOK_URL'],
];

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

/** The checks, as a pure function of the environment so they can be tested. Every problem names the variable to change. */
export function checkConfig(role: Role, env: Env = process.env): PreflightReport {
  const problems: string[] = [];
  const warnings: string[] = [];

  const parsed = Schema.safeParse(env);
  if (!parsed.success) for (const issue of parsed.error.issues) problems.push(issue.message);
  // Use what did parse for the checks across variables; a variable that failed is already reported.
  const bad = new Set(parsed.success ? [] : parsed.error.issues.map((i) => String(i.path[0])));
  type Name = keyof z.infer<typeof Schema>;
  const get = (name: Name): string | undefined => (bad.has(name) ? undefined : env[name]?.trim() || undefined);
  const number = (name: Name, fallback: number) => (get(name) === undefined ? fallback : Number(get(name)));

  const production = get('NODE_ENV') === 'production';
  const live = get('PIVOT_SEND_MODE') === 'instantly';
  const runsStages = role === 'worker' || role === 'serve';
  const servesApi = role === 'api' || role === 'serve';
  const servesPublic = role === 'public' || role === 'serve';
  const protectedDomains = parseDomainList(get('PIVOT_PROTECTED_DOMAINS') ?? '');
  const dailyCap = number('PIVOT_DAILY_SEND_CAP', 20);
  const need = (name: Name, why: string) => {
    if (!get(name) && !bad.has(name)) problems.push(`${name} is not set. ${why}`);
  };

  // What each role cannot work without.
  if (runsStages) {
    // The key a worker needs is the key of the provider its models route to (the same routing llm.ts uses),
    // so OpenAI, Gemini and a local server each start without an Anthropic key.
    const fallback = defaultModels(env);
    const keyOf: Record<Exclude<ModelVendor, 'openai_compatible'>, string[]> = { anthropic: ['ANTHROPIC_API_KEY'], openai: ['OPENAI_API_KEY'], gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] };
    const reported = new Set<string>();
    for (const [name, model] of [['PIVOT_MODEL_SMART', env.PIVOT_MODEL_SMART?.trim() || fallback.smart], ['PIVOT_MODEL_FAST', env.PIVOT_MODEL_FAST?.trim() || fallback.fast]] as const) {
      const vendor = detectVendor(model, undefined, undefined, env);
      if (vendor === 'openai_compatible') continue; // a local or self-hosted server: no key is required
      const keys = keyOf[vendor];
      if (keys.some((k) => env[k]?.trim()) || reported.has(keys[0])) continue;
      reported.add(keys[0]);
      problems.push(
        `${keys[0]} is not set. A worker calls the model at every stage, and ${name} is "${model.slice(0, 60)}". Set it, or set the key of another provider (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY), or point PIVOT_LLM_BASE_URL at a local server and name its model in PIVOT_MODEL_SMART and PIVOT_MODEL_FAST.`,
      );
    }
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
      // Each test sends from its own mailbox (src/sending/senders.ts). The shared one is needed only when it is allowed.
      if (get('PIVOT_SHARED_SENDER') === 'allow') {
        need('INSTANTLY_SENDING_ACCOUNT', `${why} With PIVOT_SHARED_SENDER=allow it is the shared mailbox a test without its own sends from.`);
      }
      need('OUTBOUND_POSTAL_ADDRESS', `${why} Commercial email must carry a postal address.`);
      need('SENDER_NAME', `${why} Email is signed by a real person.`);
    }
    const base = get('PUBLIC_BASE_URL');
    const linksTo = 'With PIVOT_SEND_MODE=instantly, email carries links to it, so it must be the public address of the public edge (https://...).';
    if (!bad.has('PUBLIC_BASE_URL')) {
      if (!base) problems.push(`PUBLIC_BASE_URL is not set. ${linksTo}`);
      else if (isLocalUrl(base)) problems.push(`PUBLIC_BASE_URL points at this machine. ${linksTo}`);
      else if (!base.startsWith('https://')) warnings.push('PUBLIC_BASE_URL is not https: links in email will be plain http and sign-up cookies will not be marked secure.');
    }
    if (dailyCap === 0) warnings.push('PIVOT_DAILY_SEND_CAP is 0: live sending is on but nothing can be sent.');
    if (!protectedDomains.length) {
      warnings.push(
        'PIVOT_PROTECTED_DOMAINS is not set: with live sending on, nothing stops a mailbox on your own company domain from being given to a test. Set it to your own domains (comma separated) so no cold email can ever go from them.',
      );
    }
  }
  // The shared mailbox on a protected domain is refused whatever the mode: it would be the owner's own email.
  const sharedDomain = get('INSTANTLY_SENDING_ACCOUNT')?.toLowerCase().split('@')[1] ?? '';
  const hit = protectedDomains.find((p) => sharedDomain === p || sharedDomain.endsWith(`.${p}`));
  if (hit && get('PIVOT_SHARED_SENDER') === 'allow') {
    problems.push(`INSTANTLY_SENDING_ACCOUNT is on ${hit}, which PIVOT_PROTECTED_DOMAINS protects, and PIVOT_SHARED_SENDER=allow would send cold email from it. Use a mailbox on another domain, or remove PIVOT_SHARED_SENDER.`);
  } else if (hit) {
    warnings.push(`INSTANTLY_SENDING_ACCOUNT is on ${hit}, a protected domain. It is never used to send.`);
  }
  if (number('PIVOT_BATCH_SIZE', 10) > dailyCap && dailyCap > 0) {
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
      'In production (NODE_ENV=production) Company in a Box needs a Postgres server: the embedded database can be opened by one process only, and the API, the public edge and the workers are separate processes.',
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
    if ((get('PIVOT_AUTO_APPROVE') === 'auto' || get('PIVOT_AUTO_APPROVE') === 'full') && live) warnings.push('PIVOT_AUTO_APPROVE=auto with live sending: every batch that passes the guards is sent to real people without a person approving it.');
    if (get('PIVOT_AUTO_APPROVE') === 'earned' && live) warnings.push('PIVOT_AUTO_APPROVE=earned with live sending: batches of a playbook version that has earned it are sent without a person approving each one.');
    if (servesPublic && get('PUBLIC_BASE_URL') && isLocalUrl(get('PUBLIC_BASE_URL')!)) {
      warnings.push('PUBLIC_BASE_URL points at this machine: landing page links will not work for anyone else.');
    }
  } else if (role !== 'serve' && role !== 'migrate' && !get('DATABASE_URL')) {
    warnings.push(`DATABASE_URL is not set: "pivot ${role}" will use the embedded database, which no other process can open at the same time. Use "pivot serve", or set DATABASE_URL.`);
  }

  const set = (name: Name) => (get(name) ? 'set' : 'unset');
  const summary = {
    role,
    production,
    database: get('DATABASE_URL') ? 'postgres' : 'embedded',
    sendMode: live ? 'instantly' : 'dry_run',
    limits: {
      dailySendCap: dailyCap,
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
    autoApprove: get('PIVOT_AUTO_APPROVE') === 'earned' ? 'earned' : get('PIVOT_AUTO_APPROVE') === 'auto' || get('PIVOT_AUTO_APPROVE') === 'full' ? 'auto' : 'off',
    publicBaseUrl: get('PUBLIC_BASE_URL') ?? '(default: localhost)',
    // Names only. "configured" and "missing" are lists of variable names, never values.
    configured: [...SECRETS, ...OTHER_MODEL_KEYS].filter((s) => !!env[s]?.trim()),
    missing: SECRETS.filter((s) => !env[s]?.trim()),
    sender: {
      account: set('INSTANTLY_SENDING_ACCOUNT'),
      sharedSender: get('PIVOT_SHARED_SENDER') === 'allow' ? 'allow' : 'refuse',
      protectedDomains: protectedDomains.length,
      postalAddress: set('OUTBOUND_POSTAL_ADDRESS'),
      name: set('SENDER_NAME'),
    },
    warnings: warnings.length,
  };

  return { problems, warnings, summary, needsApiTokenInDatabase };
}

/** Whether any live workspace token exists. Opens the database, so it runs only once the configuration is otherwise sound. */
async function hasWorkspaceToken(): Promise<boolean> {
  const { count } = await import('./db');
  return (await count('SELECT COUNT(*)::int AS n FROM api_tokens WHERE revoked_at IS NULL')) > 0;
}

/** Check the configuration for this role: throw PreflightError listing every problem, or log one summary line (secrets only as set or unset). */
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
