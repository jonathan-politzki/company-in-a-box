// Small text and config helpers shared by the index, studies, memory and the portfolio brain.

export const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
export const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** A non-negative number from the environment, or the fallback when it is unset or unreadable. */
export function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  const v = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** JSON.parse, or the fallback when the text is not JSON. */
export function parseOr<T>(text: string | null | undefined, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const topicsOf = (r: { topics_json: string }): string[] => parseOr<string[]>(r.topics_json, []);
