// The quality gate: which projects are worth a model's reading at all.
//
// It runs in code, before anything is carded, scored or embedded, in two
// steps so the cheap one saves the expensive one:
//
//   shapeChecks(repo)          metadata only (no call): licence, fork, archived,
//                              recent pushes, stars, and the name, description
//                              and topics of a list, a tutorial, a course,
//                              dotfiles or the like.
//   decideGate(repo, extra)    adds what one or two reads tell: the README (is
//                              this a usable product or tool?), how many
//                              contributors, recent star growth.
//
// Every check is recorded, passed or not, with its reason, so a person can see
// why a project was admitted or refused. A restricted licence is admitted and
// marked; no licence is refused. Something that could not be read is
// "unknown", never a refusal on its own.

import type { LicenseClass } from '../types';

export const GATE = {
  /** Fewer stars than this is not yet proven adoption. */
  minStars: 1000,
  /** No push for this long: not maintained. */
  maxDaysSincePush: 90,
  /** Known growth below this (stars a day) with fewer than `stalledStarsOk` stars: stalled. */
  minStarsPerDay: 0.1,
  stalledStarsOk: 20_000,
  /** A README shorter than this cannot show a product. */
  minReadmeChars: 400,
};

export type GateCheckName = 'licence' | 'shape' | 'activity' | 'adoption' | 'team' | 'product';

export interface GateCheck {
  name: GateCheckName;
  /** true passed, false refused, null could not be told (does not refuse). */
  ok: boolean | null;
  detail: string;
  /** 'restricted': admitted, but a person reads the licence before any offering. */
  mark?: 'restricted';
}

export interface GateDecision {
  verdict: 'admitted' | 'refused' | 'pending';
  checks: GateCheck[];
  /** The refusals (or, when admitted, the marks), most important first. */
  reasons: string[];
  at: string;
}

export interface GateRepo {
  full_name: string;
  description: string | null;
  topics: string[];
  stars: number;
  license_spdx: string | null;
  license_class: LicenseClass;
  pushed_at: string | null;
  archived?: boolean;
  is_fork?: boolean;
  stars_per_day: number | null;
  /** snapshots | stargazers | age, or null when growth is unknown. */
  growth_source?: string | null;
}

export interface GateExtra {
  /** The README text; null when the project has none; undefined when it was not read. */
  readme?: string | null;
  contributors?: number | null;
}

const DAY_MS = 86_400_000;

// Words in a name, description or topics that mark something to read, not to run.
const NOT_A_PRODUCT_TOPICS = new Set([
  'awesome', 'awesome-list', 'awesome-lists', 'list', 'lists', 'resources', 'tutorial', 'tutorials', 'course', 'courses',
  'interview-questions', 'interview-preparation', 'cheatsheet', 'cheatsheets', 'dotfiles', 'roadmaps',
  'leetcode', 'algorithms-and-data-structures', 'homework', 'exercises', 'free-programming-books', 'system-prompts', 'paper-list',
]);
const NOT_A_PRODUCT_NAME = /(^|[-_.])(awesome|tutorials?|courses?|roadmaps?|interviews?|cheat-?sheets?|dotfiles|homework|exercises|leetcode|prompts|papers|examples|samples|101|bootcamp|handbook|primer)([-_.]|$)/i;
const NOT_A_PRODUCT_DESC = /\b(awesome list|a curated list|curated list|list of (awesome|resources|tools|free)|collection of (resources|links|prompts|tutorials|examples|papers)|tutorials? (on|for|about)|course (on|for|about)|learn(ing)? (to|how)|interview (questions|preparation|prep)|cheat ?sheet|my dotfiles|dotfiles|system prompts|leaked prompts|free (programming )?books|study notes|roadmap to becoming|step[- ]by[- ]step guide|code (for|from) (the )?(book|paper|course))\b/i;

/** The checks that need no read: what a search result already says. */
export function shapeChecks(repo: GateRepo, at: number = Date.now()): GateCheck[] {
  const checks: GateCheck[] = [];
  // Licence.
  if (repo.license_class === 'none') checks.push({ name: 'licence', ok: false, detail: 'No licence: nobody but the owner may use, host or sell it.' });
  else if (repo.license_class === 'restricted')
    checks.push({ name: 'licence', ok: true, mark: 'restricted', detail: `Licence ${repo.license_spdx ?? 'unknown'} is restricted: kept, but a person reads it before any offering.` });
  else checks.push({ name: 'licence', ok: true, detail: `Licence ${repo.license_spdx} is permissive.` });

  // Shape: not a fork, not archived, not a list or a lesson.
  const name = repo.full_name.split('/')[1] ?? repo.full_name;
  const topicHit = repo.topics.find((t) => NOT_A_PRODUCT_TOPICS.has(t.toLowerCase()));
  const descHit = (repo.description ?? '').match(NOT_A_PRODUCT_DESC)?.[0];
  const nameHit = name.match(NOT_A_PRODUCT_NAME)?.[2];
  if (repo.is_fork) checks.push({ name: 'shape', ok: false, detail: 'A fork: the original project is the one to judge.' });
  else if (repo.archived) checks.push({ name: 'shape', ok: false, detail: 'Archived by its owner: no longer maintained.' });
  else if (topicHit || descHit || nameHit)
    checks.push({ name: 'shape', ok: false, detail: `Reads as something to read, not to run (${topicHit ? `topic "${topicHit}"` : descHit ? `description "${descHit}"` : `name "${nameHit}"`}): a list, a lesson, notes or the like.` });
  else checks.push({ name: 'shape', ok: true, detail: 'Not a fork, not archived, and not a list or a lesson by its name, description or topics.' });

  // Activity.
  const pushed = repo.pushed_at ? Date.parse(repo.pushed_at) : NaN;
  if (!Number.isFinite(pushed)) checks.push({ name: 'activity', ok: null, detail: 'When it was last pushed is unknown.' });
  else {
    const days = Math.floor((at - pushed) / DAY_MS);
    checks.push(
      days <= GATE.maxDaysSincePush
        ? { name: 'activity', ok: true, detail: `Pushed ${days <= 0 ? 'today' : `${days} days ago`}.` }
        : { name: 'activity', ok: false, detail: `Last pushed ${days} days ago (more than ${GATE.maxDaysSincePush}): not actively maintained.` },
    );
  }

  // Adoption.
  const growth = repo.stars_per_day;
  const g = growth == null ? 'growth unknown' : `about ${Math.round(growth * 10) / 10} stars a day${repo.growth_source ? ` (from ${repo.growth_source})` : ''}`;
  if (repo.stars < GATE.minStars) checks.push({ name: 'adoption', ok: false, detail: `${repo.stars} stars, under ${GATE.minStars}: adoption not yet shown.` });
  else if (growth != null && growth < GATE.minStarsPerDay && repo.stars < GATE.stalledStarsOk)
    checks.push({ name: 'adoption', ok: false, detail: `${repo.stars} stars, ${g}: growth has stalled.` });
  else checks.push({ name: 'adoption', ok: true, detail: `${repo.stars} stars, ${g}.` });
  return checks;
}

const LINK_BULLET = /^\s*(?:[-*+]|\d+\.)\s+\[[^\]]+\]\([^)]+\)/;
const SETUP = /\b(npm (i|install)|npx |pnpm (add|install|dlx)|yarn add|bun (add|install)|pip3? install|pipx install|uv (add|pip|tool)|poetry add|conda install|brew install|apt(-get)? install|go (install|get)|cargo (install|add)|gem install|composer require|dotnet add|docker (run|compose|pull)|docker-compose|helm (install|repo)|kubectl apply|curl [^\n]*\| *(ba)?sh|make install|installation|getting started|quick ?start|self[- ]host|deploy(ment)?|usage|install)\b/i;
const LESSON = /^#{1,3}\s*(table of contents|contents)\s*$/im;

/** Is the README that of something one can install, run or call? Pure text checks; the README is data. */
export function productCheck(readme: string | null | undefined): GateCheck {
  if (readme === undefined) return { name: 'product', ok: null, detail: 'The README was not read.' };
  if (readme === null || !readme.trim()) return { name: 'product', ok: false, detail: 'No README: nothing shows how to use it.' };
  const text = readme.slice(0, 20_000);
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const linkBullets = lines.filter((l) => LINK_BULLET.test(l)).length;
  const fences = (text.match(/```/g) ?? []).length / 2;
  const setup = text.match(SETUP)?.[0];
  if (linkBullets >= 25 && linkBullets / Math.max(1, lines.length) > 0.4)
    return { name: 'product', ok: false, detail: `The README is mostly a list of links (${linkBullets} of ${lines.length} lines): a list, not a product.` };
  if (text.trim().length < GATE.minReadmeChars && !setup) return { name: 'product', ok: false, detail: `The README is ${text.trim().length} characters with no install or usage steps.` };
  if (!setup && fences < 1 && LESSON.test(text)) return { name: 'product', ok: false, detail: 'The README reads as a document with chapters and no install or usage steps.' };
  if (!setup && fences < 1) return { name: 'product', ok: false, detail: 'The README shows no way to install, run or call it (no setup steps, no code).' };
  return { name: 'product', ok: true, detail: `The README shows how to use it (${setup ? `"${setup.trim().slice(0, 40)}"` : `${Math.floor(fences)} code blocks`}).` };
}

export function teamCheck(contributors: number | null | undefined): GateCheck {
  if (contributors == null) return { name: 'team', ok: null, detail: 'Contributors were not counted.' };
  if (contributors <= 1) return { name: 'team', ok: false, detail: 'One contributor: a personal project, with nobody else who knows the code.' };
  return { name: 'team', ok: true, detail: `More than one contributor (at least ${contributors}).` };
}

/**
 * The decision. Refused when any check refuses. Pending while the README has
 * not been read and nothing refused yet: it is gated when it is read.
 */
export function decideGate(repo: GateRepo, extra: GateExtra = {}, at: number = Date.now()): GateDecision {
  const checks = [...shapeChecks(repo, at), teamCheck(extra.contributors), productCheck(extra.readme)];
  const refused = checks.filter((c) => c.ok === false);
  const at_ = new Date(at).toISOString();
  if (refused.length) return { verdict: 'refused', checks, reasons: refused.map((c) => c.detail), at: at_ };
  if (extra.readme === undefined) return { verdict: 'pending', checks, reasons: ['Waiting for the README to be read.'], at: at_ };
  return { verdict: 'admitted', checks, reasons: checks.filter((c) => c.mark).map((c) => c.detail), at: at_ };
}

/** True when the metadata alone already refuses it: no read is spent on it. */
export const refusedByShape = (repo: GateRepo, at: number = Date.now()): boolean => shapeChecks(repo, at).some((c) => c.ok === false);
