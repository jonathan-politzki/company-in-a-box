#!/usr/bin/env node
// Fill .env with API keys borrowed from the owner's other repos.
// Prints names only, never values. Existing non-empty values in .env are kept.
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const SOURCES = {
  ANTHROPIC_API_KEY: ['~/Desktop/Coding/buyers-list/.env', '~/Desktop/Coding/demo/.env', '~/hfm/.env'],
  EXA_API_KEY: ['~/Desktop/Coding/buyers-list/.env', '~/Desktop/Coding/opencorporate/lab/exa/.env'],
  APOLLO_API_KEY: ['~/Desktop/Coding/buyers-list/.env'],
  INSTANTLY_API_KEY: ['~/.jean-engine.env', '~/hfm/.env'],
  OPENAI_API_KEY: ['~/hfm/.env', '~/Desktop/Coding/demo/.env'],
  APIFY_TOKEN: ['~/.jean-engine.env'],
};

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

for (const [name, files] of Object.entries(SOURCES)) {
  if (current[name]) {
    console.log(`${name}: already set, kept`);
    continue;
  }
  let value = process.env[name] && name === 'ANTHROPIC_API_KEY' ? process.env[name] : '';
  let from = value ? 'the shell environment' : '';
  for (const f of files) {
    if (value) break;
    value = read(f)[name] || '';
    if (value) from = f;
  }
  if (!value) {
    console.log(`${name}: NOT FOUND`);
    continue;
  }
  const line = `${name}=${value}`;
  text = new RegExp(`^${name}=.*$`, 'm').test(text) ? text.replace(new RegExp(`^${name}=.*$`, 'm'), () => line) : `${text.trimEnd()}\n${line}\n`;
  console.log(`${name}: set from ${from}`);
}
writeFileSync(envPath, text);
chmodSync(envPath, 0o600);
