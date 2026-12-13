// Helpers shared by the provider clients in src/tools/.

import { HttpError, request, type RequestOptions } from '../core/http';
import type { Icp } from '../core/types';

export type RelaxLevel = 0 | 1 | 2;

/** The fields every people provider reads about a person. */
export interface PersonFields {
  id: string;
  name: string | null;
  firstName: string | null;
  title: string | null;
  company: string | null;
  domain: string | null;
  linkedinUrl: string | null;
  country: string | null;
}

export const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
export const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
export const list = (xs: unknown): string[] => [...new Set(arr(xs).map((x) => String(x ?? '').trim()).filter(Boolean))];
export const finite = (v: unknown): number | null => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
export const bareDomain = (v: unknown): string | null =>
  str(v)
    ?.replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[/?#].*$/, '')
    .toLowerCase() || null;

export const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** Mail services anyone can sign up to: an address there is not a work email, whatever list it came in. */
export const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com']);

// ---------- reading an ICP ----------

const COUNTRY: Record<string, string> = {
  us: 'United States', usa: 'United States', 'u.s.': 'United States', 'u.s.a.': 'United States', 'united states of america': 'United States',
  'united states': 'United States', uk: 'United Kingdom', 'u.k.': 'United Kingdom', 'great britain': 'United Kingdom', 'united kingdom': 'United Kingdom',
};
/** Seniority words a hypothesis writes, put in one spelling before a provider maps them onto its closed list. */
const SENIORITY_ALIAS: Record<string, string> = { csuite: 'c_suite', cxo: 'c_suite', executive: 'c_suite', vice_president: 'vp' };

export const icpTitles = (icp: Icp): string[] => list(icp.titles).slice(0, 20);
/** Full country names; no location means the United States. */
export function icpCountries(icp: Icp): string[] {
  const c = [...new Set(list(icp.locations).map((l) => COUNTRY[l.toLowerCase()] ?? l))];
  return c.length ? c : ['United States'];
}
/** Company sizes written "min,max"; anything else is dropped. */
export const icpSizes = (icp: Icp): [number, number][] =>
  list(icp.companySizes)
    .map((s) => /^(\d+),(\d+)$/.exec(s))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m): [number, number] => [Number(m[1]), Number(m[2])])
    .filter(([lo, hi]) => hi >= lo);
/** A provider's seniority levels for the ICP. A provider's list is closed: a word that does not map is dropped, never sent. */
export const icpSeniorities = (icp: Icp, levels: Record<string, string[]>): string[] => [
  ...new Set(
    list(icp.seniorities)
      .map((s) => s.toLowerCase().replace(/[\s-]+/g, '_'))
      .flatMap((s) => levels[SENIORITY_ALIAS[s] ?? s] ?? []),
  ),
];
/** Industries and keywords together, lower case. */
export const icpTags = (icp: Icp): string[] => [...new Set([...list(icp.industries), ...list(icp.keywords)].map((t) => t.toLowerCase()))];

// ---------- calls and refusals ----------

/**
 * A key, token or plan a person must fix: stages pause the test with the message.
 * The request was refused (or never sent), so nothing happened and nothing was spent.
 */
export class ProviderAuthError extends Error {
  definite = true;
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** request(), with a provider's refusals turned into the error a person can act on. */
export async function call<T = any>(provider: string, url: string, opts: RequestOptions, refused: (e: HttpError) => Error | null): Promise<T> {
  try {
    return await request<T>(provider, url, opts);
  } catch (e) {
    throw (e instanceof HttpError && refused(e)) || e;
  }
}

/** What one provider credit costs in dollars, when the owner has said in `envName`. 0: credits are logged but not priced. */
export function creditUsdFrom(envName: string): number {
  const v = Number(process.env[envName]);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

// ---------- text handed to the model ----------

/** Safe inside a double-quoted attribute. */
export const attr = (s: string | null | undefined): string => (s ?? '').replace(/["<>\n\r]/g, ' ').trim();
/** Text from outside cannot open or close its own `<tag>` wrapper. */
export const unwrap = (tag: string, s: string): string => s.replace(new RegExp(`</?${tag}`, 'gi'), `<${tag.replace('_', '-')}`);
