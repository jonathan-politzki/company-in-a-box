// The fit check: does each person a search returned fit the customer profile of the hypothesis?
//
// A people search matches titles, sizes and tags. It does not know the hypothesis, so a list can
// be all "COO" and still not hold one of the companies the idea is for. A test that writes to
// the wrong people measures the list, not the idea, and its verdict would be false. So before
// anyone is drafted to, every person is judged on the facts the provider returned about them
// and their employer: 'no' is dropped with the reason, 'yes' is written to first, and 'unknown'
// (the facts do not settle it) is kept and said to be unknown.
//
// The judge is given facts, never a name, an email or a profile address. It may say 'no' only
// when a fact it was given contradicts the profile. Parts of a profile no contact database can
// show ("has no developer on staff") are reported as such instead of being guessed at.
//
// Safe to repeat: a person is judged once (prospects.fit); a rerun judges only those left.

import { z } from 'zod';
import { all, now, run, tx } from '../core/db';
import type { generateJson } from '../model/llm';
import type { Hypothesis, Prospect, StageContext } from '../core/types';

const BATCH = 20;
const clip = (v: unknown, n: number): string | null => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null);
const words = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => String(x).trim()).slice(0, 6) : typeof v === 'string' && v.trim() ? [v.trim()] : []);

export interface PersonFacts {
  title: string | null;
  company: string | null;
  company_website: string | null;
  company_headcount: number | null;
  company_industries: string[];
  headline: string | null;
  role_description: string | null;
}

/** What the provider said about a person and their employer, whichever provider it was. Nothing that names the person. */
export function factsOf(p: Pick<Prospect, 'title' | 'company' | 'domain' | 'raw_json'>): PersonFacts {
  let person: any = null;
  try {
    person = p.raw_json ? JSON.parse(p.raw_json)?.person : null;
  } catch {
    person = null;
  }
  // Crustdata: the main current role. Apollo: the organization on the person.
  const roles: any[] = Array.isArray(person?.experience?.employment_details?.current) ? person.experience.employment_details.current : [];
  const role = roles.find((r) => r?.is_default) ?? roles[0] ?? {};
  const org = person?.organization ?? {};
  const headcount = Number(role.company_headcount_latest ?? org.estimated_num_employees);
  return {
    title: clip(p.title, 160),
    company: clip(p.company, 160),
    company_website: clip(p.domain, 160),
    company_headcount: Number.isFinite(headcount) && headcount > 0 ? headcount : null,
    company_industries: [...new Set([...words(role.company_industries), ...words(org.industry), ...words(org.industries)])],
    headline: clip(person?.basic_profile?.headline ?? person?.headline, 240),
    role_description: clip(role.description, 500),
  };
}

export const fitSchema = z.object({
  people: z.array(
    z.object({
      n: z.number().int().describe('The number of the person, as given.'),
      fit: z.enum(['yes', 'no', 'unknown']),
      reason: z.string().min(1).describe('One sentence naming the fact given that the judgement rests on.'),
    }),
  ),
  cannot_be_checked: z.array(z.string().min(1)).max(5).describe('Each part of the customer profile that none of the facts given could show for anyone. Empty when every part could be checked.'),
});

export interface FitDeps {
  generateJson: typeof generateJson;
}

export interface FitResult {
  judged: number;
  yes: number;
  unknown: number;
  dropped: number;
  /** Up to three reasons people were dropped, for the summary. */
  examples: string[];
  /** Parts of the profile no fact from the provider could show. */
  cannotCheck: string[];
}

/** What the prospect-fit playbook is given. */
export function fitInput(hypothesis: Pick<Hypothesis, 'icp' | 'pain'>, people: PersonFacts[]) {
  return {
    customer_profile: {
      summary: hypothesis.icp.summary,
      titles: hypothesis.icp.titles,
      industries: hypothesis.icp.industries,
      company_sizes: hypothesis.icp.companySizes,
      the_pain_they_are_thought_to_have: hypothesis.pain,
    },
    people: people.map((f, i) => ({ n: i + 1, ...f })),
  };
}

/** Judge every person of this hypothesis who is waiting and not yet judged. */
export async function checkFit(ctx: StageContext, deps: FitDeps): Promise<FitResult> {
  const { test, hypothesis } = ctx;
  const result: FitResult = { judged: 0, yes: 0, unknown: 0, dropped: 0, examples: [], cannotCheck: [] };
  if (!hypothesis) return result;
  const waiting = await all<Prospect>("SELECT * FROM prospects WHERE test_id = ? AND hypothesis_id = ? AND status = 'found' AND fit IS NULL ORDER BY created_at, id", test.id, hypothesis.id);

  for (let i = 0; i < waiting.length; i += BATCH) {
    const batch = waiting.slice(i, i + BATCH);
    const out = await deps.generateJson({ ctx, playbook: 'prospect-fit', input: fitInput(hypothesis, batch.map(factsOf)), schema: fitSchema, model: 'fast' });
    const byN = new Map(out.people.map((j) => [j.n, j]));
    await tx(async () => {
      for (const [k, p] of batch.entries()) {
        // Someone the judge left out is unknown, never dropped: only a stated reason removes a person.
        const j = byN.get(k + 1);
        const fit = j?.fit ?? 'unknown';
        const reason = (j?.reason ?? 'The check gave no judgement for this person.').replace(/\s+/g, ' ').trim().slice(0, 400);
        const changed = await run(
          `UPDATE prospects SET fit = ?, fit_reason = ?${fit === 'no' ? ", status = 'dropped'" : ''} WHERE id = ? AND fit IS NULL AND status = 'found'`,
          fit, reason, p.id,
        );
        if (!changed) continue; // another attempt judged this person first
        result.judged++;
        if (fit === 'yes') result.yes++;
        else if (fit === 'unknown') result.unknown++;
        else {
          result.dropped++;
          if (result.examples.length < 3) result.examples.push(`${p.title ?? 'no title'} at ${p.company ?? 'an unnamed company'}: ${reason}`);
        }
      }
    });
    for (const c of out.cannot_be_checked) if (!result.cannotCheck.includes(c.trim())) result.cannotCheck.push(c.replace(/\s+/g, ' ').trim());
  }
  if (result.judged) ctx.log(`fit check: ${result.judged} judged at ${now()}: ${result.yes} fit, ${result.unknown} could not be told, ${result.dropped} dropped`);
  return result;
}

/** One or two sentences on what the check found, for a stage summary. Empty when nobody was judged. */
export function fitSentence(r: FitResult): string {
  if (!r.judged) return '';
  const dropped = r.dropped ? ` ${r.dropped} did not fit and were dropped (for example: ${r.examples[0]}).` : '';
  const blind = r.cannotCheck.length ? ` A contact database cannot show: ${r.cannotCheck.slice(0, 3).join('; ')}. Only a reply can.` : '';
  return ` Checked ${r.judged} against the customer profile: ${r.yes} fit, ${r.unknown} could not be told from the facts on file.${dropped}${blind}`;
}
