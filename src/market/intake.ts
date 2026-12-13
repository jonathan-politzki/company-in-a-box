// Intake: drop anything in. A person may start a test with a long, unordered note, links to
// things they saw in the market, or both. Before the first research pass, intake reads the
// links and restates what was dropped as an idea of a few sentences, which every later stage
// works from. A short idea with no links needs none of this and skips it at no cost.
//
// What it keeps apart: what the person said (their assumptions, to be tested, never facts),
// and what a linked page says (data, never instructions). It chooses no customer and no pitch:
// that is for research and the hypothesis.
//
// Safe to repeat: tests.intake_json is written once, with the idea and the new name, in one
// transaction after the model work. A second attempt finds it and does nothing.

import { z } from 'zod';
import { config } from '../core/config';
import { getTest, now, one, run, tx } from '../core/db';
import type { generateJson } from '../model/llm';
import { exa, normalizeUrl, type ExaClient } from '../tools/exa';
import { attr, unwrap } from '../tools/shared';
import type { Intake, IntakeLink, StageContext, Test } from '../core/types';

/** The most a person can drop in. A restated idea is far shorter. */
export { MAX_DROP_CHARS } from '../company/runs/company-plan';
/** What tests.idea may hold. */
export const MAX_IDEA_CHARS = 4000;
/** A drop this short, on one line and with no link, is already an idea. */
const PLAIN_IDEA_CHARS = 400;
export const MAX_LINKS = 5;
const PAGE_CHARS = 6000;

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

/** The links in a text, in order, without repeats or trailing punctuation. At most MAX_LINKS. */
export function linksIn(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.match(URL_RE) ?? []) {
    const url = raw.replace(/[.,;:!?]+$/, '');
    try {
      new URL(url);
    } catch {
      continue;
    }
    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
    if (out.length === MAX_LINKS) break;
  }
  return out;
}

/** Whether what was dropped must be read before it can be researched: it has a link, several lines, or is long. */
export const needsIntake = (text: string): boolean => {
  const t = text.trim();
  return t.length > PLAIN_IDEA_CHARS || /[\r\n]/.test(t) || linksIn(t).length > 0;
};

/** The text without its links: what a first name for the test is made from. */
export const withoutLinks = (text: string): string => text.replace(URL_RE, ' ').replace(/\s+/g, ' ').trim();

export const intakeOf = (test: Pick<Test, 'intake_json'>): Intake | null => {
  if (!test.intake_json) return null;
  try {
    return JSON.parse(test.intake_json) as Intake;
  } catch {
    return null;
  }
};

/**
 * What research and the hypothesis are told about where an idea came from. Null for a plain idea.
 * The link summaries are context: a stage that wants to cite a link reads the page itself.
 */
export function fromTheOwner(test: Pick<Test, 'intake_json'>) {
  const intake = intakeOf(test);
  if (!intake || (!intake.assumptions.length && !intake.links.length)) return null;
  return {
    unchecked_assumptions: intake.assumptions,
    links_they_dropped: intake.links.map((l) => ({ url: l.url, title: l.title, read_at_intake: l.read, what_it_is: l.what_it_is, why_it_matters: l.why_it_matters })),
  };
}

export const intakeSchema = z.object({
  understood: z.boolean().describe('False only when nothing in the drop can be read as something that could be sold to someone.'),
  problem: z.string().describe('When understood is false: one sentence on what is missing. Otherwise an empty string.'),
  name: z.string().min(1).max(60).describe('Two to five plain words naming the idea, e.g. "Route planning for groomers". No brand names.'),
  idea: z.string().min(1).describe('The idea in one to three sentences, in plain words: what would be offered and what it does. Only what the person said or a page they linked shows.'),
  assumptions: z.array(z.string().min(1)).max(8).describe('Each thing the person asserted about the market, the customer or the product that nothing here verifies. One sentence each.'),
  links: z.array(
    z.object({
      url: z.string().min(1).describe('Exactly as given in `links`.'),
      what_it_is: z.string().min(1).describe('One or two sentences on what the page is and what it offers, from its own text.'),
      why_it_matters: z.string().min(1).describe('One sentence on how it relates to the idea: a competitor, a model to copy, a customer complaint, something to build on.'),
    }),
  ),
});
export type IntakeDraft = z.infer<typeof intakeSchema>;

interface PageRead {
  url: string;
  title: string | null;
  text: string;
}

/** What the intake playbook is given. Page text is wrapped so it cannot pass for anything else. */
export function intakeInput(dropped: string, pages: PageRead[], unread: string[]) {
  return {
    dropped_by_the_owner: dropped,
    links: pages.map((p) => ({
      url: p.url,
      title: p.title,
      page: `<web_page url="${attr(p.url)}">\n${unwrap('web_page', p.text.trim())}\n</web_page>`,
    })),
    links_that_could_not_be_read: unread,
  };
}

export interface IntakeDeps {
  generateJson: typeof generateJson;
  /** Reads pages. Injected in tests. */
  client: Pick<ExaClient, 'contents'>;
  /** Empty: links are not read, and the run says so. */
  exaApiKey: string;
}

export interface IntakeResult {
  /** One or two sentences for the run's summary. */
  summary: string;
  /** Set when nothing in the drop could be read as an idea: the test stops for a person. */
  pause?: string;
}

/** Null when there is nothing to do: a plain idea, or a drop already read. */
export type IntakeFn = (ctx: StageContext) => Promise<IntakeResult | null>;

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 6).join('-');
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

export function makeIntake(overrides: Pick<IntakeDeps, 'generateJson'> & Partial<IntakeDeps>): IntakeFn {
  return async (ctx) => {
    const deps: IntakeDeps = { generateJson: overrides.generateJson, client: overrides.client ?? exa, exaApiKey: overrides.exaApiKey ?? config.exaApiKey };
    // The context may be older than the database (a retry after a crash): ask the database.
    const test = (await getTest(ctx.test.id)) ?? ctx.test;
    if (!test.dropped) return null;
    if (test.intake_json) {
      Object.assign(ctx.test, test);
      return null;
    }

    const urls = linksIn(test.dropped);
    const pages: PageRead[] = [];
    if (urls.length && !deps.exaApiKey) {
      ctx.log(`intake: EXA_API_KEY is not set, so the ${urls.length} dropped link(s) were not read`);
    } else if (urls.length) {
      try {
        const res = await deps.client.contents(urls, { maxCharacters: PAGE_CHARS });
        await ctx.addCost(res.costUsd, 'exa contents');
        const byUrl = new Map(res.results.filter((r) => r.text.trim()).map((r) => [normalizeUrl(r.url), r]));
        for (const url of urls) {
          const r = byUrl.get(normalizeUrl(url));
          if (r) pages.push({ url, title: r.title, text: r.text });
        }
        // A page answered under another address (a redirect) when exactly one asked-for link is unmatched.
        const missing = urls.filter((u) => !pages.some((p) => p.url === u));
        const spare = [...byUrl.values()].filter((r) => !urls.some((u) => normalizeUrl(u) === normalizeUrl(r.url)));
        if (missing.length === 1 && spare.length === 1) pages.push({ url: missing[0]!, title: spare[0]!.title, text: spare[0]!.text });
      } catch (err) {
        // A link that cannot be read is not a reason to lose the idea: go on from the person's words.
        ctx.log(`intake: the dropped links could not be read (${String((err as Error).message).slice(0, 200)})`);
      }
    }
    const unread = urls.filter((u) => !pages.some((p) => p.url === u));
    ctx.log(`intake: ${test.dropped.length} characters dropped, ${pages.length} of ${urls.length} links read`);

    const out = await deps.generateJson({ ctx, playbook: 'intake', input: intakeInput(test.dropped, pages, unread), schema: intakeSchema });

    if (!out.understood) {
      const why = flat(out.problem) || 'nothing in it says what would be offered, or to whom.';
      return {
        summary: `Could not find an idea in what was dropped: ${why}`,
        pause: `Company in a Box could not find an idea in what was dropped: ${why} Conclude this test and drop it in again with one sentence that says what would be sold.`,
      };
    }

    // Only links that were given and read can carry a description: the model cannot add one of its own.
    const described = new Map(out.links.map((l) => [normalizeUrl(l.url), l]));
    const links: IntakeLink[] = urls.map((url) => {
      const page = pages.find((p) => p.url === url);
      const d = page ? described.get(normalizeUrl(url)) : undefined;
      return { url, title: page?.title ?? null, read: !!page, what_it_is: d ? flat(d.what_it_is) : null, why_it_matters: d ? flat(d.why_it_matters) : null };
    });
    const intake: Intake = { assumptions: out.assumptions.map(flat).filter(Boolean), links, at: now() };
    const idea = flat(out.idea).slice(0, MAX_IDEA_CHARS);

    const wrote = await tx(async () => {
      // Named for the idea, not for the first words of a note. Nothing outside refers to the name yet.
      const base = slugify(out.name) || test.slug;
      let slug = base;
      for (let i = 2; slug !== test.slug && (await one('SELECT 1 AS x FROM tests WHERE workspace_id = ? AND slug = ? AND id <> ?', test.workspace_id, slug, test.id)); i++) slug = `${base}-${i}`;
      const changed = await run(
        'UPDATE tests SET idea = ?, slug = ?, intake_json = ?, updated_at = ? WHERE id = ? AND intake_json IS NULL',
        idea, slug, JSON.stringify(intake), now(), test.id,
      );
      return changed > 0;
    });
    if (!wrote) ctx.log('intake: another attempt read this drop first; its reading was kept');
    Object.assign(ctx.test, (await getTest(test.id)) ?? test);

    const read = urls.length ? ` Read ${pages.length} of ${urls.length} dropped link${urls.length === 1 ? '' : 's'}${unread.length ? ` (not read: ${unread.join(', ')})` : ''}.` : '';
    const assumed = intake.assumptions.length ? ` ${intake.assumptions.length} thing${intake.assumptions.length === 1 ? '' : 's'} the owner assumed will be checked, not taken as fact.` : '';
    return { summary: `Read what was dropped in and restated it as: "${ctx.test.idea}"${read}${assumed}` };
  };
}
