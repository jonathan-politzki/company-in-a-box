// Find people who match the active hypothesis's ICP. Search only: no emails
// are revealed here (that happens in outreach, for exactly the people a batch
// needs). If nobody is found, say so and pause; never invent a person.
//
// People come from whichever provider is configured (src/tools/people.ts), and
// each prospect is stored with the provider that found it as its source.
//
// The search is a read, so it needs no entry in the effects ledger. A person
// is stored once however often the stage runs: the database allows one row per
// test, provider and provider id, and the insert leaves an existing row alone.
// On a provider that charges per person returned (Crustdata), the stage asks
// only for as many as it still needs, leaves out the people it already has,
// and records what the search cost.
// A missing or refused key is a setting for a person to fix: the test pauses
// with the reason instead of failing three times.

import { all, count, insertIfAbsent, isSuppressed, newId, now } from '../db';
import type { ApolloClient } from '../tools/apollo';
import { makeCrustdata } from '../tools/crustdata';
import { isPeopleAuthError, makePeople, people as defaultPeople, type FoundPerson, type PeopleSource } from '../tools/people';
import type { Prospect, StageFn } from '../types';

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
}

const defaults: ProspectsDeps = { people: defaultPeople, target: 40, maxPages: 3, enough: 10 };

const RELAX_NOTE: Record<RelaxLevel, string> = {
  0: 'the full ICP',
  1: 'the ICP without its industry and keyword tags',
  2: 'titles, company sizes and locations only',
};

const LABEL: Record<string, string> = { apollo: 'Apollo', crustdata: 'Crustdata' };

/** A profile address without its scheme, "www." and last slash, so the same person reads the same from any provider. */
const profileKey = (url: string) => url.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');

export function makeProspects(over: Partial<ProspectsDeps> = {}): StageFn {
  const deps = { ...defaults, ...over };
  if (!over.people && over.apollo) deps.people = makePeople({ apollo: over.apollo, crustdata: makeCrustdata({ apiKey: '' }), prefer: 'apollo' });

  return async (ctx) => {
    const { test, hypothesis } = ctx;
    if (!hypothesis) throw new Error('There is no active hypothesis to find prospects for');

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

    // The target is how many people should be waiting, not how many to add: a run that
    // follows one that died part way only tops the list up.
    const need = Math.max(0, deps.target - (await waiting()));
    let stored = 0;
    let seen = 0;
    let skippedKnown = 0;
    let skippedNoEmail = 0;
    let skippedSuppressed = 0;
    let usedLevel: RelaxLevel = 0;
    let credits = 0;
    const tried: string[] = [];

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
          const res = await deps.people.search(hypothesis.icp, { page, perPage, relax: level, exclude });
          if (page === 1) ctx.log(`${label} says ${res.total} people fit`);
          if (res.creditsUsed) {
            credits += res.creditsUsed;
            ctx.log(`${label} search, page ${page}: ${res.people.length} people returned, ${res.creditsUsed} credits`);
          }
          if (res.costUsd && res.costUsd > 0) await ctx.addCost(res.costUsd, `${label} people search, ${res.creditsUsed ?? 0} credits`);
          seen += res.people.length + (res.skipped ?? 0);
          skippedNoEmail += res.skipped ?? 0;
          if (!res.people.length && !res.skipped) break;
          for (const p of res.people) {
            if (stored >= need) break;
            if (!p.sourceId) continue;
            const email = emailOf(p);
            if (email && (await isSuppressed(email, test.workspace_id))) { skippedSuppressed++; continue; }
            if (await knownElsewhere(p)) { skippedKnown++; continue; }
            // A person the search returned for a United States only filter is in the United States; say where that came from.
            const country = p.country ?? (usOnly ? 'United States' : null);
            const row: Prospect = {
              id: newId('p'),
              test_id: test.id,
              hypothesis_id: hypothesis.id,
              name: p.name,
              first_name: p.firstName,
              title: p.title,
              company: p.company,
              domain: p.domain,
              email: null,
              linkedin_url: p.linkedinUrl,
              country,
              source: p.source,
              source_id: p.sourceId,
              status: 'found',
              raw_json: JSON.stringify({ person: p.raw, country_from: p.country ? p.source : usOnly ? 'search filter (United States only)' : null, search: RELAX_NOTE[level] }),
              created_at: now(),
            };
            // One row per person per test (unique on test, source, source id): a second run changes nothing.
            if (await insertIfAbsent('prospects', row)) stored++;
            else skippedKnown++;
          }
          if (!(res.more ?? res.people.length + (res.skipped ?? 0) >= perPage)) break;
        }
      }
    } catch (err) {
      if (!isPeopleAuthError(err)) throw err;
      ctx.log(`${label} refused the search (${err.status}). ${stored} people were stored before that.`);
      return { next: 'prospects', summary: `The prospect search stopped: ${label} refused it.`, pause: err.message };
    }

    ctx.log(
      `${seen} people read, ${stored} stored, ${skippedKnown} already known, ${skippedNoEmail} with no email on file, ${skippedSuppressed} suppressed${credits ? `, about ${Math.round(credits * 100) / 100} ${label} credits spent on the search` : ''}`,
    );

    const ready = await waiting();
    if (!ready) {
      return {
        next: 'prospects',
        summary: `${label} found no new people for "${hypothesis.icp.summary}" (${seen} read, ${skippedKnown} already known).`,
        pause:
          `No prospects were found for this ICP ("${hypothesis.icp.summary}"). ${label} returned ${seen} people and none were new and usable. ` +
          'The ICP may be too narrow or its titles too unusual. Nobody was made up. Change the hypothesis or resume to search again.',
      };
    }

    const how = usedLevel === 0 ? '' : ` The full ICP found too few, so the search was widened to ${RELAX_NOTE[usedLevel]}.`;
    return {
      next: 'outreach',
      summary: `Found ${stored} new prospects for "${hypothesis.icp.summary}" on ${label}; ${ready} are waiting for outreach. No emails revealed yet.${how}`,
    };
  };
}

/** Search does not return emails; if a record ever carries one, it is checked against the suppression list. */
function emailOf(p: FoundPerson): string | null {
  const e = (p.raw as { email?: unknown } | null)?.email;
  return typeof e === 'string' && e.includes('@') && !e.includes('email_not_unlocked') ? e.toLowerCase() : null;
}

export const prospects = makeProspects();
