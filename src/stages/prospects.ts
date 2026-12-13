// Find people who match the active hypothesis's ICP. Search only: no emails are revealed here (outreach does that,
// for exactly the people a batch needs). If nobody is found, say so and pause; never invent a person.
//
// People come from whichever provider is configured (src/tools/people.ts); each prospect is stored with the
// provider that found it as its source. The search is a read, so it needs no ledger entry. A person is stored once
// however often the stage runs: one row per test, provider and provider id, and the insert leaves an existing row
// alone. On a provider that charges per person returned (Crustdata), the stage asks only for as many as it still
// needs, leaves out the people it already has, and records what the search cost. A missing or refused key is a
// setting for a person to fix: the test pauses with the reason instead of failing three times.

import { all, count, insertIfAbsent, isSuppressed, newId, now } from '../core/db';
import { checkFit, fitSentence, type FitResult } from '../market/fit';
import { generateJson } from '../model/llm';
import type { ApolloClient } from '../tools/apollo';
import { makeCrustdata } from '../tools/crustdata';
import { isPeopleAuthError, makePeople, people as defaultPeople, type FoundPerson, type PeopleSource } from '../tools/people';
import type { Prospect, StageFn } from '../core/types';

type RelaxLevel = 0 | 1 | 2;

export interface ProspectsDeps {
  /** Where people come from, whichever provider is configured. */
  people: PeopleSource;
  /** A given Apollo client, used as the only provider when `people` is not given. For tests that hand in a fake Apollo. */
  apollo?: ApolloClient;
  /** How many prospects should be waiting for outreach when the stage is done. */
  target: number;
  /** How many result pages to read per search before giving up on it. */
  maxPages: number;
  /** With this many prospects waiting, the search is not widened beyond the full ICP. */
  enough: number;
  /** Judges each person found against the customer profile (src/market/fit.ts). */
  generateJson: typeof generateJson;
  /** How many times to search again when the fit check leaves fewer than `enough` waiting. */
  rounds: number;
}

const defaults: ProspectsDeps = { people: defaultPeople, target: 40, maxPages: 3, enough: 10, generateJson, rounds: 3 };

const RELAX_NOTE: Record<RelaxLevel, string> = {
  0: 'the full ICP',
  1: 'the ICP with its industry and keyword tags loosened or dropped',
  2: 'titles, company sizes and locations only',
};

const LABEL: Record<string, string> = { apollo: 'Apollo', crustdata: 'Crustdata' };

/** A profile address without its scheme, "www." and last slash, so the same person reads the same from any provider. */
const profileKey = (url: string) => url.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');

/** Search does not return emails; if a record ever carries one, it is checked against the suppression list. */
function emailOf(p: FoundPerson): string | null {
  const e = (p.raw as { email?: unknown } | null)?.email;
  return typeof e === 'string' && e.includes('@') && !e.includes('email_not_unlocked') ? e.toLowerCase() : null;
}

export function makeProspects(over: Partial<ProspectsDeps> = {}): StageFn {
  const deps = { ...defaults, ...over };
  if (!over.people && over.apollo) deps.people = makePeople({ apollo: over.apollo, crustdata: makeCrustdata({ apiKey: '' }), prefer: 'apollo' });

  return async (ctx) => {
    const { test, hypothesis } = ctx;
    if (!hypothesis) throw new Error('There is no active hypothesis to find prospects for');

    // Verified demand runs never widen beyond the organizations whose words were read.
    const domains = test.kind==='population' ? (await all<{domain:string}>('SELECT domain FROM run_sources WHERE test_id=? ORDER BY score DESC',test.id)).map(r=>r.domain) : [];
    if(test.kind==='population' && !domains.length) return {next:'prospects',summary:'No verified domains.',pause:'Review the sources before searching.'};
    const icp = domains.length ? {...hypothesis.icp,domains} : hypothesis.icp;
    const waiting = () => count("SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ? AND hypothesis_id = ? AND status = 'found'", test.id, hypothesis.id);

    const notReady = deps.people.notReady();
    const provider = deps.people.provider;
    if (notReady || !provider) {
      return {
        next: 'prospects',
        summary: 'No prospects were searched for: no people provider is ready.',
        pause: notReady ?? 'No people provider is configured. Put CRUSTDATA_API_KEY or APOLLO_API_KEY in .env and resume.',
      };
    }
    const label = LABEL[provider] ?? provider;
    const usOnly = hypothesis.icp.locations.length > 0 && hypothesis.icp.locations.every((l) => /^(united states|usa|us)$/i.test(l.trim()));

    // The target is how many should be waiting, not how many to add: a run after one that died part way only tops up.
    let need = Math.max(0, deps.target - (await waiting()));
    let [stored, seen, skippedKnown, skippedNoEmail, skippedSuppressed, credits] = [0, 0, 0, 0, 0, 0];
    let usedLevel: RelaxLevel = 0;
    let tried: string[] = [];
    const fit: FitResult = { judged: 0, yes: 0, unknown: 0, dropped: 0, examples: [], cannotCheck: [] };
    /** Judge whoever is waiting unjudged, and add what was found to the totals of this run. */
    const judge = async () => {
      const r = await checkFit(ctx, { generateJson: deps.generateJson });
      fit.judged += r.judged;
      fit.yes += r.yes;
      fit.unknown += r.unknown;
      fit.dropped += r.dropped;
      fit.examples.push(...r.examples.slice(0, 3 - fit.examples.length));
      for (const c of r.cannotCheck) if (!fit.cannotCheck.includes(c)) fit.cannotCheck.push(c);
      return r;
    };

    /** Has this person, by profile address, already been stored for this test from another provider? */
    const knownElsewhere = async (p: FoundPerson) =>
      !!p.linkedinUrl &&
      (await count(
        "SELECT COUNT(*)::int AS n FROM prospects WHERE test_id = ? AND source <> ? AND linkedin_url IS NOT NULL AND regexp_replace(regexp_replace(lower(trim(linkedin_url)), '^https?://(www\\.)?', ''), '([?#].*|/+)$', '') = ?",
        test.id,
        provider,
        profileKey(p.linkedinUrl),
      )) > 0;

    // Start with the whole ICP. Only if that finds too few, search again with less of it, and say so.
    try {
     // A search, then the fit check. When the check leaves too few, search again for people not yet seen.
     for (let round = 1; round <= deps.rounds; round++) {
      const storedBefore = stored;
      if (round > 1) {
        need = stored + Math.max(0, deps.target - (await waiting()));
        tried = [];
      }
      for (const level of [0, 1, 2] as RelaxLevel[]) {
        if (stored >= need || (level > 0 && (await waiting()) >= deps.enough)) break;
        const search = deps.people.describe?.(hypothesis.icp, level) ?? '';
        if (search && tried.includes(search)) continue; // nothing to relax: the same search again
        tried.push(search);
        usedLevel = level;
        ctx.log(`${label} people search with ${RELAX_NOTE[level]}${search ? `: ${search}` : ''}`);

        // The people already stored from this provider. Fixed for the whole level, so its pages line up.
        const exclude = (
          await all<{ source_id: string }>('SELECT source_id FROM prospects WHERE test_id = ? AND source = ? AND source_id IS NOT NULL ORDER BY created_at DESC LIMIT 2000', test.id, provider)
        ).map((r) => r.source_id);

        for (let page = 1; page <= deps.maxPages && stored < need; page++) {
          const perPage = deps.people.pageSize?.(need - stored) ?? 100;
          const res = await deps.people.search(icp, { page, perPage, relax: level, exclude });
          const skipped = res.skipped ?? 0;
          if (page === 1) ctx.log(`${label} says ${res.total} people fit`);
          if (res.creditsUsed) {
            credits += res.creditsUsed;
            ctx.log(`${label} search, page ${page}: ${res.people.length} people returned, ${res.creditsUsed} credits`);
          }
          if (res.costUsd && res.costUsd > 0) await ctx.addCost(res.costUsd, `${label} people search, ${res.creditsUsed ?? 0} credits`);
          seen += res.people.length + skipped;
          skippedNoEmail += skipped;
          if (!res.people.length && !skipped) break;
          for (const p of res.people) {
            if (stored >= need) break;
            if (!p.sourceId) continue;
            if(domains.length && !domains.includes(p.domain?.toLowerCase().replace(/^www\./,'')??''))continue;
            const email = emailOf(p);
            if (email && (await isSuppressed(email, test.workspace_id))) {
              skippedSuppressed++;
              continue;
            }
            if (await knownElsewhere(p)) {
              skippedKnown++;
              continue;
            }
            // A person the search returned for a United States only filter is in the United States; say where that came from.
            const countryFrom = p.country ? p.source : usOnly ? 'search filter (United States only)' : null;
            const row: Prospect = {
              id: newId('p'), test_id: test.id, hypothesis_id: hypothesis.id, name: p.name, first_name: p.firstName, title: p.title, company: p.company,
              domain: p.domain, email: null, linkedin_url: p.linkedinUrl, country: p.country ?? (usOnly ? 'United States' : null), source: p.source,
              source_id: p.sourceId, status: 'found', created_at: now(),
              raw_json: JSON.stringify({ person: p.raw, country_from: countryFrom, search: RELAX_NOTE[level] }),
            };
            // One row per person per test (unique on test, source, source id): a second run changes nothing.
            if (await insertIfAbsent('prospects', row)) stored++;
            else skippedKnown++;
          }
          if (!(res.more ?? res.people.length + skipped >= perPage)) break;
        }
      }
      await judge();
      // Enough fit, or the search has nobody new to give: stop.
      if ((await waiting()) >= deps.enough || stored === storedBefore) break;
      ctx.log(`after the fit check ${await waiting()} people are waiting, fewer than ${deps.enough}: searching again for people not yet seen`);
     }
    } catch (err) {
      if (!isPeopleAuthError(err)) throw err;
      ctx.log(`${label} refused the search (${err.status}). ${stored} people were stored before that.`);
      return { next: 'prospects', summary: `The prospect search stopped: ${label} refused it.`, pause: err.message };
    }

    ctx.log(
      `${seen} people read, ${stored} stored, ${skippedKnown} already known, ${skippedNoEmail} with no email on file, ${skippedSuppressed} suppressed` +
        (credits ? `, about ${Math.round(credits * 100) / 100} ${label} credits spent on the search` : ''),
    );

    // People stored by an attempt that died before judging them.
    await judge();
    const ready = await waiting();
    if (!ready) {
      const unfit = fit.dropped ? ` ${fit.dropped} were found and none fit the customer profile (for example: ${fit.examples[0]}).` : '';
      return {
        next: 'prospects',
        summary: `${label} found nobody who fits "${hypothesis.icp.summary}" (${seen} read, ${skippedKnown} already known, ${fit.dropped} did not fit).`,
        pause:
          `No prospects who fit were found for this ICP ("${hypothesis.icp.summary}"). ${label} returned ${seen} people.${unfit} ` +
          'The ICP may be too narrow, its titles too unusual, or not something a contact database can find. Nobody was made up. Change the hypothesis or resume to search again.',
      };
    }

    const how = usedLevel === 0 ? '' : ` The full ICP found too few, so the search was widened to ${RELAX_NOTE[usedLevel]}.`;
    return { next: 'outreach', summary: `Found ${stored} new prospects for "${hypothesis.icp.summary}" on ${label}; ${ready} are waiting for outreach. No emails revealed yet.${how}${fitSentence(fit)}` };
  };
}

export const prospects = makeProspects();
