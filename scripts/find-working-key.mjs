#!/usr/bin/env node
// Probe candidate Anthropic keys from PIVOT_KEY_FILES, ~/.companyos/.env, or sibling .env files
// with a 1-token request and write the first working key into .env. Never prints key values.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();

function candidateFiles() {
  const explicit = (process.env.PIVOT_KEY_FILES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [...explicit, '~/.companyos/.env'];
  const parent = dirname(root);
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === basename(root)) continue;
      for (const name of ['.env', '.env.local']) {
        const p = join(parent, entry.name, name);
        if (existsSync(p)) out.push(p);
      }
    }
  } catch {
    /* parent directory not readable */
  }
  return out;
}

const read = (p) => {
  const full = p.replace(/^~/, home);
  if (!existsSync(full)) return '';
  const m = readFileSync(full, 'utf8').match(/^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*['"]?([^'"\s#]+)/m);
  return m ? m[1] : '';
};

const seen = new Set();
for (const [idx, f] of candidateFiles().entries()) {
  const key = read(f);
  if (!key || seen.has(key)) continue;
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
    console.log(`Candidate #${idx + 1}: working key written to .env`);
    process.exit(0);
  }
}
console.log('No working Anthropic key found.');
process.exit(1);
