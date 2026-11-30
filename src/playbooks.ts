// Playbooks: the prompt for each stage.
//
// The files in playbooks/ are the starting text. An approved change is stored
// as a new version in the database and takes over from the file, so every
// worker sees it at once and every earlier version stays available.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config';
import { all, insert, newId, now, one } from './db';

export interface PlaybookVersion {
  id: string;
  name: string;
  content: string;
  hash: string;
  approval_id: string | null;
  note: string | null;
  created_at: string;
}

const checkName = (name: string) => {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`Bad playbook name: ${name}`);
};
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** The text shipped in playbooks/<name>.md. */
export function shippedPlaybook(name: string): string {
  checkName(name);
  const path = join(config.playbooksDir, `${name}.md`);
  if (!existsSync(path)) throw new Error(`No playbook ${name} (expected ${path})`);
  return readFileSync(path, 'utf8').trimEnd();
}

export const listPlaybooks = (): string[] =>
  readdirSync(config.playbooksDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -3))
    .sort();

/** The text in force: the newest approved version, or the shipped file. */
export async function currentPlaybook(name: string): Promise<string> {
  checkName(name);
  const v = await one<PlaybookVersion>('SELECT * FROM playbook_versions WHERE name = ? ORDER BY created_at DESC, id DESC LIMIT 1', name);
  return v ? v.content.trimEnd() : shippedPlaybook(name);
}

/** Put a new version in force. Called when a person approves a change, or rolls one back. */
export async function savePlaybookVersion(name: string, content: string, opts: { approvalId?: string | null; note?: string } = {}): Promise<PlaybookVersion> {
  checkName(name);
  if (!content.trim()) throw new Error('A playbook cannot be empty');
  shippedPlaybook(name); // only playbooks that exist can be changed
  // Versions are ordered by time, so each must be strictly later than the last,
  // even when two are saved within the same millisecond.
  const last = await one<{ created_at: string }>('SELECT created_at FROM playbook_versions WHERE name = ? ORDER BY created_at DESC LIMIT 1', name);
  let createdAt = now();
  if (last && createdAt <= last.created_at) createdAt = new Date(Date.parse(last.created_at) + 1).toISOString();
  return insert<PlaybookVersion>('playbook_versions', {
    id: newId('pb'),
    name,
    content,
    hash: hashOf(content.trimEnd()),
    approval_id: opts.approvalId ?? null,
    note: opts.note ?? null,
    created_at: createdAt,
  });
}

/** Newest first. The shipped file is the last entry, with id "shipped". */
export async function playbookHistory(name: string): Promise<PlaybookVersion[]> {
  const shipped = shippedPlaybook(name);
  const versions = await all<PlaybookVersion>('SELECT * FROM playbook_versions WHERE name = ? ORDER BY created_at DESC, id DESC', name);
  return [...versions, { id: 'shipped', name, content: shipped, hash: hashOf(shipped), approval_id: null, note: 'as shipped', created_at: '' }];
}

/**
 * Go back to the version before the one in force (or to a named version id,
 * or "shipped"). Recorded as a new version, so the history only grows.
 */
export async function rollbackPlaybook(name: string, toVersionId?: string): Promise<PlaybookVersion> {
  const history = await playbookHistory(name);
  const target = toVersionId ? history.find((v) => v.id === toVersionId) : history[1];
  if (!target) throw new Error(toVersionId ? `No version ${toVersionId} of ${name}` : `${name} has no earlier version`);
  return savePlaybookVersion(name, target.content, { note: `rolled back to ${target.id}` });
}
