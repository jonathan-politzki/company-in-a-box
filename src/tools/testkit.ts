// Test helpers for the provider clients: a scripted fetch behind the one HTTP client, so the real request path
// (timeouts, retries, breaker) is what runs. Used by src/tools/*.test.ts only.

import { after, beforeEach } from 'node:test';
import { closeDb } from '../core/db';
import { deps as http, resetBreaker } from '../core/http';
import type { Icp } from '../core/types';

/** The ICP the people providers' tests turn into filters. */
export const ICP: Icp = {
  summary: 'Heads of support at B2B SaaS companies',
  titles: ['head of support', 'director of customer support'],
  seniorities: ['Director', 'VP', 'c-suite', 'wizard'],
  industries: ['SaaS'],
  companySizes: ['51,200', '201,500', 'big'],
  locations: ['USA'],
  keywords: ['customer support'],
};

export type Answer = { status?: number; body: unknown; headers?: Record<string, string> } | Error;
export interface Seen {
  url: URL;
  init: any;
  headers: Record<string, string>;
  /** The JSON body sent, parsed; undefined when there was none. */
  body: any;
}

/** Answers each call from a list (in order) or a function of the call, and records what was sent. */
export function fakeFetch(script: Answer[] | ((s: Seen, nth: number) => Answer)) {
  const seen: Seen[] = [];
  http.fetch = async (input, init: any) => {
    const s: Seen = { url: new URL(String(input)), init, headers: init.headers ?? {}, body: init.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(s);
    const a = Array.isArray(script) ? script.shift() : script(s, seen.length);
    if (!a) throw new Error('the script ran out of answers');
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: a.headers ?? { 'content-type': 'application/json' } });
  };
  return { seen };
}

/** A network failure of the given kind, as fetch throws it. */
export const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

/** Hooks for a provider test file: no real sleeping, closed breakers before each test, the database closed at the end. */
export function useProviders(...providers: string[]): void {
  beforeEach(async () => {
    http.sleep = async () => {};
    for (const p of providers) await resetBreaker(p);
  });
  after(() => closeDb());
}

/** A CostSink that keeps what it is told. */
export function sink() {
  const lines: string[] = [];
  const costs: { usd: number; label: string }[] = [];
  return { lines, costs, log: (l: string) => void lines.push(l), addCost: async (usd: number, label: string) => void costs.push({ usd, label }) };
}
