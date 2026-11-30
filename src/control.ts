// The stop switch. One command stops all sending, everywhere, at once: every worker reads it from the
// database before a send stage runs. Tests keep their place; they are paused with the reason.

import { one, run, setSetting } from './db';

const KEY = 'sending_stopped';

/** The reason sending is stopped, or null when it is not. */
export const sendingStopped = async (): Promise<string | null> => (await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', KEY))?.value ?? null;

/** Stop all sending now. Only a person calls this (CLI or dashboard). */
export const stopSending = async (reason: string): Promise<void> => void (await setSetting(KEY, reason.trim() || 'stopped by hand'));

/** Allow sending again. Tests paused by the stop are resumed by hand, one by one, on purpose. */
export const allowSending = async (): Promise<void> => void (await run('DELETE FROM settings WHERE key = ?', KEY));
