// The page stage: write the landing page for the active hypothesis.
// The model writes copy as structured data; src/page-template.ts renders it.
//
// Safe to repeat. If the active hypothesis already has a page that is not
// retired, an earlier attempt committed it and nothing is done (no model call,
// no write). The model is called before any write and never inside a
// transaction. Then one transaction, holding a lock on the test's row, checks
// again, writes the new page and retires the ones it replaces, so a crash
// leaves either the old state or the new one, and two attempts at once end
// with one page: the second finds the first's and uses it.
//
// A 'repo' test offers something built on an open-source project its seller
// does not own. Its page must say so: the stage itself passes the project to
// the template, which prints that the offering is built on it, links to it and
// states that it is independent of the project and its maintainers. The model
// is not trusted with that sentence. The product may not carry the project's
// name, and the template has no images, so no logo can appear.

import { z } from 'zod';
import { config } from '../config';
import { all, getTest, insertIfAbsent, newId, now, one, run, tx } from '../db';
import { generateJson } from '../llm';
import { pageUrl } from '../links';
import { builtOnDisclosure, escapeHtml, renderPage, type PageCopy } from '../page-template';
import type { Page, Repo, ResearchNote, StageFn } from '../types';

const text = z.string().trim().min(1);

export const pageCopySchema = z.object({
  productName: text,
  headline: text,
  subheadline: text,
  benefits: z.array(z.object({ title: text, detail: text })).min(3).max(5),
  howItWorks: z.array(z.object({ title: text, detail: text })).min(2).max(4),
  faq: z.array(z.object({ question: text, answer: text })).min(2).max(5),
  ctaLabel: text,
  formQuestion: text,
});

export interface PageDeps {
  generateJson: typeof generateJson;
}

const defaults: PageDeps = { generateJson };

// The playbook forbids these; this is a second check on what came back.
const DISHONEST: [RegExp, string][] = [
  [/[$€£]\s?\d|\b\d+(\.\d+)?\s?(usd|dollars|eur|euros|gbp)\b/i, 'states a price'],
  [/\d\s?%|\b\d+(\.\d+)?\s?x\b|\b\d+\s?percent\b/i, 'states a statistic or a multiple'],
  [/\b((trusted|loved) by|join (over |more than )?\d|customers (say|love|report)|as seen (in|on))/i, 'implies existing customers'],
  [/\b(award[- ]winning|best[- ]in[- ]class|industry[- ]leading)\b|#1\b/i, 'makes a claim that cannot be backed'],
  [/\b(buy now|sign up (now|today|free)|start (your )?free trial|get started (now|today|free)|download now)\b/i, 'offers something that does not exist yet'],
];

/** Why this copy breaks the honesty rules; empty when it does not. */
export function honestyProblems(copy: PageCopy): string[] {
  const fields: [string, string][] = [
    ['productName', copy.productName],
    ['headline', copy.headline],
    ['subheadline', copy.subheadline],
    ['ctaLabel', copy.ctaLabel],
    ['formQuestion', copy.formQuestion],
    ...copy.benefits.flatMap((b, i): [string, string][] => [[`benefits[${i}]`, `${b.title} ${b.detail}`]]),
    ...copy.howItWorks.flatMap((s, i): [string, string][] => [[`howItWorks[${i}]`, `${s.title} ${s.detail}`]]),
    ...copy.faq.flatMap((q, i): [string, string][] => [[`faq[${i}]`, `${q.question} ${q.answer}`]]),
  ];
  const problems: string[] = [];
  for (const [field, value] of fields) {
    for (const [pattern, why] of DISHONEST) {
      const hit = value.match(pattern);
      if (hit) problems.push(`${field} ${why}: "${hit[0].trim()}"`);
    }
  }
  return problems;
}

const alnum = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Why this product name trades on the project's name; empty when it does not.
 * The project may be named in the copy (that is the honest thing to do); it
 * may not be the product's name or part of it.
 */
export function projectNameProblems(copy: Pick<PageCopy, 'productName'>, project: Pick<Repo, 'full_name'> & Partial<Pick<Repo, 'owner_type'>>): string[] {
  const [owner, name] = project.full_name.split('/');
  const product = alnum(copy.productName);
  const words = copy.productName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // The owner's name counts when it is an organisation's (a company or project name), not a person's handle.
  const parts = project.owner_type === 'Organization' && alnum(owner ?? '').length >= 5 ? [name, owner] : [name];
  for (const part of parts) {
    const p = alnum(part ?? '');
    if (!p) continue;
    // A short name ("go", "uv") is matched as a whole word, so it does not forbid every product name containing those letters.
    if (p.length >= 4 ? product.includes(p) : words.includes(p) || product === p) {
      return [`productName uses the name of the open-source project (${part}): "${copy.productName}". Choose a name of your own; the page says separately what it is built on.`];
    }
  }
  return [];
}

const MAX_SLUG_TRIES = 50;

const currentPage = (testId: string, hypothesisId: string): Promise<Page | undefined> =>
  one<Page>(
    "SELECT * FROM pages WHERE test_id = ? AND hypothesis_id = ? AND status != 'retired' ORDER BY created_at DESC, id DESC LIMIT 1",
    testId,
    hypothesisId,
  );

export function makePage(deps: PageDeps = defaults): StageFn {
  return async (ctx) => {
    const { test, hypothesis } = ctx;
    if (!hypothesis) {
      return { next: 'hypothesize', summary: 'There is no active hypothesis to build a page for, so going back to write one.' };
    }

    const existing = await currentPage(test.id, hypothesis.id);
    if (existing) {
      ctx.log(`page ${existing.slug} already exists for hypothesis v${hypothesis.version}`);
      return { next: 'prospects', summary: `The page for this hypothesis already exists at ${pageUrl(existing.slug)}.` };
    }

    // A repo test's page is never written without its project: the disclosure comes from this row.
    let project: Repo | undefined;
    if (test.kind === 'repo') {
      const repoId = test.repo_id ?? (await getTest(test.id))?.repo_id;
      project = repoId ? await one<Repo>('SELECT * FROM repos WHERE id = ?', repoId) : undefined;
      if (!project) {
        return {
          next: 'page',
          summary: 'This repo test has no project, so no page was written.',
          pause: 'The page of a repo test must say which open-source project it is built on, and this test has none attached. Conclude it and start one from a project in the index.',
        };
      }
    }
    const problemsOf = (c: PageCopy): string[] => [...honestyProblems(c), ...(project ? projectNameProblems(c, project) : [])];

    const notes = await all<ResearchNote>(
      "SELECT * FROM research_notes WHERE test_id = ? AND kind IN ('pain', 'buyer') ORDER BY confidence DESC, created_at DESC LIMIT 12",
      test.id,
    );
    const input = {
      idea: test.idea,
      hypothesis: {
        icp: hypothesis.icp,
        pain: hypothesis.pain,
        offer: hypothesis.offer,
        angles: hypothesis.angles,
      },
      // How buyers describe the problem, for wording only. Guesses are marked.
      buyerNotes: notes.map((n) => ({ kind: n.kind, claim: n.claim, confidence: n.confidence })),
      // A repo test: what the offering is built on. The page adds the disclosure itself.
      ...(project ? { builtOnProject: { name: project.full_name.split('/')[1], full_name: project.full_name, description: project.description, licence: project.license_spdx } } : {}),
    };

    // The model is called here, before anything is written and outside any transaction.
    let copy = await deps.generateJson({ ctx, playbook: 'page', input, schema: pageCopySchema, model: 'smart', maxTokens: 2500 });
    let problems = problemsOf(copy);
    if (problems.length) {
      ctx.log(`copy broke the honesty rules, asking again: ${problems.join('; ')}`);
      copy = await deps.generateJson({
        ctx,
        playbook: 'page',
        input: { ...input, rejectedDraft: copy, fixTheseProblems: problems },
        schema: pageCopySchema,
        model: 'smart',
        maxTokens: 2500,
      });
      problems = problemsOf(copy);
      if (problems.length) {
        // Asking a third and fourth time on a retry would spend more for the same answer. A person looks.
        ctx.log(`copy broke the honesty rules again: ${problems.join('; ')}`);
        return {
          next: 'page',
          summary: 'The page copy broke the honesty rules twice, so no page was written.',
          pause: `The page copy broke the honesty rules twice: ${problems.slice(0, 5).join('; ')}. Resume to try again.`,
        };
      }
    }

    const title = copy.productName.slice(0, 80);
    const operator = config.senderCompany || config.senderName || undefined;
    const base = `${test.slug}-v${hypothesis.version}`;
    const builtOn = project ? { name: project.full_name, url: project.url } : undefined;
    const mustSay = project ? escapeHtml(builtOnDisclosure('', project.full_name).after) : null;

    const written = await tx(async (): Promise<{ page: Pick<Page, 'slug'>; created: boolean; retired: number }> => {
      // One writer of pages per test at a time; a second attempt waits here and then finds the first's page.
      await one('SELECT id FROM tests WHERE id = ? FOR UPDATE', test.id);
      const already = await currentPage(test.id, hypothesis.id);
      if (already) return { page: already, created: false, retired: 0 };

      const id = newId('pg');
      for (let i = 1; i <= MAX_SLUG_TRIES; i++) {
        const slug = i === 1 ? base : `${base}-${i}`;
        // The page carries its own slug (the form posts to it), so it is rendered per candidate.
        const html = renderPage(copy, { testSlug: test.slug, pageSlug: slug, operator, builtOn });
        // Checked on the page as it will be served, not assumed from the call above.
        if (project && mustSay && !(html.includes(`href="${escapeHtml(project.url)}"`) && html.includes(mustSay))) {
          throw new Error(`The page for ${project.full_name} came out without its open-source disclosure; nothing was written`);
        }
        const inserted = await insertIfAbsent('pages', {
          id,
          test_id: test.id,
          hypothesis_id: hypothesis.id,
          slug,
          title,
          html,
          status: 'draft',
          created_at: now(),
        });
        if (inserted) {
          const retired = await run("UPDATE pages SET status = 'retired' WHERE test_id = ? AND status != 'retired' AND id != ?", test.id, id);
          return { page: { slug }, created: true, retired };
        }
        // The slug is taken. If a concurrent attempt wrote this hypothesis's page under it, that page is the result.
        const holder = await one<Page>('SELECT * FROM pages WHERE slug = ?', slug);
        if (holder && holder.test_id === test.id && holder.hypothesis_id === hypothesis.id && holder.status !== 'retired') {
          return { page: holder, created: false, retired: 0 };
        }
        // Otherwise it is a retired page of ours or another test's page: try the next name.
      }
      throw new Error(`No free page slug after ${MAX_SLUG_TRIES} tries starting from ${base}`);
    });

    const { slug } = written.page;
    if (!written.created) {
      ctx.log(`page ${slug} was written by another attempt while this one was drafting; using it`);
      return { next: 'prospects', summary: `The page for this hypothesis already exists at ${pageUrl(slug)}.` };
    }

    const { retired } = written;
    ctx.log(`page ${slug} written${retired ? `; retired ${retired} earlier page(s)` : ''}`);
    return {
      next: 'prospects',
      summary: `Built the landing page "${title}" for hypothesis v${hypothesis.version} at ${pageUrl(slug)}.${
        retired ? ` Retired ${retired} earlier page${retired === 1 ? '' : 's'}.` : ''
      }`,
    };
  };
}

export const page = makePage();
