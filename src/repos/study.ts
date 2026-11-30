// Study a project: the research stage of a 'repo' test. It refreshes the
// project from GitHub, reads its README and recent issues, and uses the web
// tools to learn who uses it, what they struggle with and whether anyone
// already sells it or an alternative. It writes research_notes the same way
// ordinary research does, and attaches the project to the test as its subject.
//
// The licence decides how far the test may go:
//   none        -> stop here. Nobody has the right to offer the code.
//   restricted  -> study it, then stop for a person to confirm that the licence
//                  allows the intended offering. Resuming continues.
//   permissive  -> on to the hypothesis.
//
// Read-only on GitHub's side, and safe to repeat: the notes of a pass are
// written once (see writePass in src/stages/research.ts).

import { getTest, one } from '../db';
import { runAgent, type AgentTool } from '../llm';
import { defaultTools, earlierNotes, notesOnlySchema, passNoteCount, writePass } from '../stages/research';
import { normalizeUrl, type ReadLog } from '../tools/exa';
import { github, GithubRateLimitError, type GithubClient, type GithubIssue } from '../tools/github';
import type { Repo, StageContext, StageFn, StageResult } from '../types';
import { licenseRequirements } from './license';
import { attachRepo, README_EXCERPT_CHARS, repoFacts, upsertRepo } from './store';

const MAX_ISSUES = 30;

export interface StudyRepoDeps {
  github: GithubClient;
  runAgent: typeof runAgent;
  /** The web tools for one run, and the log they write the URLs they read to. */
  tools(ctx: StageContext): { tools: AgentTool[]; log: ReadLog };
  maxTurns: number;
  /** Stop searching once the test has less than this left, so later stages can still run. */
  minBudgetUsd: number;
}

const defaults: StudyRepoDeps = {
  github,
  runAgent,
  tools: (ctx) => defaultTools(ctx),
  maxTurns: 10,
  minBudgetUsd: 1,
};

const noLicence = (repo: Repo): string =>
  `${repo.full_name} has no licence, so nobody but its owner has the right to use, host or sell it. This test cannot go on. Conclude it, or resume after the project has published a licence (it is checked again on resume).`;

const restricted = (repo: Repo): string =>
  `${repo.full_name} is under ${repo.license_spdx ?? 'a licence Pivot does not know'}, which Pivot does not treat as freely usable. ${licenseRequirements(repo.license_spdx)} ` +
  'Read the licence and confirm it allows the offering you intend (hosting, managed operation, support or a product built on it), then resume; the test continues from the hypothesis.';

export function makeStudyRepo(overrides: Partial<StudyRepoDeps> = {}): StageFn {
  const deps = { ...defaults, ...overrides };

  return async (ctx) => {
    const { test, hypothesis } = ctx;
    const next = hypothesis ? 'page' : 'hypothesize';
    // The first pass of a restricted project always ends held for a person, also when it is repeated after a crash.
    const done = (repo: Repo, summary: string): StageResult =>
      !hypothesis && repo.license_class === 'restricted' ? { next, summary, pause: restricted(repo) } : { next, summary };

    const repoId = test.repo_id ?? (await getTest(test.id))?.repo_id;
    let repo = repoId ? await one<Repo>('SELECT * FROM repos WHERE id = ?', repoId) : undefined;
    if (!repo) {
      return { next: 'research', summary: 'This test names no project to study.', pause: 'This repo test has no project attached, so there is nothing to study. Conclude it and start one from a project in the index.' };
    }
    await attachRepo(test.id, repo.id, 'subject', test.idea);

    const already = await passNoteCount(test, hypothesis);
    if (already > 0) {
      ctx.log(`this pass already wrote ${already} notes; not studying again`);
      if (repo.license_class === 'none') return { next: 'research', summary: `${repo.full_name} has no licence.`, pause: noLicence(repo) };
      return done(repo, `The study of ${repo.full_name} was already written (${already} notes); nothing was repeated.`);
    }

    // Refresh from GitHub. If the rate limit is reached, go on with what the index holds and say so.
    let readme: { url: string; text: string } | null = null;
    let issues: GithubIssue[] = [];
    let limited: string | null = null;
    try {
      const fresh = await deps.github.getRepo(repo.full_name);
      if (!fresh) {
        return { next: 'research', summary: `${repo.full_name} is no longer on GitHub.`, pause: `GitHub has no public repository ${repo.full_name} any more (deleted, renamed or made private). Conclude this test, or resume to check again.` };
      }
      readme = await deps.github.getReadme(fresh.fullName, { maxChars: README_EXCERPT_CHARS });
      repo = await upsertRepo(fresh, { readmeExcerpt: readme?.text });
      if (repo.license_class !== 'none') issues = await deps.github.listIssues(fresh.fullName, { perPage: MAX_ISSUES });
    } catch (e) {
      if (!(e instanceof GithubRateLimitError)) throw e;
      limited = e.message;
      ctx.log(`${e.message} Studying ${repo.full_name} from what the index already holds.`);
    }

    if (repo.license_class === 'none') {
      ctx.log(`${repo.full_name} has no licence; stopping before any research is paid for`);
      return { next: 'research', summary: `${repo.full_name} has no licence, so it cannot be offered by anyone but its owner.`, pause: noLicence(repo) };
    }

    const earlier = await earlierNotes(test.id);
    const { tools, log } = deps.tools(ctx);
    // What was read on GitHub in this run counts as read, like a page a web tool returned.
    const readmeText = readme?.text ?? (limited ? repo.readme_excerpt : null);
    if (!limited) log.set(normalizeUrl(repo.url), { url: repo.url, title: `${repo.full_name} on GitHub`, via: 'read' });
    if (readme) log.set(normalizeUrl(readme.url), { url: readme.url, title: `${repo.full_name} README`, via: 'read' });
    for (const i of issues) log.set(normalizeUrl(i.url), { url: i.url, title: `${repo.full_name} issue #${i.number}: ${i.title}`, via: 'read' });

    const out = await deps.runAgent({
      ctx,
      playbook: 'research-repo',
      input: {
        idea: test.idea,
        project: repoFacts(repo),
        // Null when GitHub could not be read in this run; then facts about the project are from the index and may be old.
        github_read_in_this_run: !limited,
        readme: readmeText ? { url: readme?.url ?? null, text: readmeText } : null,
        recent_issues: issues.map((i) => ({ url: i.url, title: i.title, state: i.state, comments: i.comments, labels: i.labels, opened: i.createdAt?.slice(0, 10) ?? null, excerpt: i.excerpt })),
        active_hypothesis: hypothesis ? { icp: hypothesis.icp, pain: hypothesis.pain, offer: hypothesis.offer, rationale: hypothesis.rationale } : null,
        notes_already_written: earlier.map((n) => ({ kind: n.kind, claim: n.claim, confidence: n.confidence })),
        web_tools_available: tools.length > 0,
        tool_turns_available: tools.length > 0 ? deps.maxTurns : 0,
      },
      tools,
      schema: notesOnlySchema,
      maxTurns: deps.maxTurns,
      minBudgetUsd: deps.minBudgetUsd,
    });

    const written = await writePass({ ctx, notes: out.notes, earlier, log });
    if (!written) {
      ctx.log('another attempt of this pass wrote its notes first; these were discarded');
      return done(repo, `The study of ${repo.full_name} was already written by an earlier attempt; nothing was repeated.`);
    }
    const { rows, sourced } = written;
    return done(
      repo,
      `Studied ${repo.full_name} (${repo.stars} stars, ${repo.license_spdx ?? 'no licence'}, ${repo.license_class}): ${rows.length} notes, ${sourced} sourced from ${log.size} pages and issues read, ${rows.length - sourced} guesses. ${out.summary}` +
        (limited ? ' GitHub could not be read in this run, so the project facts are from the index.' : ''),
    );
  };
}

export const studyRepo: StageFn = makeStudyRepo();
