#!/usr/bin/env node
// Fill .env with API keys discovered from shell environment variables, ~/.companyos/.env,
// PIVOT_KEY_FILES (comma-separated paths), or sibling local repository .env files.
// Prints key names only, never secret values. Existing non-empty values in .env are kept.
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const KEYS = [
  'ANTHROPIC_API_KEY',
  'EXA_API_KEY',
  'APOLLO_API_KEY',
  'INSTANTLY_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'APIFY_TOKEN',
  'JEAN_API_KEY',
  'STRIPE_SECRET_KEY',
];

function candidateFiles() {
  const explicit = (process.env.PIVOT_KEY_FILES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const list = [...explicit, '~/.companyos/.env'];
  const parent = dirname(root);
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === basename(root)) continue;
      for (const name of ['.env', '.env.local']) {
        const p = join(parent, entry.name, name);
        if (existsSync(p)) list.push(p);
      }
    }
  } catch {
    /* parent directory not readable */
  }
  return list;
}

const parse = (text) => {
  const out = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return out;
};

const read = (p) => {
  const full = p.replace(/^~/, home);
  return existsSync(full) ? parse(readFileSync(full, 'utf8')) : {};
};

const envPath = join(root, '.env');
if (!existsSync(envPath)) writeFileSync(envPath, readFileSync(join(root, '.env.example'), 'utf8'));
let text = readFileSync(envPath, 'utf8');
const current = parse(text);
const files = candidateFiles();

for (const name of KEYS) {
  if (current[name]) {
    console.log(`${name}: already set, kept`);
    continue;
  }
  let value = process.env[name]?.trim() || '';
  let from = value ? 'shell environment' : '';
  for (const f of files) {
    if (value) break;
    value = read(f)[name] || '';
    if (value) from = 'local .env';
  }
  if (!value) {
    console.log(`${name}: not found`);
    continue;
  }
  const line = `${name}=${value}`;
  text = new RegExp(`^${name}=.*$`, 'm').test(text)
    ? text.replace(new RegExp(`^${name}=.*$`, 'm'), () => line)
    : `${text.trimEnd()}\n${line}\n`;
  console.log(`${name}: configured from ${from}`);
}
writeFileSync(envPath, text);
chmodSync(envPath, 0o600);
