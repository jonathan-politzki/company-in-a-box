import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const isTest = process.env.PIVOT_ENV === 'test';

// Tests never read .env, so they can never reach a real service.
if (!isTest) {
  const envPath = join(ROOT, '.env');
  if (existsSync(envPath)) process.loadEnvFile(envPath);
}

const str = (name: string, fallback = ''): string => process.env[name]?.trim() || fallback;
const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  return raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
};
const localhost = `http://localhost:${num('PORT', 4747)}`;

export type SendMode = 'dry_run' | 'instantly';
export type SharedSender = 'allow' | 'refuse';

/** "a.com, B.com.,@c.com" -> ["a.com", "b.com", "c.com"]. Lower case, no leading @ or trailing dot, no blanks. */
export const parseDomainList = (raw: string): string[] => [
  ...new Set(
    String(raw ?? '')
      .split(/[,\s]+/)
      .map((d) => d.trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, ''))
      .filter(Boolean),
  ),
];

type EnvLike = Record<string, string | undefined>;

/** The models each cloud provider runs by default. One list, so setup, startup checks and the dashboard agree. */
export const PROVIDER_MODELS = {
  anthropic: { smart: 'claude-opus-5-5', fast: 'claude-haiku-5-5' },
  openai: { smart: 'gpt-4.1', fast: 'gpt-4.1-mini' },
  gemini: { smart: 'gemini-2.5-pro', fast: 'gemini-2.5-flash' },
} as const;

/**
 * The models used when PIVOT_MODEL_SMART and PIVOT_MODEL_FAST are not set: those of the first provider
 * with a key, Anthropic first. With only OPENAI_API_KEY set the default is an OpenAI model, not a Claude
 * model that no key could ever call.
 */
export function defaultModels(env: EnvLike): { smart: string; fast: string } {
  const has = (name: string) => !!env[name]?.trim();
  if (has('ANTHROPIC_API_KEY')) return PROVIDER_MODELS.anthropic;
  if (has('OPENAI_API_KEY')) return PROVIDER_MODELS.openai;
  if (has('GEMINI_API_KEY') || has('GOOGLE_API_KEY')) return PROVIDER_MODELS.gemini;
  return PROVIDER_MODELS.anthropic;
}
// Tests always get the Claude names, whatever keys the machine running them happens to have.
const models = defaultModels(isTest ? {} : process.env);

export const config = {
  isTest,
  root: ROOT,
  dataDir: str('PIVOT_DATA_DIR', join(ROOT, 'data')),
  playbooksDir: join(ROOT, 'playbooks'),
  /** Postgres connection string; unset, an embedded Postgres under dataDir (one process only). Tests use only PIVOT_TEST_DATABASE_URL (scripts/pg-test.sh). */
  databaseUrl: isTest ? str('PIVOT_TEST_DATABASE_URL') : str('DATABASE_URL'),

  anthropicApiKey: str('ANTHROPIC_API_KEY'),
  modelSmart: str('PIVOT_MODEL_SMART', models.smart),
  modelFast: str('PIVOT_MODEL_FAST', models.fast),

  exaApiKey: str('EXA_API_KEY'),
  apolloApiKey: str('APOLLO_API_KEY'),
  instantlyApiKey: str('INSTANTLY_API_KEY'),

  /** dry_run drafts everything and sends nothing. Anything else than "instantly" is dry_run. */
  sendMode: (str('PIVOT_SEND_MODE', 'dry_run') === 'instantly' ? 'instantly' : 'dry_run') as SendMode,
  /** The one shared mailbox. Used only by a test without its own identity, and only when sharedSender is 'allow'. */
  instantlySendingAccount: str('INSTANTLY_SENDING_ACCOUNT'),
  /** PIVOT_SHARED_SENDER=allow lets a test with no mailbox of its own fall back to INSTANTLY_SENDING_ACCOUNT. Anything else refuses. */
  sharedSender: (str('PIVOT_SHARED_SENDER').toLowerCase() === 'allow' ? 'allow' : 'refuse') as SharedSender,
  /** Domains that must never send cold email (the owner's own company), with their subdomains. PIVOT_PROTECTED_DOMAINS, comma separated. */
  protectedDomains: parseDomainList(str('PIVOT_PROTECTED_DOMAINS')),
  postalAddress: str('OUTBOUND_POSTAL_ADDRESS'),
  senderName: str('SENDER_NAME'),
  senderCompany: str('SENDER_COMPANY'),

  /** Hard limits. */
  dailySendCap: num('PIVOT_DAILY_SEND_CAP', 20),
  batchSize: num('PIVOT_BATCH_SIZE', 10),
  testBudgetUsd: num('PIVOT_TEST_BUDGET_USD', 5),
  maxCycles: num('PIVOT_MAX_CYCLES', 3),
  signalWindowHours: num('PIVOT_SIGNAL_WINDOW_HOURS', 72),
  /** Portfolio: how many tests may be in the market (page through learn) at once. */
  maxInMarket: num('PIVOT_MAX_IN_MARKET', 25),
  /** A test "takes off" when, with at least this many emails sent, ... */
  takeoffMinSent: num('PIVOT_TAKEOFF_MIN_SENT', 20),
  /** ... the 95% lower bound on its rate of positive responses reaches this. */
  takeoffBar: num('PIVOT_TAKEOFF_BAR', 0.05),

  /** Workers. */
  workerConcurrency: num('PIVOT_WORKER_CONCURRENCY', 4),
  jobLeaseMs: num('PIVOT_JOB_LEASE_MS', 5 * 60_000),
  jobMaxAttempts: num('PIVOT_JOB_MAX_ATTEMPTS', 3),

  port: num('PORT', 4747),
  publicBaseUrl: str('PUBLIC_BASE_URL', localhost).replace(/\/$/, ''),

  /** Operations (read by src/core/preflight.ts and src/core/notify.ts). */
  isProduction: process.env.NODE_ENV === 'production',
  /** Slack incoming webhook for takeoffs, pauses and waiting approvals. A secret: never log it. */
  slackWebhookUrl: str('PIVOT_SLACK_WEBHOOK_URL'),
  /** Where a person opens the dashboard; used for links in notifications. Never the public edge. */
  dashboardUrl: str('PIVOT_DASHBOARD_URL', localhost).replace(/\/$/, ''),
};
