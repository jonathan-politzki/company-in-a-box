// Graduate a test into a standalone company workspace: a folder that can become its own repo, with the brief, the ICP,
// the research, the landing page as a deployable site, and the contacts kept in a private folder.
// Graduating only writes files. Buying a domain, deploying and sending are separate steps a person takes.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../core/config';
import { all, getTest, one, parseHypothesis } from '../../core/db';
import { testMetrics } from '../../market/metrics';
import { licenseRequirements } from '../../repos/license';
import { reposOfTest, type TestRepo } from '../../repos/store';
import { identityRecordOf } from '../../sending/senders';
import { parseFullName } from '../../tools/github';
import type { EventRow, HypothesisRow, Learning, Message, Page, Prospect, Repo, ResearchNote, Variant } from '../../core/types';

const csvCell = (v: unknown) => {
  let s = v == null ? '' : String(v);
  // Stop spreadsheet apps from running a cell as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
const oneLine = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();
/** A markdown list, or what to say when there is nothing in it. */
const bullets = <T>(xs: T[], line: (x: T) => string, none: string, sep = '\n') => (xs.length ? xs.map(line).join(sep) : none);

/** foundation.md: the open-source projects this company is, or could be, built on. It prints the command that would fork each; nothing here runs it. */
export function foundationDoc(repos: TestRepo[]): string {
  const section = (r: TestRepo): string => {
    // The name is checked before it is printed as part of a command.
    const name = parseFullName(r.full_name);
    const fork =
      r.license_class === 'none'
        ? 'Do not fork or build on this project: it has no licence.'
        : `${r.license_class === 'restricted' ? 'Have a person confirm the licence allows what you intend before you build on it. Then, to fork it:' : 'To fork it into your own account and clone it:'}

\`\`\`sh
gh repo fork ${name} --clone
\`\`\``;
    return `## ${name}

- **Role:** ${r.relation === 'subject' ? 'the project this company sells a hosted, managed or supported version of' : 'a project the product could be built on'}
- **Repository:** ${r.url}
- **What it is:** ${oneLine(r.description) || 'No description on GitHub.'}
- **Stars:** ${r.stars} (read ${r.fetched_at.slice(0, 10)})
- **Licence:** ${r.license_spdx ?? 'none'} (${r.license_class})
- **What the licence requires:** ${licenseRequirements(r.license_spdx)}${r.reason && r.relation === 'foundation' ? `\n- **Why it fits:** ${oneLine(r.reason)}` : ''}

${fork}
`;
  };
  return `# Foundation

The open-source projects this company is built on, or could be. Company in a Box only read them; it did not fork, clone or change anything. The commands below are for you to run.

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

  const rows = <T>(table: string, where: string, order = 'created_at') => all<T>(`SELECT * FROM ${table} WHERE test_id = ?${where} ORDER BY ${order}`, test.id);
  const hyps = (await rows<HypothesisRow>('hypotheses', '', 'version')).map(parseHypothesis);
  const current = hyps.find((h) => h.status === 'active') ?? hyps.at(-1) ?? null;
  const notes = await rows<ResearchNote>('research_notes', '', 'kind, created_at');
  const page = await one<Page>("SELECT * FROM pages WHERE test_id = ? AND status != 'retired' ORDER BY created_at DESC LIMIT 1", test.id);
  const variants = await rows<Variant>('variants', '', 'created_at, label');
  const learnings = await rows<Learning>('learnings', '');
  const prospects = await rows<Prospect>('prospects', '');
  const replies = await rows<Message>('messages', " AND direction = 'in'");
  const signups = await rows<EventRow>('events', " AND kind = 'signup'");
  const m = await testMetrics(test.id);
  const repos = await reposOfTest(test.id);
  // The mailbox and domain it sent from: the company's own sending identity, kept with it.
  const sending = await identityRecordOf(test.id);
  // A repo test whose study never ran still names its project.
  if (test.repo_id && !repos.some((r) => r.id === test.repo_id && r.relation === 'subject')) {
    const subject = await one<Repo>('SELECT * FROM repos WHERE id = ?', test.repo_id);
    if (subject) repos.unshift({ ...subject, relation: 'subject', reason: null });
  }

  const files: string[] = [];
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
    files.push(rel);
  };

  const evidence =
    m.sent === 0
      ? 'No emails have been sent for this test, so there is no market evidence yet.'
      : `${m.sent} emails sent; ${m.replies} replies from people (${m.positive} positive, ${m.neutral} neutral, ${m.negative} negative); ` +
        `${m.unsubscribes} unsubscribes; ${m.bounces} bounces; ${m.linkClicks} link clicks; ${m.signups} sign-ups.`;
  const lineage = bullets(hyps, (h) => `${h.version}. **${h.icp.summary}** (${h.status})\n   Offer: ${h.offer}\n   Why: ${h.rationale}`, 'No hypotheses.');
  const identity = sending
    ? `- **Mailbox:** ${sending.email}
- **Domain:** ${sending.domain}${sending.heldNow ? ' (still held by this test: no other test is given it)' : ` (let go ${sending.releasedAt?.slice(0, 10)})`}
- **Emails sent from it:** ${sending.sent ?? 0}`
    : 'This test never had a sending mailbox of its own.';
  const standing = current
    ? `- **Customer:** ${current.icp.summary}
- **Pain:** ${current.pain}
- **Offer:** ${current.offer}
- **Success would be:** ${current.success_criteria}
- **Kill if:** ${current.kill_criteria}`
    : 'No hypothesis was written.';

  write(
    'README.md',
    `# ${test.slug}

Graduated from a Company in a Box market test on ${new Date().toISOString().slice(0, 10)}.

## The idea

${test.idea}

## Verdict

${test.verdict ? `**${test.verdict}**: ${test.verdict_reason ?? ''}` : 'No verdict yet. This test was graduated before it concluded.'}

## Evidence

${evidence}

## Sending identity

${identity}

## Where the hypothesis stands

${standing}

## How it got here

${lineage}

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

1. Buy a domain and deploy \`site/\` to it. The sign-up form posts back to Company in a Box, so either keep Company in a Box serving the page on that domain or point the form at your own endpoint.
2. ${sending ? `Keep sending from ${sending.domain}, the domain this test used (its reputation is this company's), or move to a mailbox on the company's own domain and warm it up first.` : 'Give it its own sending mailbox on that domain and warm it up before any outreach.'}
3. Hand \`cards/icp.md\`, \`outreach/\` and \`private/contacts.csv\` to a go-to-market engine.
4. Reply to the people in \`private/replies.md\` who said yes.
`,
  );

  const company = {
    graduatedAt: new Date().toISOString(),
    test: { id: test.id, slug: test.slug, idea: test.idea, verdict: test.verdict, verdictReason: test.verdict_reason, cycles: test.cycle, spentUsd: test.spent_usd },
    hypotheses: hyps,
    sendingIdentity: sending,
    repos: repos.map((r) => ({ fullName: r.full_name, url: r.url, relation: r.relation, licence: r.license_spdx, licenceClass: r.license_class, stars: r.stars, reason: r.reason })),
    metrics: m,
    variants: variants.map(({ id, label, angle, subject, body, status }) => ({ id, label, angle, subject, body, status })),
    learnings: learnings.map(({ topic, text, evidence }) => ({ topic, text, evidence })),
  };
  write('company.json', JSON.stringify(company, null, 2) + '\n');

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

  const sourced = (n: ResearchNote) => (n.confidence === 'sourced' && n.source_url ? `([${n.source_title || 'source'}](${n.source_url}))` : '(guess, no source)');
  write('research.md', `# Research\n\n${bullets(notes, (n) => `- [${n.kind}] ${n.claim} ${sourced(n)}`, 'No research notes.')}\n`);
  if (repos.length) write('foundation.md', foundationDoc(repos));
  if (page) write('site/index.html', page.html);

  const variantDoc = (v: Variant) => {
    const vm = m.byVariant.find((x) => x.variantId === v.id);
    const numbers = `Sent ${vm?.sent ?? 0}, replies ${vm?.replies ?? 0} (${vm?.positive ?? 0} positive), link clicks ${vm?.linkClicks ?? 0}, sign-ups ${vm?.signups ?? 0}.`;
    return `## ${v.label}: ${v.angle}\n\n${numbers}\n\n**Subject:** ${v.subject}\n\n${v.body}\n`;
  };
  // The variants are listed only once the metrics count any.
  write('outreach/variants.md', `# Outreach variants\n\n${m.byVariant.length ? variants.map(variantDoc).join('\n') : 'No variants were drafted.\n'}`);
  write('learnings.md', `# Learnings\n\n${bullets(learnings, (l) => `- [${l.topic}] ${l.text}${l.evidence ? ` Evidence: ${l.evidence}` : ''}`, 'None recorded.')}\n`);

  // Personal data. Kept apart and ignored by git from the first commit.
  write('.gitignore', 'private/\n');
  const contactCols = ['name', 'title', 'company', 'domain', 'email', 'linkedin_url', 'country', 'status'] as const;
  write('private/contacts.csv', csv([...contactCols], prospects.map((p) => contactCols.map((c) => p[c]))));
  const byId = new Map(prospects.map((p) => [p.id, p]));
  const reply = (r: Message) => {
    const p = r.prospect_id ? byId.get(r.prospect_id) : undefined;
    return `## ${p?.name ?? 'Unknown'}${p?.company ? `, ${p.company}` : ''} (${r.classification ?? 'unclassified'}, ${r.created_at.slice(0, 10)})\n\n${r.body}\n`;
  };
  write('private/replies.md', `# Replies\n\n${bullets(replies, reply, 'No replies.\n')}`);
  const signup = (e: EventRow) => {
    let d: { email?: string; answer?: string } = {};
    try {
      d = JSON.parse(e.data_json ?? '{}');
    } catch {}
    return [d.email, d.answer, e.created_at];
  };
  write('private/signups.csv', csv(['email', 'answer', 'at'], signups.map(signup)));

  return { dir, files };
}
