// Draft the outreach and hold it for a decision.
//   1. Make sure the active hypothesis has its variants, one per pitch angle.
//      A rejected batch is redrafted with the person's note.
//   2. Pick a batch of prospects, reveal their work emails, drop anyone the
//      contact guards refuse.
//   3. Write one held message per prospect, fully rendered, and file the
//      approval for exactly those messages, in one transaction.
//   4. Ask the approval policy (src/policy.ts). Unless the owner switched
//      earned approval on and this class of batch has earned it, the batch
//      waits for a person. Nothing is sent here.
//
// Who is writing. The sender profile (src/sender.ts) holds the only facts an
// email may state about the sender. The model is given those facts and nothing
// else about the sender; every draft is then checked twice, in code and by a
// second model reading, for any claim about the sender that is not one of
// them. A draft that fails is sent back once; if it fails again the test is
// paused for a person. A discovery test (tests.kind = 'discovery') asks a
// question instead of pitching: its emails come from the discovery-outreach
// playbook, carry no link, must use a profile fact word for word, and are not
// written at all until the owner has entered a profile.
//
// Safe to run again after a failure or a crash at any line:
//   - variants are written once: a second attempt finds them, and the write
//     itself re-checks under a lock;
//   - a reveal goes through the effects ledger under the provider's id for
//     the person, so a credit is spent on a person at most once, in any test;
//   - the database allows one waiting or sent email per prospect per test, and
//     the insert leaves an existing one alone;
//   - the held emails and their approval commit together, so there is never a
//     batch without an approval or two approvals for one batch.

import { z } from 'zod';
import { all, count, insert, insertIfAbsent, newId, now, one, run, tx, update } from '../db';
import { effect } from '../effects';
import { latestApproval, requestApproval } from '../gate';
import {
  OPT_OUT,
  SUPPRESSED_PROBLEM,
  isUnitedStates,
  messageProblems,
  normEmail,
  outboundSettings,
  postalAddressProblem,
  prospectProblems,
  sendingReady,
  type OutboundSettings,
} from '../guards';
import { trackedUrl } from '../links';
import { generateJson as defaultGenerateJson } from '../llm';
import { log } from '../log';
import { batchClass, considerAutoApproval, type BatchPayload } from '../policy';
import { factsUsed, getSenderProfile, unsupportedSenderClaims, type SenderProfile } from '../sender';
import { senderForTest, senderLine, type SenderResolution } from '../senders';
import { APOLLO_NO_KEY, apolloCreditUsd, type ApolloClient, type RevealedPerson } from '../tools/apollo';
import { isPeopleAuthError, people as defaultPeople, type PeopleSource } from '../tools/people';
import type { Approval, Hypothesis, Message, Page, Prospect, StageContext, StageFn, StageResult, Test, Variant } from '../types';

/** What outreach needs of the people source: whether it can run, and one person's work email. */
export type EmailRevealer = Pick<PeopleSource, 'notReady' | 'revealEmail'>;

export interface OutreachDeps {
  /** Where work emails come from (src/tools/people.ts), whichever provider is configured. */
  people: EmailRevealer;
  /** The sender profile of a workspace, or null when the owner has not entered one. */
  senderProfile: (workspaceId: string) => Promise<SenderProfile | null>;
  generateJson: typeof defaultGenerateJson;
  now: () => Date;
  settings: Partial<OutboundSettings>;
  /** Asked once a batch is filed. The default is the earned-approval policy, which is off unless the owner switched it on. */
  autoApprove: (approvalId: string) => Promise<{ approved: boolean; reason: string }>;
  /**
   * The mailbox the batch would go from (src/senders.ts). The default gives the test its own mailbox
   * when sending is live and it has none yet; in a dry run it only reports what the test holds.
   */
  sender: (test: Test, s: OutboundSettings) => Promise<SenderResolution>;
}

const defaults: OutreachDeps = {
  // Looked up at call time: the people source is chosen by configuration.
  people: { notReady: () => defaultPeople.notReady(), revealEmail: (ctx, p) => defaultPeople.revealEmail(ctx, p) },
  senderProfile: (workspaceId) => getSenderProfile(workspaceId),
  generateJson: defaultGenerateJson,
  now: () => new Date(),
  settings: {},
  autoApprove: (id) => considerAutoApproval(id),
  sender: (test, s) => senderForTest(test, s, { assign: s.sendMode === 'instantly' }),
};

/** Opens the summary of a batch that has no mailbox to go from. It must not be missed. */
export const NO_MAILBOX_LINE = 'NO SENDING MAILBOX:';

/** The playbook that writes a kind of test's emails. Also names the class of its batches for the approval policy. */
export const outreachPlaybook = (kind: Test['kind']): 'outreach' | 'discovery-outreach' => (kind === 'discovery' ? 'discovery-outreach' : 'outreach');

export const NO_SENDER_PROFILE =
  'A discovery email says who is writing, and may only say what you have entered about yourself. No sender profile with at least one fact is set. ' +
  'Run `pivot sender set` to enter your name, role, company and one or more true facts about your background, then resume this test.';

/** The words the model is asked to stay under; the guard refuses above MAX_WORDS in guards.ts. */
const WORD_TARGET = 90;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NO_ADDRESS = '(postal address not set: this email cannot be sent)';

export interface EmailValues {
  first_name: string;
  company: string;
  link: string;
}

/** Fills {{first_name}}, {{company}} and {{link}}. A tag with no value is left in place, so the guards refuse the email. */
export function fill(text: string, values: Partial<EmailValues>): string {
  return String(text).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k: string) => {
    const v = (values as Record<string, string | undefined>)[k.toLowerCase()];
    return v !== undefined && v !== '' ? v : m;
  });
}

/** The tracked link for a message, on the public address in the settings (config's unless a test says otherwise). */
export function linkFor(messageId: string, over: Partial<OutboundSettings> = {}): string {
  return trackedUrl(messageId, outboundSettings(over).publicBaseUrl.replace(/\/$/, ''));
}

/** What goes under every email: who it is from, the way out, and the postal address. */
export function footer(over: Partial<OutboundSettings> = {}): string {
  const s = outboundSettings(over);
  const address = postalAddressProblem(s.postalAddress) ? NO_ADDRESS : s.postalAddress.trim();
  return [s.senderName.trim(), `${OPT_OUT}\n${address}`].filter(Boolean).join('\n\n');
}

/** A variant's template turned into the email one person gets. */
export function renderEmail(
  variant: Pick<Variant, 'subject' | 'body'>,
  values: Partial<EmailValues>,
  over: Partial<OutboundSettings> = {},
): { subject: string; body: string } {
  return {
    subject: fill(variant.subject, values).replace(/\s+/g, ' ').trim(),
    body: `${fill(variant.body, values).trim()}\n\n${footer(over)}`,
  };
}

const DraftSchema = z.object({
  variants: z.array(z.object({ angle: z.string(), subject: z.string().min(1), body: z.string().min(1) })).min(1).max(3),
});
type Draft = { angle: string; subject: string; body: string };

const clean = (s: string) => s.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/** The most profile facts one email may carry: it is a short note, not a biography. */
const MAX_FACTS_PER_EMAIL = 2;

/**
 * The code half of the sender rule, for one draft. Every problem named here
 * is about what the email says of its sender, so two failures pause the test.
 *   - a sentence that claims something about the sender's background and is
 *     not a profile fact word for word;
 *   - for a discovery email, which must say who is writing: no profile fact
 *     used as written, or more than two.
 */
export function senderProblems(d: Pick<Draft, 'subject' | 'body'>, profile: SenderProfile | null, kind: Test['kind']): string[] {
  const text = `${d.subject}\n${d.body}`;
  const out = unsupportedSenderClaims(text, profile).map((c) => `it says something about the sender that is not one of the sender's facts as written: "${c}"`);
  if (kind === 'discovery') {
    const used = factsUsed(d.body, profile).length;
    if (!used) out.push('it must include one of the sender\'s facts exactly as written, word for word');
    if (used > MAX_FACTS_PER_EMAIL) out.push(`it uses ${used} of the sender's facts; use one or two`);
  }
  return out;
}

const ClaimCheckSchema = z.object({
  results: z.array(z.object({ variant: z.number().int(), unsupported_claims: z.array(z.string()) })),
});

/**
 * The model half of the sender rule: a second, fast reading of the drafts
 * against the facts, by a model that did not write them. Returns the problems
 * it found, per variant. A variant it gave no answer for counts as a problem:
 * an email nobody checked is not sent.
 */
async function claimCheck(ctx: StageContext, drafts: Draft[], profile: SenderProfile | null, s: OutboundSettings, kind: Test['kind'], generate: typeof defaultGenerateJson): Promise<string[]> {
  const out = await generate({
    ctx,
    playbook: 'sender-check',
    model: 'fast',
    maxTokens: 800,
    schema: ClaimCheckSchema,
    input: {
      kind_of_email: kind === 'discovery' ? 'discovery: asks people in a role what their problems are; nothing is offered' : 'idea test: asks whether a problem an idea is about is real',
      sender: { name: profile?.name || s.senderName || null, role: profile?.role ?? null, company: profile?.company || s.senderCompany || null },
      sender_facts: profile?.facts ?? [],
      emails: drafts.map((d, i) => ({ variant: i + 1, subject: d.subject, body: d.body })),
    },
  });
  const problems: string[] = [];
  drafts.forEach((d, i) => {
    const res = out.results.filter((r) => r.variant === i + 1);
    if (!res.length) return void problems.push(`variant ${i + 1} (${d.angle}): the check of what it says about the sender returned nothing for it`);
    for (const claim of res.flatMap((r) => r.unsupported_claims).map((c) => c.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 4)) {
      problems.push(`variant ${i + 1} (${d.angle}): it says something about the sender that is not one of the sender's facts: "${claim.slice(0, 160)}"`);
    }
  });
  return problems;
}

/** Problems with a drafted template, checked by rendering it for a made-up person. */
export function draftProblems(d: Draft, hasPage: boolean, over: Partial<OutboundSettings> = {}): string[] {
  const s = outboundSettings(over);
  const out: string[] = [];
  const text = `${d.subject}\n${d.body}`;
  const usesLink = /\{\{\s*link\s*\}\}/i.test(text);
  if (hasPage && !/\{\{\s*link\s*\}\}/i.test(d.body)) out.push('there is a landing page, so the body must include {{link}} once');
  if (!hasPage && usesLink) out.push('there is no landing page, so {{link}} must not be used');
  if (/\{\{\s*link\s*\}\}/i.test(d.subject)) out.push('the subject must not contain {{link}}');
  if (d.body.includes(OPT_OUT) || /unsubscribe/i.test(d.body)) out.push('do not write an opt-out line or a sign-off: they are added for you');
  const sample = renderEmail(d, { first_name: 'Alex', company: 'Acme', link: `${s.publicBaseUrl}/r/sample` }, s);
  out.push(...messageProblems(sample, s, { draft: true }));
  return out;
}

/**
 * Reveal one person's work email, at most once ever. The ledger key is the
 * person's Apollo id: a retry, or another test that finds the same person,
 * gets the recorded answer and spends nothing. Not repeatable: a blind second
 * call could spend a second credit, so an unknown outcome stops the test for a
 * person (the UncertainEffectError is left to reach the engine).
 */
export async function revealOne(ctx: StageContext, apollo: ApolloClient, p: Prospect): Promise<{ person: RevealedPerson | null; creditsUsed: number; fresh: boolean }> {
  let fresh = false;
  const res = await effect<{ person: RevealedPerson | null; creditsUsed: number }>(
    {
      key: `apollo.reveal:${p.source_id}`,
      kind: 'apollo.reveal',
      provider: 'apollo',
      testId: ctx.test.id,
      runId: ctx.runId,
      request: { personId: p.source_id },
      repeatable: false,
      cost: (r) => r.creditsUsed * apolloCreditUsd(),
    },
    async () => {
      fresh = true;
      const r = await apollo.reveal([{ id: p.source_id!, firstName: p.first_name, company: p.company, domain: p.domain }]);
      return { person: r.people.find((x) => x.id === p.source_id) ?? r.people[0] ?? null, creditsUsed: r.creditsUsed };
    },
  );
  if (fresh) {
    log.info('apollo reveal', { test: ctx.test.id, credits: res.creditsUsed, verified: !!res.person?.email });
    const usd = res.creditsUsed * apolloCreditUsd();
    if (usd > 0) await ctx.addCost(usd, `Apollo reveal, ${res.creditsUsed} credit${res.creditsUsed === 1 ? '' : 's'}`);
  }
  return { ...res, fresh };
}

/**
 * An Apollo client as the people source outreach asks. For callers that hand
 * outreach an Apollo client directly (`makeOutreach({ apollo })`): the shared
 * test kit does. The configured path is `people` in src/tools/people.ts.
 */
export function apolloRevealer(apollo: ApolloClient): EmailRevealer {
  return {
    notReady: () => (apollo.configured ? null : APOLLO_NO_KEY),
    async revealEmail(ctx, p) {
      if (p.source !== 'apollo' || !p.source_id) return { email: null, country: null };
      const { person } = await revealOne(ctx, apollo, p);
      return { email: person?.email ?? null, country: person?.country ?? null };
    },
  };
}

export function makeOutreach(over: Partial<OutreachDeps> & { /** An Apollo client to reveal with, in place of `people`. */ apollo?: ApolloClient } = {}): StageFn {
  const { apollo: legacyApollo, ...rest } = over;
  const deps: OutreachDeps = { ...defaults, ...rest, ...(legacyApollo && !rest.people ? { people: apolloRevealer(legacyApollo) } : {}) };

  return async (ctx) => {
    const { test, hypothesis } = ctx;
    if (!hypothesis) throw new Error('There is no active hypothesis to write outreach for');
    const s = outboundSettings(deps.settings);
    const ws = test.workspace_id;
    const discovery = test.kind === 'discovery';
    const playbook = outreachPlaybook(test.kind);

    /** A batch is filed: ask the policy, and say where the test goes next. */
    const afterFiling = async (approval: Approval, lead: string): Promise<StageResult> => {
      let decision: { approved: boolean; reason: string };
      try {
        decision = await deps.autoApprove(approval.id);
      } catch (err) {
        // The policy never stands in the way of a person: if it cannot decide, the batch is simply held.
        decision = { approved: false, reason: `the approval policy failed (${err instanceof Error ? err.message : String(err)})` };
        ctx.log(`Held for a person: ${decision.reason}`);
      }
      if (decision.approved) {
        ctx.log(`Approved without a person: ${decision.reason}`);
        return { next: 'send', summary: `${lead} The batch was approved by policy, not by a person: ${decision.reason}` };
      }
      return { next: 'awaiting_approval', summary: `${lead} Held for your approval.` };
    };

    const last = await latestApproval(test.id, 'send_batch');
    if (last?.status === 'pending') return afterFiling(last, 'A batch is already waiting.');
    if (last?.status === 'approved') {
      // The batch was approved while this stage had not yet handed over (a crash right after filing, or a quick decision).
      const { messageIds } = JSON.parse(last.payload_json) as BatchPayload;
      const waiting = messageIds.length
        ? await count(`SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND status = 'held' AND id IN (${messageIds.map(() => '?').join(', ')})`, test.id, ...messageIds)
        : 0;
      if (waiting) return { next: 'send', summary: `The batch of ${waiting} emails was already approved; it goes to sending.` };
    }

    // Prospects queued for a batch that never went (rejected, failed, or a dry run) are free again.
    await run(
      `UPDATE prospects SET status = 'found' WHERE test_id = ? AND status = 'queued' AND NOT EXISTS (
         SELECT 1 FROM messages m WHERE m.test_id = prospects.test_id AND m.prospect_id = prospects.id AND m.direction = 'out' AND m.status IN ('held', 'sent'))`,
      test.id,
    );

    // Who is writing. A discovery email cannot be written without it; nothing is drafted and no credit is spent until it is set.
    const profile = await deps.senderProfile(ws);
    if (discovery && !profile?.facts.length) {
      return { next: 'outreach', summary: 'No email was drafted: there is no sender profile, and a discovery email must say truthfully who is writing.', pause: NO_SENDER_PROFILE };
    }

    // A discovery test asks; it has nothing to show, so it never links to a page.
    const page = discovery
      ? null
      : ((await one<Page>(
          "SELECT * FROM pages WHERE test_id = ? AND hypothesis_id = ? AND status != 'retired' ORDER BY created_at DESC, id DESC LIMIT 1",
          test.id,
          hypothesis.id,
        )) ?? null);

    // ---- 1. variants ----
    let rejection: { note: string | null; drafts: Variant[] } | null = null;
    if (last?.status === 'rejected') {
      const { variantIds } = JSON.parse(last.payload_json) as BatchPayload;
      const rejected = variantIds.length ? await all<Variant>(`SELECT * FROM variants WHERE id IN (${variantIds.map(() => '?').join(', ')}) ORDER BY created_at, label`, ...variantIds) : [];
      for (const v of rejected) if (v.status !== 'retired') await update('variants', v.id, { status: 'retired' });
      rejection = { note: last.note?.trim() || null, drafts: rejected };
      ctx.log(`The last batch was rejected${rejection.note ? ` with the note: ${rejection.note}` : ' without a note'}. ${rejected.length} variants are retired.`);
    }

    const activeVariants = () =>
      all<Variant>("SELECT * FROM variants WHERE test_id = ? AND hypothesis_id = ? AND status != 'retired' ORDER BY created_at, label", test.id, hypothesis.id);

    let variants = await activeVariants();
    // A variant written to link to a page that is no longer there cannot be rendered: write new ones.
    if (!page && variants.some((v) => /\{\{\s*link\s*\}\}/i.test(v.body))) {
      for (const v of variants) await update('variants', v.id, { status: 'retired' });
      ctx.log('The variants link to a landing page that no longer exists; they were retired and are written again.');
      variants = [];
    }
    // Variants written under a profile that has since changed (a fact withdrawn or reworded) no longer pass: write new ones.
    if (variants.some((v) => senderProblems(v, profile, test.kind).length)) {
      for (const v of variants) await update('variants', v.id, { status: 'retired' });
      ctx.log("The variants say something about the sender that is not in the sender profile as it stands; they were retired and are written again.");
      variants = [];
    }
    let drafted = 0;
    if (!variants.length) {
      const res = await draftVariants(ctx, hypothesis, !!page, rejection, s, deps, profile);
      if ('refused' in res) {
        return {
          next: 'outreach',
          summary: 'No email was held: the drafts said things about the sender that are not in the sender profile, twice.',
          pause:
            `Outreach was stopped before anything was held. Two drafts in a row said something about the sender that is not one of the facts in the sender profile: ${res.refused.join('; ')}. ` +
            'Nothing was written to anyone. Check the sender profile (`pivot sender show`), add the fact if it is true, then resume to draft again.',
        };
      }
      const drafts = res.drafts;
      const written = await tx(async () => {
        // One writer at a time per test, and a second look once inside: an attempt that
        // lost its lease and this one can never both write a set.
        await one('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', `pivot.outreach:${test.id}`);
        if ((await activeVariants()).length) return false;
        const taken = await count('SELECT COUNT(*)::int AS n FROM variants WHERE test_id = ?', test.id);
        const createdAt = now();
        for (const [i, d] of drafts.entries()) {
          await insert<Variant>('variants', {
            id: newId('v'),
            test_id: test.id,
            hypothesis_id: hypothesis.id,
            label: LETTERS[taken + i] ?? `V${taken + i + 1}`,
            angle: d.angle,
            subject: d.subject,
            body: d.body,
            status: 'draft',
            created_at: createdAt,
          });
        }
        return true;
      });
      variants = await activeVariants();
      if (written) {
        drafted = variants.length;
        ctx.log(`Drafted ${drafted} variants: ${variants.map((v) => `${v.label} "${v.subject}"`).join(', ')}`);
      }
    }

    // ---- 2. prospects ----
    const want = Math.max(0, Math.min(s.batchSize, s.dailySendCap));
    const chosen: Prospect[] = [];
    const chosenEmails = new Set<string>();
    const dropped = new Map<string, number>();
    const drop = async (p: Prospect, reason: string) => {
      // "suppressed" is for people who asked not to be contacted; anything else a guard refuses is "dropped".
      await update('prospects', p.id, { status: reason === SUPPRESSED_PROBLEM ? 'suppressed' : 'dropped' });
      const short = reason.replace(/\s*\(.*$/, '');
      dropped.set(short, (dropped.get(short) ?? 0) + 1);
    };
    let revealed = 0;

    try {
      for (let round = 0; round < 4 && chosen.length < want; round++) {
        // Reveal only what the batch still needs.
        // People already chosen in this run keep the status "found" until the batch is written, so they are left out by id.
        const candidates = await all<Prospect>(
          `SELECT * FROM prospects WHERE test_id = ? AND hypothesis_id = ? AND status = 'found'
             ${chosen.length ? `AND id NOT IN (${chosen.map(() => '?').join(', ')})` : ''} ORDER BY created_at, id LIMIT ?`,
          test.id,
          hypothesis.id,
          ...chosen.map((c) => c.id),
          want - chosen.length,
        );
        if (!candidates.length) break;

        for (const before of candidates) {
          // Refuse on country before spending a credit on someone who cannot be written to.
          if (!isUnitedStates(before.country)) {
            await drop(before, before.country ? 'outside the United States' : 'country unknown');
            continue;
          }

          let p = before;
          if (!p.email && p.source_id) {
            const notReady = deps.people.notReady();
            if (notReady) return { next: 'outreach', summary: 'No emails were revealed: the people source is not ready.', pause: notReady };
            // Spends provider credits. The people source keeps the ledger (one reveal per person, ever) and records the cost.
            const r = await deps.people.revealEmail(ctx, p);
            if (r.email) revealed++;
            // No verified work email stays null, and the guards below drop the person.
            await update('prospects', p.id, { email: r.email, country: r.country ?? p.country });
            p = (await one<Prospect>('SELECT * FROM prospects WHERE id = ?', p.id))!;
          }

          const problems = await prospectProblems(p, { now: deps.now(), workspaceId: ws });
          if (!p.first_name?.trim()) problems.push('no first name');
          if (p.email && chosenEmails.has(normEmail(p.email))) problems.push('the same address twice in one batch');
          if (problems.length) {
            await drop(p, problems.includes(SUPPRESSED_PROBLEM) ? SUPPRESSED_PROBLEM : problems[0]);
            continue;
          }
          chosenEmails.add(normEmail(p.email));
          chosen.push(p);
        }
      }
    } catch (err) {
      // A provider refused its key, or none can look this person up: a setting for a person to fix, not something to try again.
      if (!isPeopleAuthError(err)) throw err; // an UncertainEffectError goes to the engine untouched
      return { next: 'outreach', summary: 'No emails were revealed: the people source refused the API key.', pause: err.message };
    }
    if (revealed) ctx.log(`Work emails revealed for this batch: ${revealed}`);
    if (dropped.size) ctx.log(`Dropped: ${[...dropped].map(([why, n]) => `${n} ${why}`).join('; ')}`);

    // ---- 3. held messages ----
    const createdAt = now();
    const rows: Message[] = [];
    for (const [i, p] of chosen.entries()) {
      const variant = variants[i % variants.length];
      const id = newId('m');
      const email = renderEmail(variant, { first_name: p.first_name!.trim(), company: (p.company ?? '').trim(), link: page ? linkFor(id, s) : '' }, s);
      const problems = messageProblems(email, s, { draft: true });
      if (problems.length) {
        await drop(p, `email could not be written cleanly: ${problems[0]}`);
        continue;
      }
      rows.push({
        id,
        test_id: test.id,
        variant_id: variant.id,
        prospect_id: p.id,
        direction: 'out',
        channel: 'email',
        subject: email.subject,
        body: email.body,
        status: 'held',
        classification: null,
        external_id: null,
        error: null,
        sent_at: null,
        created_at: createdAt,
      });
    }

    const whyNone = () => (dropped.size ? ` Dropped: ${[...dropped].map(([w, n]) => `${n} ${w}`).join('; ')}.` : ' There were no prospects waiting.');
    if (!rows.length) {
      return {
        next: 'prospects',
        summary: `No prospect could be written to.${whyNone()}`,
        pause: `Outreach has nobody to write to for "${hypothesis.icp.summary}".${whyNone()} Resume to look for more prospects, or change the hypothesis.`,
      };
    }

    // ---- 4. the held emails and their approval, together or not at all ----
    // Where they would go from. Outside the transaction below: this may give the test its mailbox, in a transaction of its own.
    const from = await deps.sender(test, s);
    const sender = from.ok ? from.sender : null;
    const noMailbox = from.ok
      ? ''
      : `${NO_MAILBOX_LINE} ${from.reason} Approving this batch sends nothing until the test has a mailbox; the emails stay held.`;
    const ready = sendingReady(s);
    const mode =
      s.sendMode !== 'instantly'
        ? `Send mode: dry run. Approving records the batch and sends nothing.${sender ? ` It would go from ${senderLine(sender)}.` : ''}`
        : ready.length
          ? `Send mode: Instantly, but it is not ready and nothing will go until this is fixed: ${ready.join('; ')}.`
          : sender
            ? `Send mode: Instantly, from ${senderLine(sender)}. Approving sends these for real.`
            : 'Send mode: Instantly, but there is no mailbox to send from.';

    // The class is the playbook that wrote the emails: approval earned by idea tests never carries over to discovery.
    const policyClass = await batchClass(playbook);
    const filed = await tx(async () => {
      const kept: Message[] = [];
      for (const m of rows) {
        // At most one waiting or sent email per prospect per test (a unique index). An email that is already there is left alone.
        if (!(await insertIfAbsent('messages', m))) continue;
        await update('prospects', m.prospect_id!, { status: 'queued' });
        kept.push(m);
      }
      if (!kept.length) return null;
      const used = variants.filter((v) => kept.some((m) => m.variant_id === v.id));
      const titles = [...new Set(chosen.filter((p) => kept.some((m) => m.prospect_id === p.id)).map((p) => p.title?.trim()).filter(Boolean))].slice(0, 3);
      const summary = [
        noMailbox,
        `${kept.length} email${kept.length === 1 ? '' : 's'} to ${hypothesis.icp.summary}${titles.length ? ` (for example: ${titles.join('; ')})` : ''}.`,
        `Variants: ${used.map((v) => `${v.label} "${v.subject}" (${v.angle}, ${kept.filter((m) => m.variant_id === v.id).length})`).join('; ')}.`,
        discovery
          ? `Discovery: each asks one question and offers nothing. No link. What they say about the sender is taken word for word from the sender profile (${profile!.name}, ${profile!.role}).`
          : page
            ? `Each links to the landing page "${page.title}".`
            : 'No landing page link.',
        rejection ? `Redrafted after your rejection${rejection.note ? ` ("${rejection.note}")` : ''}.` : '',
        mode,
      ]
        .filter(Boolean)
        .join(' ');
      const payload: BatchPayload = { messageIds: kept.map((m) => m.id), variantIds: used.map((v) => v.id), pageId: page?.id ?? null, policyClass, sender };
      const approval = await requestApproval({ testId: test.id, kind: 'send_batch', summary, payload, workspaceId: ws });
      return { approval, kept, used };
    });

    if (!filed) {
      // Every one of these people already had an email waiting or sent: another attempt at this step got there first.
      const again = await latestApproval(test.id, 'send_batch');
      if (again?.status === 'pending') return afterFiling(again, 'A batch is already waiting.');
      return {
        next: 'prospects',
        summary: 'No new email was held: everyone chosen already has one waiting or sent in this test.',
      };
    }

    const lead =
      `${drafted ? `Drafted ${drafted} variants. ` : ''}${filed.kept.length} emails are held (${filed.used.map((v) => v.label).join(', ')}).${revealed ? ` ${revealed} work email${revealed === 1 ? '' : 's'} revealed.` : ''}` +
      (sender ? ` From ${senderLine(sender)}.` : ` ${NO_MAILBOX_LINE} nothing can go until the test has a mailbox of its own.`);
    if (!sender) ctx.log(`${NO_MAILBOX_LINE} ${from.ok ? '' : from.reason}`);
    return afterFiling(filed.approval, lead);
  };
}

/**
 * Write one variant per angle. Two attempts: a draft that fails a check is
 * sent back once with what was wrong. Returns the drafts, or `refused` with
 * the reasons when the second attempt still says something about the sender
 * that the profile does not (the stage pauses the test). Any other failure
 * after two attempts is thrown, as before.
 */
async function draftVariants(
  ctx: StageContext,
  hypothesis: Hypothesis,
  hasPage: boolean,
  rejection: { note: string | null; drafts: Variant[] } | null,
  s: OutboundSettings,
  deps: OutreachDeps,
  profile: SenderProfile | null,
): Promise<{ drafts: Draft[] } | { refused: string[] }> {
  const kind = ctx.test.kind;
  const discovery = kind === 'discovery';
  const angles = hypothesis.angles.slice(0, 3);
  if (!angles.length) throw new Error(discovery ? 'The discovery hypothesis has no questions to ask' : 'The hypothesis has no pitch angles to write variants for');

  // Everything the model is told about the sender. There is nothing else for it to draw on.
  const sender = profile ? { name: profile.name, role: profile.role, company: profile.company || null, facts: profile.facts } : null;
  const again = rejection
    ? {
        rejected: {
          what_happened: 'The owner rejected the previous drafts. Write new ones that fix what the note says.',
          owner_note: rejection.note ?? '(no note was left)',
          previous_drafts: rejection.drafts.map((v) => ({ angle: v.angle, subject: v.subject, body: v.body })),
        },
      }
    : {};

  let problems: string[] = [];
  let senderIssues: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const retry = problems.length || senderIssues.length ? { problems_with_your_last_attempt: [...problems, ...senderIssues] } : {};
    const out = await deps.generateJson({
      ctx,
      playbook: outreachPlaybook(kind),
      schema: DraftSchema,
      input: discovery
        ? {
            who_we_are_asking: hypothesis.icp.summary,
            segment_in_the_owners_words: ctx.test.idea,
            what_we_have: hypothesis.offer,
            questions: angles.map((a) => ({ name: a.name, question: a.pitch })),
            sender,
            word_limit: WORD_TARGET,
            ...again,
            ...retry,
          }
        : {
            idea: ctx.test.idea,
            icp: hypothesis.icp.summary,
            pain: hypothesis.pain,
            offer: hypothesis.offer,
            angles: angles.map((a) => ({ name: a.name, pitch: a.pitch })),
            sender_name: s.senderName || null,
            sender_company: s.senderCompany || null,
            ...(sender ? { sender } : {}),
            has_page: hasPage,
            word_limit: WORD_TARGET,
            ...again,
            ...retry,
          },
    });

    const drafts: Draft[] = out.variants.map((v, i) => ({ angle: angles[i]?.name ?? v.angle, subject: clean(v.subject), body: clean(v.body) }));
    problems = [];
    senderIssues = [];
    if (drafts.length !== angles.length) problems.push(`${drafts.length} variants were written for ${angles.length} ${discovery ? 'questions' : 'angles'}: write exactly one per ${discovery ? 'question' : 'angle'}, in order`);
    drafts.forEach((d, i) => {
      const at = `variant ${i + 1} (${d.angle})`;
      draftProblems(d, hasPage, s).forEach((p) => problems.push(`${at}: ${p}`));
      if (discovery && (d.body.match(/\?/g) ?? []).length !== 1) problems.push(`${at}: ask exactly one question (one question mark in the body)`);
      senderProblems(d, profile, kind).forEach((p) => senderIssues.push(`${at}: ${p}`));
    });
    // The second reading costs a model call, so it is made only for drafts that passed everything cheaper,
    // and only when there is a profile to hold them to (a discovery test always has one).
    if (!problems.length && !senderIssues.length && profile) senderIssues = await claimCheck(ctx, drafts, profile, s, kind, deps.generateJson);
    if (!problems.length && !senderIssues.length) return { drafts };
    ctx.log(`Draft attempt ${attempt} was refused: ${[...problems, ...senderIssues].join('; ')}`);
  }
  if (senderIssues.length) return { refused: senderIssues };
  throw new Error(`The outreach drafts did not pass the checks after two attempts: ${problems.join('; ')}`);
}

export const outreach = makeOutreach();
