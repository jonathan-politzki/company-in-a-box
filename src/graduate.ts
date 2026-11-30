// Graduate a test into a standalone company workspace: a folder that can
// become its own repo, with the brief, the ICP, the research, the landing
// page as a deployable site, and the contacts kept in a private folder.
//
// Graduating only writes files. Buying a domain, deploying and sending are
// separate steps a person takes.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config';
import { all, getTest, parseHypothesis } from './db';
import { testMetrics } from './metrics';
import { licenseRequirements } from './repos/license';
import { reposOfTest, type TestRepo } from './repos/store';
import { identityRecordOf } from './senders';
import { parseFullName } from './tools/github';
import type { EventRow, HypothesisRow, Learning, Message, Page, Prospect, Repo, ResearchNote, Variant } from './types';

const csvCell = (v: unknown) => {
  let s = v == null ? '' : String(v);
  // Stop spreadsheet apps from running a cell as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';

/**
 * foundation.md: the open-source projects this company is, or could be, built
 * on. It prints the command that would fork each one; nothing here runs it.
 */
export function foundationDoc(repos: TestRepo[]): string {
  const section = (r: TestRepo): string => {
    // The name is checked before it is printed as part of a command.
    const name = parseFullName(r.full_name);
    const oneLine = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();
    return `## ${name}

- **Role:** ${r.relation === 'subject' ? 'the project this company sells a hosted, managed or supported version of' : 'a project the product could be built on'}
- **Repository:** ${r.url}
- **What it is:** ${oneLine(r.description) || 'No description on GitHub.'}
- **Stars:** ${r.stars} (read ${r.fetched_at.slice(0, 10)})
- **Licence:** ${r.license_spdx ?? 'none'} (${r.license_class})
- **What the licence requires:** ${licenseRequirements(r.license_spdx)}${r.reason && r.relation === 'foundation' ? `\n- **Why it fits:** ${oneLine(r.reason)}` : ''}

${
  r.license_class === 'none'
    ? 'Do not fork or build on this project: it has no licence.'
    : `${r.license_class === 'restricted' ? 'Have a person confirm the licence allows what you intend before you build on it. Then, to fork it:' : 'To fork it into your own account and clone it:'}

\`\`\`sh
gh repo fork ${name} --clone
\`\`\``
}
`;
  };
  return `# Foundation

The open-source projects this company is built on, or could be. Pivot only read them; it did not fork, clone or change anything. The commands below are for you to run.

The licence notes are a plain-words summary of the common licences, not legal advice. Read the licence file in the repository; it is what binds you.

A project's name and logo are not covered by its code licence. Sell under your own name, say what you are built on, and say that you are independent of the project and its maintainers.

${repos.map(section).join('\n')}`;
}

export interface GraduateResult {
  dir: string;
  files: string[];
}

export async function graduate(testId: string, opts: { outDir?: string } = {}): Promise<GraduateResult> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);

  const dir = opts.outDir ?? join(config.root, 'companies', test.slug);
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} already exists and is not empty`);

  const hyps = (await all<HypothesisRow>('SELECT * FROM hypotheses WHERE test_id = ? ORDER BY version', test.id)).map(parseHypothesis);
  const current = hyps.find((h) => h.status === 'active') ?? hyps.at(-1) ?? null;
  const notes = await all<ResearchNote>('SELECT * FROM research_notes WHERE test_id = ? ORDER BY kind, created_at', test.id);
  const page = (await all<Page>("SELECT * FROM pages WHERE test_id = ? AND status != 'retired' ORDER BY created_at DESC LIMIT 1", test.id))[0];
  const variants = await all<Variant>('SELECT * FROM variants WHERE test_id = ? ORDER BY created_at, label', test.id);
  const learnings = await all<Learning>('SELECT * FROM learnings WHERE test_id = ? ORDER BY created_at', test.id);
  const prospects = await all<Prospect>('SELECT * FROM prospects WHERE test_id = ? ORDER BY created_at', test.id);
  const replies = await all<Message>("SELECT * FROM messages WHERE test_id = ? AND direction = 'in' ORDER BY created_at", test.id);
  const signups = await all<EventRow>("SELECT * FROM events WHERE test_id = ? AND kind = 'signup' ORDER BY created_at", test.id);
  const m = await testMetrics(test.id);
  const repos = await reposOfTest(test.id);
  // The mailbox and domain it sent from: the company's own sending identity, kept with it.
  const sending = await identityRecordOf(test.id);
  // A repo test whose study never ran still names its project.
  if (test.repo_id && !repos.some((r) => r.id === test.repo_id && r.relation === 'subject')) {
    const subject = (await all<Repo>('SELECT * FROM repos WHERE id = ?', test.repo_id))[0];
    if (subject) repos.unshift({ ...subject, relation: 'subject', reason: null });
  }

  const files: string[] = [];
  const write = (rel: string, content: string) => {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
    files.push(rel);
  };

  const evidence =
    m.sent === 0
      ? 'No emails have been sent for this test, so there is no market evidence yet.'
      : `${m.sent} emails sent; ${m.replies} replies from people (${m.positive} positive, ${m.neutral} neutral, ${m.negative} negative); ` +
        `${m.unsubscribes} unsubscribes; ${m.bounces} bounces; ${m.linkClicks} link clicks; ${m.signups} sign-ups.`;

  const lineage = hyps
    .map((h) => `${h.version}. **${h.icp.summary}** (${h.status})\n   Offer: ${h.offer}\n   Why: ${h.rationale}`)
    .join('\n');

  write(
    'README.md',
    `# ${test.slug}

Graduated from a Pivot market test on ${new Date().toISOString().slice(0, 10)}.

## The idea

${test.idea}

## Verdict

${test.verdict ? `**${test.verdict}**: ${test.verdict_reason ?? ''}` : 'No verdict yet. This test was graduated before it concluded.'}

## Evidence

${evidence}

## Sending identity

${
  sending
    ? `- **Mailbox:** ${sending.email}
- **Domain:** ${sending.domain}${sending.heldNow ? ' (still held by this test: no other test is given it)' : ` (let go ${sending.releasedAt?.slice(0, 10)})`}
- **Emails sent from it:** ${sending.sent ?? 0}`
    : 'This test never had a sending mailbox of its own.'
}

## Where the hypothesis stands

${
  current
    ? `- **Customer:** ${current.icp.summary}
- **Pain:** ${current.pain}
- **Offer:** ${current.offer}
- **Success would be:** ${current.success_criteria}
- **Kill if:** ${current.kill_criteria}`
    : 'No hypothesis was written.'
}

## How it got here

${lineage || 'No hypotheses.'}

## What is in this folder

- \`company.json\`: everything above as data, with per-variant numbers.
- \`cards/icp.md\`: the customer profile.
- \`research.md\`: what was read about the space, with sources. Guesses are marked.
${repos.length ? '- `foundation.md`: the open-source projects it is or could be built on, what their licences require, and the command to fork each.\n' : ''}- \`site/index.html\`: the landing page, one self-contained file.
- \`outreach/variants.md\`: the pitches that were tried and how each did.
- \`learnings.md\`: what this test taught.
- \`private/\`: contacts, replies and sign-ups. Personal data; git-ignored. Do not commit or share it.

## To make it a company

Each step costs money or is public, so each is yours to take.

1. Buy a domain and deploy \`site/\` to it. The sign-up form posts back to Pivot, so either keep Pivot serving the page on that domain or point the form at your own endpoint.
2. ${sending ? `Keep sending from ${sending.domain}, the domain this test used (its reputation is this company's), or move to a mailbox on the company's own domain and warm it up first.` : 'Give it its own sending mailbox on that domain and warm it up before any outreach.'}
3. Hand \`cards/icp.md\`, \`outreach/\` and \`private/contacts.csv\` to a go-to-market engine.
4. Reply to the people in \`private/replies.md\` who said yes.
`,
  );

  write(
    'company.json',
    JSON.stringify(
      {
        graduatedAt: new Date().toISOString(),
        test: { id: test.id, slug: test.slug, idea: test.idea, verdict: test.verdict, verdictReason: test.verdict_reason, cycles: test.cycle, spentUsd: test.spent_usd },
        hypotheses: hyps,
        sendingIdentity: sending
          ? { email: sending.email, domain: sending.domain, status: sending.status, heldNow: sending.heldNow, assignedAt: sending.assignedAt, releasedAt: sending.releasedAt, sent: sending.sent }
          : null,
        repos: repos.map((r) => ({ fullName: r.full_name, url: r.url, relation: r.relation, licence: r.license_spdx, licenceClass: r.license_class, stars: r.stars, reason: r.reason })),
        metrics: m,
        variants: variants.map(({ id, label, angle, subject, body, status }) => ({ id, label, angle, subject, body, status })),
        learnings: learnings.map(({ topic, text, evidence }) => ({ topic, text, evidence })),
      },
      null,
      2,
    ) + '\n',
  );

  if (current) {
    const i = current.icp;
    const list = (xs: string[]) => (xs.length ? xs.join(', ') : 'not specified');
    write(
      'cards/icp.md',
      `# Customer profile

${i.summary}

- **Titles:** ${list(i.titles)}
- **Seniority:** ${list(i.seniorities)}
- **Industries:** ${list(i.industries)}
- **Company size (employees):** ${list(i.companySizes.map((s) => s.replace(',', '-')))}
- **Locations:** ${list(i.locations)}
- **Keywords:** ${list(i.keywords)}

## Pain

${current.pain}

## Offer

${current.offer}

## Pitch angles

${current.angles.map((a) => `- **${a.name}:** ${a.pitch}`).join('\n')}
`,
    );
  }

  write(
    'research.md',
    `# Research\n\n` +
      (notes.length
        ? notes
            .map((n) => `- [${n.kind}] ${n.claim} ${n.confidence === 'sourced' && n.source_url ? `([${n.source_title || 'source'}](${n.source_url}))` : '(guess, no source)'}`)
            .join('\n')
        : 'No research notes.') +
      '\n',
  );

  if (repos.length) write('foundation.md', foundationDoc(repos));

  if (page) write('site/index.html', page.html);

  write(
    'outreach/variants.md',
    `# Outreach variants\n\n` +
      (m.byVariant.length
        ? variants
            .map((v) => {
              const vm = m.byVariant.find((x) => x.variantId === v.id);
              return `## ${v.label}: ${v.angle}\n\nSent ${vm?.sent ?? 0}, replies ${vm?.replies ?? 0} (${vm?.positive ?? 0} positive), link clicks ${vm?.linkClicks ?? 0}, sign-ups ${vm?.signups ?? 0}.\n\n**Subject:** ${v.subject}\n\n${v.body}\n`;
            })
            .join('\n')
        : 'No variants were drafted.\n'),
  );

  write(
    'learnings.md',
    `# Learnings\n\n` + (learnings.length ? learnings.map((l) => `- [${l.topic}] ${l.text}${l.evidence ? ` Evidence: ${l.evidence}` : ''}`).join('\n') : 'None recorded.') + '\n',
  );

  // Personal data. Kept apart and ignored by git from the first commit.
  write('.gitignore', 'private/\n');
  write(
    'private/contacts.csv',
    csv(
      ['name', 'title', 'company', 'domain', 'email', 'linkedin_url', 'country', 'status'],
      prospects.map((p) => [p.name, p.title, p.company, p.domain, p.email, p.linkedin_url, p.country, p.status]),
    ),
  );
  const byId = new Map(prospects.map((p) => [p.id, p]));
  write(
    'private/replies.md',
    `# Replies\n\n` +
      (replies.length
        ? replies
            .map((r) => {
              const p = r.prospect_id ? byId.get(r.prospect_id) : undefined;
              return `## ${p?.name ?? 'Unknown'}${p?.company ? `, ${p.company}` : ''} (${r.classification ?? 'unclassified'}, ${r.created_at.slice(0, 10)})\n\n${r.body}\n`;
            })
            .join('\n')
        : 'No replies.\n'),
  );
  write(
    'private/signups.csv',
    csv(
      ['email', 'answer', 'at'],
      signups.map((e) => {
        let d: { email?: string; answer?: string } = {};
        try {
          d = JSON.parse(e.data_json ?? '{}');
        } catch {}
        return [d.email, d.answer, e.created_at];
      }),
    ),
  );

  return { dir, files };
}
