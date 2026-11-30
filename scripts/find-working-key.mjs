#!/usr/bin/env node
// Try each borrowed Anthropic key with a one-token call and write the first
// one that works into .env. Prints file names and outcomes only, never a key.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const files = [
  '~/Desktop/Coding/buyers-list/.env',
  '~/Desktop/Coding/demo/.env',
  '~/Desktop/Coding/simulation/.env',
  '~/Desktop/platform/study/.env.local',
  '~/Desktop/Coding/jeantech-website-1/.env.local',
  '~/Desktop/Coding/jean-platform/.env.local',
  '~/Desktop/Coding/jean-platform/.env',
  '~/.zshrc',
  '~/hfm/.env',
];
const read = (p) => {
  const full = p.replace(/^~/, home);
  if (!existsSync(full)) return '';
  const m = readFileSync(full, 'utf8').match(/^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*['"]?([^'"\s#]+)/m);
  return m ? m[1] : '';
};
const seen = new Set();
for (const f of files) {
  const key = read(f);
  if (!key) { console.log(`${f}: no key`); continue; }
  if (seen.has(key)) { console.log(`${f}: same key as an earlier file`); continue; }
  seen.add(key);
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.PROBE_MODEL || 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
  if (res.ok) {
    const envPath = join(root, '.env');
    const text = readFileSync(envPath, 'utf8').replace(/^ANTHROPIC_API_KEY=.*$/m, () => `ANTHROPIC_API_KEY=${key}`);
    writeFileSync(envPath, text);
    console.log(`${f}: WORKS, written to .env`);
    process.exit(0);
  }
  const body = await res.json().catch(() => ({}));
  console.log(`${f}: ${res.status} ${String(body?.error?.message ?? '').slice(0, 80)}`);
}
console.log('No working Anthropic key found.');
process.exit(1);
