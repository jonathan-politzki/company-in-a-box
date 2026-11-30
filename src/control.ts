// The stop switch. One command stops all sending, everywhere, at once: every
// worker reads it from the database before a send stage runs. Tests keep
// their place and nothing is lost; they are paused with the reason.

import { now, one, run } from './db';

const KEY = 'sending_stopped';

/** The reason sending is stopped, or null when it is not. */
export async function sendingStopped(): Promise<string | null> {
  return (await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', KEY))?.value ?? null;
}

/** Stop all sending now. Only a person calls this (CLI or dashboard). */
export async function stopSending(reason: string): Promise<void> {
  await run(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at',
    KEY,
    reason.trim() || 'stopped by hand',
    now(),
  );
}

/** Allow sending again. Tests that were paused by the stop are resumed by hand, one by one, on purpose. */
export async function allowSending(): Promise<void> {
  await run('DELETE FROM settings WHERE key = ?', KEY);
}
