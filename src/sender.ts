// Who outreach comes from: true facts about the sender, entered by the owner
// and by nobody else, stored in the settings table under
// "sender_profile:<workspace>". Outreach may use these facts as written and
// may not add to them: no employer, school, customer, funding or result that
// is not here ever goes into an email.
//
// This file also holds the code half of that rule: which of the facts an
// email uses word for word, and whether what is left makes a claim about the
// sender's background. The other half is a second model reading in the
// outreach stage.

import { z } from 'zod';
import { now, one, run } from './db';

export interface SenderProfile {
  name: string;
  role: string; // e.g. "Founder"
  company: string;
  /** True statements about the sender's background, each usable on its own. Entered by the owner only. */
  facts: string[];
}

export const MAX_FACTS = 8;
export const MAX_FACT_CHARS = 200;
const MAX_NAME_CHARS = 80;
const MAX_COMPANY_CHARS = 120;

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
/** One line of plain text that can sit in an email: no placeholders, no markup, no links (the guards refuse an email with a link). */
const plain = (what: string, max: number) =>
  z
    .string()
    .transform(squash)
    .pipe(
      z
        .string()
        .max(max, `${what} is at most ${max} characters`)
        .refine((s) => !/[{}<>]/.test(s), `${what} must be plain text, without { } < >`)
        .refine((s) => !/https?:\/\/|www\./i.test(s), `${what} must not contain a link`),
    );

export const senderProfileSchema = z.object({
  name: plain('The name', MAX_NAME_CHARS).refine((s) => s.length > 0, 'A name is required'),
  role: plain('The role', MAX_NAME_CHARS).refine((s) => s.length > 0, 'A role is required, e.g. "Founder"'),
  company: plain('The company', MAX_COMPANY_CHARS),
  facts: z
    .array(plain('A fact', MAX_FACT_CHARS).refine((s) => s.length >= 8, 'A fact is a whole statement, e.g. "I ran dispatch at a regional freight broker for six years."'))
    .max(MAX_FACTS, `At most ${MAX_FACTS} facts`)
    .transform((facts) => [...new Map(facts.map((f) => [f.toLowerCase(), f])).values()]),
});

const keyOf = (workspaceId: string): string => `sender_profile:${workspaceId}`;

/** The profile the owner entered, or null when there is none (or what is stored cannot be read as one). */
export async function getSenderProfile(workspaceId = 'ws_default'): Promise<SenderProfile | null> {
  const row = await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', keyOf(workspaceId));
  if (!row) return null;
  try {
    const parsed = senderProfileSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Store the profile, replacing the one before. Only a person calls this (CLI
 * or dashboard): every fact here may be repeated to strangers as true.
 * Throws with what is wrong when the profile does not pass.
 */
export async function setSenderProfile(profile: SenderProfile, workspaceId = 'ws_default'): Promise<void> {
  const parsed = senderProfileSchema.safeParse(profile);
  if (!parsed.success) throw new Error(`The sender profile was not saved: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  await run(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at',
    keyOf(workspaceId),
    JSON.stringify(parsed.data),
    now(),
  );
}

// ---------------------------------------------------------------------------
// The code half of "nothing about the sender that the owner did not enter"

/** Text as it is compared: one case, one kind of quote, single spaces. */
const norm = (s: string): string =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
/** A fact as it is looked for: its closing full stop may be dropped where it sits inside a sentence. */
const factKey = (fact: string): string => norm(fact).replace(/[.!]+$/, '');

/** The profile's facts that appear in the text word for word (case, spacing and a closing full stop aside). */
export function factsUsed(text: string, profile: Pick<SenderProfile, 'facts'> | null): string[] {
  const body = norm(text);
  return (profile?.facts ?? []).filter((f) => factKey(f) && body.includes(factKey(f)));
}

/**
 * Ways a sentence claims something about the writer's background. Deliberately
 * about the writer only ("I led", "ex-", "our customers"): a guess about the
 * reader's work is not a credential.
 */
const CLAIMS: RegExp[] = [
  /\b(?:i|we)(?:'ve| have| had)?(?: (?:also|then|once|later|first|since|\w+ly))? (?:worked|spent|led|ran|built|founded|co-?founded|started and sold|sold|scaled|managed|headed|served|studied|graduated|taught|raised|grew|advised|consulted|used to|come from|came from)\b(?! (?:nothing|anything|no )\b)/,
  /\b(?:i|we) (?:was|were) (?:a|an|the|previously|formerly|head|vp|director|chief|part of|on the|at)\b/,
  /\b(?:i am|i'm|we are|we're) (?:a |an |the )?(?:former|ex)\b/,
  /\bex-[a-z]|\b(?:as|being) (?:a |an |the )?former\b|\b(?:formerly|previously) (?:at|with|a|an|the|head|vp|ran|led|worked)\b/,
  /\bmy (?:experience|background|career|time|years|work) (?:in|at|with|as|running|building|leading)\b/,
  /\b(?:ph\.?d|mba|alum(?:nus|na|ni)?|graduate of|y ?combinator|yc[- ]backed|techstars|backed by|funded by|venture[- ]backed|raised \$|our investors|my investors)\b/,
  /\b(?:our|my) (?:customers|clients|users|platform|track record|portfolio|last company|previous company|previous startup|last startup|team of)\b/,
  /\b(?:customers|clients|companies|teams) (?:like|such as) (?:yours|you)\b|\bwe (?:help|work with|serve)\b/,
  /\b(?:award[- ]winning|forbes|inc\.? 5000)\b/,
];
/** Claims only when the sentence is in the first person: "six years in freight" is about the writer only when the writer says "I". */
const FIRST_PERSON = /\b(?:i|i'm|i've|i'd|we|we're|we've|my|our|me)\b/;
const CLAIMS_IN_FIRST_PERSON: RegExp[] = [
  /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|several|many)\+? (?:years?|decades?)\b/,
  /\b(?:years?|decades?) of experience\b/,
];

/**
 * Sentences that claim something about the sender's background and are not
 * one of the profile's facts word for word. Empty when the text is clean.
 * Cheap and strict: it reads the text with the facts taken out, so a fact
 * that was reworded, stretched or added to is caught here.
 */
export function unsupportedSenderClaims(text: string, profile: Pick<SenderProfile, 'facts'> | null): string[] {
  let rest = norm(text);
  // Longest first, so a fact that contains another is taken out whole.
  for (const key of (profile?.facts ?? []).map(factKey).filter(Boolean).sort((a, b) => b.length - a.length)) rest = rest.split(key).join(' . ');
  const out: string[] = [];
  for (const sentence of rest.split(/(?<=[.?!])\s+/)) {
    const s = sentence.trim();
    if (s.length > 3 && (CLAIMS.some((re) => re.test(s)) || (FIRST_PERSON.test(s) && CLAIMS_IN_FIRST_PERSON.some((re) => re.test(s))))) out.push(s.length > 160 ? `${s.slice(0, 157)}...` : s);
  }
  return out;
}
