import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkConfig, preflight, PreflightError, DAILY_SEND_CAP_CEILING, type Role } from './preflight';

type Env = Record<string, string>;
const worker = { ANTHROPIC_API_KEY: 'sk-test', EXA_API_KEY: 'x', APOLLO_API_KEY: 'x' };
const base = { ANTHROPIC_API_KEY: 'k', EXA_API_KEY: 'x' };
const live = {
  ...worker,
  PIVOT_SEND_MODE: 'instantly',
  INSTANTLY_API_KEY: 'k',
  INSTANTLY_SENDING_ACCOUNT: 'me@sender.example',
  PIVOT_SHARED_SENDER: 'allow',
  PIVOT_PROTECTED_DOMAINS: 'owner-company.example',
  OUTBOUND_POSTAL_ADDRESS: '1 Main St, Springfield',
  SENDER_NAME: 'Sam Sender',
  PUBLIC_BASE_URL: 'https://try.example.com',
};
const prod = { NODE_ENV: 'production', DATABASE_URL: 'postgres://u:hunter2secret@db:5432/pivot' };
const problems = (role: Role, env: Env) => checkConfig(role, env).problems;
const warnings = (role: Role, env: Env) => checkConfig(role, env).warnings;
const names = (list: string[], name: string) => list.filter((p) => p.includes(name)).length;
const without = (env: Env, ...drop: string[]): Env => Object.fromEntries(Object.entries(env).filter(([k]) => !drop.includes(k)));
/** The warnings about where prospects come from. */
const peopleWarnings = (role: Role, env: Env) => warnings(role, env).filter((w) => /people provider|PIVOT_PEOPLE_PROVIDER/.test(w));

test('a local dry run needs nothing but the model key, and only where stages run', () => {
  for (const role of ['api', 'public', 'migrate'] as const) assert.deepEqual(problems(role, {}), []);
  assert.deepEqual(problems('serve', worker), []);
  const p = problems('worker', {});
  assert.equal(p.length, 1);
  assert.match(p[0], /^ANTHROPIC_API_KEY is not set/);
});

test('the model key a worker needs is the key of the provider its models route to', () => {
  // Any one cloud key is enough: the default models follow the key.
  assert.deepEqual(problems('serve', { OPENAI_API_KEY: 'k' }), []);
  assert.deepEqual(problems('serve', { GEMINI_API_KEY: 'k' }), []);
  assert.deepEqual(problems('serve', { GOOGLE_API_KEY: 'k' }), []);
  // A local server needs no key at all.
  assert.deepEqual(problems('serve', { OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1', PIVOT_MODEL_SMART: 'ollama:llama3.3', PIVOT_MODEL_FAST: 'ollama:llama3.3' }), []);
  assert.deepEqual(problems('serve', { PIVOT_MODEL_SMART: 'ollama:llama3.3', PIVOT_MODEL_FAST: 'ollama:llama3.3' }), []);
  // A model named for a provider with no key is refused, naming that provider's key, once.
  const p = problems('worker', { ANTHROPIC_API_KEY: 'k', PIVOT_MODEL_SMART: 'gpt-4.1', PIVOT_MODEL_FAST: 'gpt-4.1-mini' });
  assert.equal(p.length, 1);
  assert.match(p[0], /^OPENAI_API_KEY is not set\..*PIVOT_MODEL_SMART is "gpt-4\.1"/);
  assert.match(problems('worker', { OPENAI_API_KEY: 'k', PIVOT_MODEL_FAST: 'claude-haiku-5-5' })[0], /^ANTHROPIC_API_KEY is not set\..*PIVOT_MODEL_FAST/);
});

test('missing search and prospect keys are warnings, not refusals', () => {
  const r = checkConfig('worker', { ANTHROPIC_API_KEY: 'k' });
  assert.deepEqual(r.problems, []);
  assert.equal(names(r.warnings, 'EXA_API_KEY'), 1);
  assert.equal(names(r.warnings, 'APOLLO_API_KEY'), 1);
});

test('a worker needs one people provider, any one, and is warned, not refused, when it has none', () => {
  assert.deepEqual(problems('worker', base), []);
  for (const role of ['worker', 'serve'] as const) {
    const none = peopleWarnings(role, base);
    assert.equal(none.length, 1);
    assert.match(none[0], /None of APOLLO_API_KEY, APIFY_TOKEN and CRUSTDATA_API_KEY is set/);
    assert.match(none[0], /pause at the prospects stage/);
  }
  // Any one key is enough.
  const keys: Env[] = [{ APIFY_TOKEN: 't' }, { CRUSTDATA_API_KEY: 'c' }, { APOLLO_API_KEY: 'a' }];
  for (const key of keys) assert.deepEqual(peopleWarnings('worker', { ...base, ...key }), []);
  for (const key of keys.slice(0, 2)) assert.deepEqual(warnings('serve', { ...base, ...key }), []);
  // Processes that run no stages are not warned.
  assert.deepEqual(peopleWarnings('api', {}), []);
  assert.deepEqual(peopleWarnings('public', {}), []);
});

test('a chosen people provider without its key is a warning; a misspelt one is refused', () => {
  assert.deepEqual(problems('worker', { ...base, PIVOT_PEOPLE_PROVIDER: 'apollo', CRUSTDATA_API_KEY: 'c' }), []);
  const w = peopleWarnings('worker', { ...base, PIVOT_PEOPLE_PROVIDER: 'apollo', CRUSTDATA_API_KEY: 'c' });
  assert.equal(w.length, 1);
  assert.match(w[0], /PIVOT_PEOPLE_PROVIDER is "apollo" but APOLLO_API_KEY is not set/);
  assert.deepEqual(peopleWarnings('worker', { ...base, PIVOT_PEOPLE_PROVIDER: 'crustdata', CRUSTDATA_API_KEY: 'c' }), []);
  const typo = checkConfig('worker', { ...base, PIVOT_PEOPLE_PROVIDER: 'crustdta', CRUSTDATA_API_KEY: 'c' });
  assert.equal(typo.problems.length, 1);
  assert.match(typo.problems[0], /PIVOT_PEOPLE_PROVIDER must be "apollo" or "apify" or "crustdata"/);
  assert.deepEqual(typo.warnings.filter((x) => /people provider/.test(x)), []);
  assert.equal(problems('api', { PIVOT_CRUSTDATA_CREDIT_USD: 'cheap' }).length, 1);
});

test('Apify as the people provider: its token is the key, its day ceiling is a number, and a ceiling of 0 is said', () => {
  const apify = { ...base, APIFY_TOKEN: 't' };
  assert.deepEqual(peopleWarnings('worker', { ...apify, PIVOT_PEOPLE_PROVIDER: 'apify' }), []);
  const noToken = peopleWarnings('worker', { ...base, PIVOT_PEOPLE_PROVIDER: 'apify', CRUSTDATA_API_KEY: 'c' });
  assert.equal(noToken.length, 1);
  assert.match(noToken[0], /PIVOT_PEOPLE_PROVIDER is "apify" but APIFY_TOKEN is not set/);

  // The ceiling: a number from 0 to 100; anything else stops the process rather than quietly meaning the default.
  assert.deepEqual(problems('worker', { ...apify, PIVOT_APIFY_MAX_USD_PER_DAY: '0.5' }), []);
  const bad = problems('worker', { ...apify, PIVOT_APIFY_MAX_USD_PER_DAY: 'two' });
  assert.equal(bad.length, 1);
  assert.match(bad[0], /PIVOT_APIFY_MAX_USD_PER_DAY must be a number from 0 to 100/);
  assert.equal(problems('worker', { ...apify, PIVOT_APIFY_MAX_USD_PER_DAY: '500' }).length, 1);

  // 0 with Apify in use: every search costs money there, so nothing can be found.
  const zero = peopleWarnings('worker', { ...apify, PIVOT_APIFY_MAX_USD_PER_DAY: '0' });
  assert.equal(zero.length, 1);
  assert.match(zero[0], /PIVOT_APIFY_MAX_USD_PER_DAY is 0 and Apify is the people provider/);
  // Not when another provider is the one in use (Apollo comes first when its key is set).
  assert.deepEqual(peopleWarnings('worker', { ...apify, APOLLO_API_KEY: 'a', PIVOT_APIFY_MAX_USD_PER_DAY: '0' }), []);
  assert.deepEqual(peopleWarnings('worker', { ...apify, CRUSTDATA_API_KEY: 'c', PIVOT_PEOPLE_PROVIDER: 'crustdata', PIVOT_APIFY_MAX_USD_PER_DAY: '0' }), []);

  // The token is a secret: the summary names it, never shows it.
  const summary = JSON.stringify(checkConfig('worker', { ...base, APIFY_TOKEN: 'apify_api_SECRETVALUE77' }).summary);
  assert.ok(summary.includes('APIFY_TOKEN') && !summary.includes('SECRETVALUE77'));
});

test('numbers must be numbers, in range; the message names the variable', () => {
  const wrong = { PIVOT_DAILY_SEND_CAP: 'twenty', PIVOT_BATCH_SIZE: '0', PIVOT_TAKEOFF_BAR: '5', PIVOT_MAX_CYCLES: '2.5', PORT: '70000', PIVOT_JOB_LEASE_MS: '50', PIVOT_TEST_BUDGET_USD: '-1' };
  const p = problems('api', wrong);
  for (const name of Object.keys(wrong)) assert.equal(names(p, name), 1, `${name} is reported once`);
  assert.equal(p.length, 7);
  assert.deepEqual(problems('api', { PIVOT_DAILY_SEND_CAP: '40', PIVOT_TAKEOFF_BAR: '0.05', PORT: '8080', PIVOT_BATCH_SIZE: ' 10 ' }), []);
});

test('the daily cap cannot be set above the hard ceiling', () => {
  assert.deepEqual(problems('api', { PIVOT_DAILY_SEND_CAP: String(DAILY_SEND_CAP_CEILING) }), []);
  const p = problems('api', { PIVOT_DAILY_SEND_CAP: String(DAILY_SEND_CAP_CEILING + 1) });
  assert.equal(p.length, 1);
  assert.match(p[0], new RegExp(`PIVOT_DAILY_SEND_CAP must be a whole number from 0 to ${DAILY_SEND_CAP_CEILING}`));
});

test('each test sends from its own mailbox: the shared one is needed only when PIVOT_SHARED_SENDER=allow', () => {
  const own = without(live, 'PIVOT_SHARED_SENDER', 'INSTANTLY_SENDING_ACCOUNT');
  assert.deepEqual(problems('worker', own), []);
  assert.match(problems('worker', { ...own, PIVOT_SHARED_SENDER: 'allow' })[0], /^INSTANTLY_SENDING_ACCOUNT is not set/);
  assert.match(problems('api', { PIVOT_SHARED_SENDER: 'yes' })[0], /PIVOT_SHARED_SENDER must be "allow" or "refuse"/);
});

test('live sending without protected domains is warned; a shared mailbox on one is refused', () => {
  assert.equal(names(warnings('worker', without(live, 'PIVOT_PROTECTED_DOMAINS')), 'PIVOT_PROTECTED_DOMAINS is not set'), 1);
  assert.equal(names(warnings('worker', live), 'PIVOT_PROTECTED_DOMAINS'), 0);
  assert.equal(names(warnings('worker', { ANTHROPIC_API_KEY: 'k' }), 'PIVOT_PROTECTED_DOMAINS'), 0, 'a dry run is not warned');
  const onOwn = { ...live, INSTANTLY_SENDING_ACCOUNT: 'me@mail.owner-company.example' };
  assert.match(problems('worker', onOwn).join('\n'), /INSTANTLY_SENDING_ACCOUNT is on owner-company\.example/);
  const refused = without(onOwn, 'PIVOT_SHARED_SENDER');
  assert.deepEqual(problems('worker', refused), []);
  assert.equal(names(warnings('worker', refused), 'never used to send'), 1);
});

test('a misspelt send mode is refused instead of quietly becoming a dry run', () => {
  assert.match(problems('api', { PIVOT_SEND_MODE: 'live' })[0], /PIVOT_SEND_MODE must be "dry_run" or "instantly"/);
});

test('live sending needs the sending account, postal address, sender name and a public address', () => {
  assert.deepEqual(problems('worker', live), []);
  for (const name of ['INSTANTLY_API_KEY', 'INSTANTLY_SENDING_ACCOUNT', 'OUTBOUND_POSTAL_ADDRESS', 'SENDER_NAME', 'PUBLIC_BASE_URL']) {
    const p = problems('worker', without(live, name));
    assert.equal(p.length, 1, name);
    assert.ok(p[0].startsWith(`${name} `), p[0]);
  }
  for (const local of ['http://localhost:4747', 'http://127.0.0.1:4747', 'https://0.0.0.0', 'http://[::1]:4747']) {
    assert.match(problems('worker', { ...live, PUBLIC_BASE_URL: local })[0], /PUBLIC_BASE_URL points at this machine/);
    assert.match(problems('public', { PIVOT_SEND_MODE: 'instantly', PUBLIC_BASE_URL: local })[0], /PUBLIC_BASE_URL points at this machine/);
  }
  // The API does not send: it does not need the sending keys.
  assert.deepEqual(problems('api', { PIVOT_SEND_MODE: 'instantly', PUBLIC_BASE_URL: 'https://try.example.com' }), []);
});

test('production refuses the embedded database for every role', () => {
  for (const role of ['api', 'public', 'worker', 'serve', 'migrate'] as const) {
    assert.equal(names(problems(role, { ...worker, NODE_ENV: 'production', PIVOT_DASHBOARD_TOKEN: 'x'.repeat(32) }), 'DATABASE_URL is not set'), 1, role);
  }
  assert.match(problems('migrate', { ...prod, DATABASE_URL: 'mysql://nope' })[0], /DATABASE_URL must be a Postgres connection string/);
});

test('production API needs the owner token or a workspace token', async () => {
  const none = async () => false;
  const some = async () => true;
  await assert.rejects(preflight('api', { env: prod, hasWorkspaceToken: none }), (e: PreflightError) => e instanceof PreflightError && /PIVOT_DASHBOARD_TOKEN is not set and no workspace API token exists/.test(e.message));
  await preflight('api', { env: prod, hasWorkspaceToken: some });
  await preflight('api', { env: { ...prod, PIVOT_DASHBOARD_TOKEN: 'a'.repeat(32) }, hasWorkspaceToken: none });
  await assert.rejects(preflight('api', { env: { ...prod, PIVOT_DASHBOARD_TOKEN: 'short' }, hasWorkspaceToken: some }), /PIVOT_DASHBOARD_TOKEN is too short/);
  // Other roles do not serve the API.
  await preflight('public', { env: prod, hasWorkspaceToken: none });
  await preflight('worker', { env: { ...prod, ...worker }, hasWorkspaceToken: none });
  // Outside production the API may run on this machine without a token.
  await preflight('api', { env: {}, hasWorkspaceToken: none });
});

test('production live sending needs a webhook secret or an explicit acknowledgement', () => {
  const env = { ...prod, ...live };
  const p = problems('worker', env);
  assert.equal(p.length, 1);
  assert.match(p[0], /^PIVOT_WEBHOOK_SECRET is not set/);
  assert.match(p[0], /PIVOT_ACK_NO_WEBHOOK_SECRET=1/);
  assert.deepEqual(problems('worker', { ...env, PIVOT_WEBHOOK_SECRET: 's'.repeat(32) }), []);
  assert.deepEqual(problems('worker', { ...env, PIVOT_ACK_NO_WEBHOOK_SECRET: '1' }), []);
  assert.equal(problems('worker', { ...env, PIVOT_ACK_NO_WEBHOOK_SECRET: 'no' }).length, 1);
  // Not production, or not live: no such requirement.
  assert.deepEqual(problems('worker', live), []);
  assert.deepEqual(problems('worker', { ...prod, ...worker }), []);
});

test('switches that take one exact word refuse anything else', () => {
  assert.match(problems('public', { PIVOT_TRUST_PROXY: 'true' })[0], /^PIVOT_TRUST_PROXY must be "1" or "0"/);
  assert.match(problems('worker', { ...worker, PIVOT_AUTO_APPROVE: 'yes' })[0], /^PIVOT_AUTO_APPROVE must be "off" or "earned"/);
  assert.match(problems('public', { PUBLIC_PORT: 'eighty' })[0], /^PUBLIC_PORT must be a whole number/);
  assert.deepEqual(problems('public', { PIVOT_TRUST_PROXY: '1', PUBLIC_PORT: '8080', PIVOT_AUTO_APPROVE: 'earned' }), []);
  // `companyos up --auto` sets "auto"; policy.ts reads "auto" and "full" as the same mode, so the startup check accepts both.
  for (const mode of ['auto', 'full']) {
    const r = checkConfig('serve', { ...worker, PIVOT_AUTO_APPROVE: mode });
    assert.deepEqual(r.problems, [], mode);
    assert.equal(r.summary.autoApprove, 'auto');
  }
  assert.equal(names(warnings('public', { NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@h/db' }), 'PIVOT_TRUST_PROXY is not 1'), 1);
});

test('every problem is listed at once, each naming its variable', async () => {
  const env = { NODE_ENV: 'production', PIVOT_SEND_MODE: 'instantly', PIVOT_SHARED_SENDER: 'allow', PIVOT_DAILY_SEND_CAP: '9999' };
  await assert.rejects(preflight('worker', { env }), (e: PreflightError) => {
    for (const name of ['PIVOT_DAILY_SEND_CAP', 'ANTHROPIC_API_KEY', 'INSTANTLY_API_KEY', 'INSTANTLY_SENDING_ACCOUNT', 'OUTBOUND_POSTAL_ADDRESS', 'SENDER_NAME', 'PUBLIC_BASE_URL', 'DATABASE_URL', 'PIVOT_WEBHOOK_SECRET']) {
      assert.ok(names(e.problems, name) >= 1, name);
    }
    assert.match(e.message, /^Company in a Box \(worker\) cannot start\. Fix these 9:/);
    return true;
  });
});

test('the summary and the messages never contain a secret value', () => {
  const secrets = {
    DATABASE_URL: 'postgres://u:hunter2secret@db:5432/pivot',
    ANTHROPIC_API_KEY: 'sk-ant-SECRETVALUE1',
    EXA_API_KEY: 'exa-SECRETVALUE2',
    APOLLO_API_KEY: 'apollo-SECRETVALUE3',
    CRUSTDATA_API_KEY: 'crust-SECRETVALUE10',
    APIFY_TOKEN: 'apify_api_SECRETVALUE11',
    INSTANTLY_API_KEY: 'inst-SECRETVALUE4',
    PIVOT_WEBHOOK_SECRET: 'whsec-SECRETVALUE5',
    PIVOT_DASHBOARD_TOKEN: 'dash-SECRETVALUE6-padpadpadpad',
    PIVOT_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T0/B0/SECRETVALUE7',
  };
  const r = checkConfig('serve', { ...live, ...secrets, NODE_ENV: 'production' });
  assert.deepEqual(r.problems, []);
  const text = JSON.stringify(r);
  for (const v of Object.values(secrets)) assert.ok(!text.includes(v), 'a secret value leaked into the report');
  for (const v of ['hunter2secret', 'SECRETVALUE', 'me@sender.example', '1 Main St']) assert.ok(!text.includes(v), v);
  const s = r.summary as { configured: string[]; missing: string[]; database: string; sendMode: string };
  assert.deepEqual([...s.configured].sort(), Object.keys(secrets).sort());
  assert.deepEqual([s.missing, s.database, s.sendMode], [[], 'postgres', 'instantly']);
  // A malformed secret is reported by name, without its value.
  const bad = checkConfig('api', { PIVOT_SLACK_WEBHOOK_URL: 'hooks.slack.com/SECRETVALUE8', DATABASE_URL: 'SECRETVALUE9' });
  assert.equal(bad.problems.length, 2);
  assert.ok(!JSON.stringify(bad).includes('SECRETVALUE'));
});
