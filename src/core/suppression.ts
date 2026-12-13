import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

const cache = new Map<string, { revision: string; entries: Set<string> }>();
// Read a dedicated export only. Never crawl a CRM, home directory or another project's secrets.
async function entries(filename: string) {
  const info = await stat(filename, { bigint: true });
  if (!info.isFile() || info.size > 32_000_000n) throw new Error();
  const revision = [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join('/');
  const hit = cache.get(filename);
  if (revision === hit?.revision) return hit.entries;
  const entries = new Set<string>();
  for (const line of (await readFile(filename, 'utf8')).split(/\r?\n/)) {
    const value = line.trim().toLowerCase();
    if (!value || value.startsWith('#')) continue;
    if (!/^([0-9a-f]{64}|[^\s,@;]+@[^\s,@;]+\.[^\s,@;]+)$/.test(value)) throw new Error();
    entries.add(value);
  }
  if (!entries.size) throw new Error();
  cache.set(filename, { revision, entries });
  return entries;
}
export async function sharedSuppression(email: string, files = process.env.PIVOT_SUPPRESSION_FILES) {
  if (!files?.trim()) return false;
  const key = email.trim().toLowerCase();
  const hash = createHash('sha256').update(key).digest('hex');
  try {
    for (const file of files.split(',')) {
      const list = await entries(file.trim());
      if (list.has(key) || list.has(hash)) return true;
    }
    return false;
  } catch {
    throw new Error('Shared suppression unavailable. Check PIVOT_SUPPRESSION_FILES for missing, empty or malformed lists before resuming outreach.');
  }
}
