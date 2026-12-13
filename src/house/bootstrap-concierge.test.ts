import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { all, closeDb } from '../core/db';
import { createTest } from '../core/engine';
import { ensureMiniCompany } from '../company/catalog';
import {
  getBootstrapStatus,
  handleConciergeReply,
  inspectBootstrapStack,
  saveBootstrapEnvKey,
  sendConciergeUpdate,
  startSelfBootstrap,
} from './bootstrap-concierge';
import { renderBootstrapPageHtml } from './router';

after(closeDb);

test('1. Self-Bootstrap Concierge audits missing stack, dispatches Computer-Use, texts owner, saves allowlisted keys with redaction, and advances automatically', async () => {
  const t = await createTest('Self-bootstrapping commercial dispatch company', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'AutoBootCo' });

  const tmpDir = mkdtempSync(join(tmpdir(), 'companyos-bootstrap-'));
  const tmpEnv = join(tmpDir, '.env');
  const fakeEnv: NodeJS.ProcessEnv = {
    TWILIO_ACCOUNT_SID: 'AC_test_123',
    TWILIO_AUTH_TOKEN: 'tok_test_456',
    TWILIO_FROM_NUMBER: '+13125550100',
  };
  const twilioCalls: { url: string; body: string }[] = [];
  const fakeHttp = (async (_provider: string, url: string, init: any) => {
    twilioCalls.push({ url, body: String(init?.body || '') });
    return { sid: 'SM_fake_1' };
  }) as any;

  try {
    // 1. Audit shows missing integrations
    const stack = inspectBootstrapStack(fakeEnv);
    assert.ok(stack.some((s) => s.id === 'email_sending' && !s.ready));
    assert.ok(stack.some((s) => s.id === 'stripe_billing' && !s.ready));

    // 2. Non-allowlisted env key is strictly rejected
    assert.throws(() => saveBootstrapEnvKey('NODE_OPTIONS', '--evil', tmpEnv), /allowlist/i);

    // 3. Start self-bootstrap -> queues steps, runs first Computer-Use step, texts owner via Twilio SMS
    const started = await startSelfBootstrap(t.id, {
      ownerPhone: '+13125550199',
      envPath: tmpEnv,
      env: fakeEnv,
      httpRequest: fakeHttp,
      executor: async (task) => ({
        ok: false,
        status: 'needs_human',
        finalUrl: task.target_url,
        reason: 'Stopped at login screen — waiting for owner.',
      }),
    });

    assert.ok(started.queuedSteps >= 3);
    assert.equal(started.notification.channel, 'twilio_sms');
    assert.equal(started.notification.delivered, true);
    assert.ok(twilioCalls.some((c) => c.url.includes('/Messages.json')));

    // 4. Owner texts back KEY INSTANTLY_API_KEY=... -> saved to .env, redacted in house_events, advances to next step!
    const replied = await handleConciergeReply(t.id, 'KEY INSTANTLY_API_KEY=inst_secret_abc123', {
      ownerPhone: '+13125550199',
      envPath: tmpEnv,
      env: fakeEnv,
      httpRequest: fakeHttp,
      executor: async (task) => ({
        ok: false,
        status: 'needs_human',
        finalUrl: task.target_url,
        reason: 'Waiting for Apollo login.',
      }),
    });
    assert.match(replied.replyText, /Saved INSTANTLY_API_KEY/);
    const envDisk = readFileSync(tmpEnv, 'utf8');
    assert.match(envDisk, /INSTANTLY_API_KEY=inst_secret_abc123/);

    // Verify secret value was REDACTED in house_events audit log
    const conciergeEvents = await all<{ body: string }>(
      "SELECT body FROM house_events WHERE test_id = ? AND source = 'concierge'",
      t.id,
    );
    assert.ok(conciergeEvents.every((e) => !e.body.includes('inst_secret_abc123')), 'Secret value must never leak into house_events');

    // 5. Voice call update works via Twilio Calls API
    const callRes = await sendConciergeUpdate(t.id, t.workspace_id, '+13125550199', 'AutoBootCo needs your Stripe login.', {
      call: true,
      httpRequest: fakeHttp,
      env: fakeEnv,
    });
    assert.equal(callRes.channel, 'twilio_voice');
    assert.equal(callRes.delivered, true);
    assert.ok(twilioCalls.some((c) => c.url.includes('/Calls.json')));

    // 6. Status and /bootstrap HTML render cleanly
    const st = await getBootstrapStatus(t.id, fakeEnv);
    assert.ok(st.messages.length >= 3);
    const html = await renderBootstrapPageHtml(t.id);
    assert.match(html, /Auto-Setup Concierge/);
    assert.match(html, /AutoBootCo/);
  } finally {
    delete process.env.INSTANTLY_API_KEY;
    delete process.env.PHONE_OWNER_NUMBERS;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
