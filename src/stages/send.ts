// Send the approved batch, or record a dry run. This is the only place an
// email leaves the building, so every check is made again here, whatever was
// checked when the batch was drafted:
//   - there is an approved send_batch approval for this test, or nothing happens
//   - every guard in guards.ts passes for every message, or that message fails
//   - the batch goes only from the test's own mailbox (src/senders.ts), or the
//     shared one when the owner allowed it; never from a protected domain, and
//     never from a mailbox other than the one the approval named
//   - a message goes only with a slot under the daily cap and under its
//     mailbox's own daily limit, both reserved atomically
//   - the stop switch (src/control.ts) is read again before every campaign
//     create, every add of leads and every activation; set, the stage stops
//     there with everything unsent still held
// In dry_run mode no outside call is made at all.
//
// Every action on Instantly goes through the effects ledger, so the stage can
// run again after a failure or a crash at any line and pick up where it was:
//
//   held, no external_id     not yet in a campaign. Guards run, a slot is reserved.
//   held, with external_id   its lead is confirmed in the campaign ("campaign/lead").
//                            It is committed: no guard can take it back, it only
//                            waits for the campaign to be switched on.
//   sent                     the campaign was switched on with the lead in it.
//
//   instantly.campaign.create:<test>:<variant>       not repeatable; looks the campaign up by its
//                                                     exact name first, so an attempt that was not
//                                                     confirmed is found instead of made twice
//   instantly.leads.add:<campaign>:<hash of the sorted message ids>
//                                                     not repeatable; adds only addresses the
//                                                     campaign does not hold yet
//   instantly.campaign.activate:<campaign>:<approval> repeatable: switching on twice sends nothing twice
//
// An action whose outcome is unknown throws UncertainEffectError. It is never
// caught here: the engine pauses the test and a person checks Instantly.

import { createHash } from 'node:crypto';
import { all, count, isSuppressed, one, run, tx, update } from '../db';
import { effect, isDefiniteFailure } from '../effects';
import { sendingStopped } from '../control';
import { approvedBatch } from '../gate';
import { messageProblems, normEmail, outboundSettings, prospectProblems, releaseSendSlot, reserveSendSlots, senderAddressProblem, sendingReady, type OutboundSettings } from '../guards';
import { log } from '../log';
import { senderForTest, senderLine, type SenderResolution } from '../senders';
import { InstantlyAuthError, instantly as defaultInstantly, type InstantlyCampaign, type InstantlyClient, type InstantlyLead } from '../tools/instantly';
import type { Message, Prospect, StageFn, StageResult, Test, Variant } from '../types';
import { linkFor, renderEmail } from './outreach';

export interface SendDeps {
  instantly: InstantlyClient;
  now: () => Date;
  settings: Partial<OutboundSettings>;
  /** The stop switch (src/control.ts): the reason all sending is stopped, or null. */
  stopped: () => Promise<string | null>;
  /** The mailbox this test sends from (src/senders.ts). The default gives it one if it has none and one is free. */
  sender: (test: Test, s: OutboundSettings) => Promise<SenderResolution>;
}

const defaults: SendDeps = {
  instantly: defaultInstantly,
  now: () => new Date(),
  settings: {},
  stopped: sendingStopped,
  sender: (test, s) => senderForTest(test, s, { assign: true }),
};

/**
 * The mailbox a variant's campaign was created to send from, as the ledger
 * recorded it: an identity id, or "shared". Null if it was never created. The
 * ledger keeps ids, never addresses.
 */
async function campaignMadeFrom(testId: string, variantId: string): Promise<string | null> {
  const row = await one<{ request_json: string | null }>("SELECT request_json FROM effects WHERE idempotency_key = ? AND status = 'done'", `instantly.campaign.create:${testId}:${variantId}`);
  if (!row) return null;
  let req: { sender?: unknown } | null = null;
  try {
    req = JSON.parse(row.request_json ?? 'null');
  } catch {
    req = null;
  }
  // Campaigns made before each test had its own mailbox all went from the shared one.
  return typeof req?.sender === 'string' ? req.sender : SHARED;
}
const SHARED = 'shared';

/** How long after sending the first look for replies happens. */
const FIRST_SIGNAL_HOURS = 3;

/** The variant as Instantly holds it: its own variables where ours were. */
const INSTANTLY_VALUES = { first_name: '{{firstName}}', company: '{{companyName}}', link: '{{pivot_link}}' };

/** What the ledger keeps about leads added to a campaign: ids only, no addresses. */
interface AddResult {
  campaignId: string;
  enrolled: { messageId: string; leadId: string | null }[];
  refused: string[];
}

interface Item {
  message: Message;
  prospect: Prospect;
  variant: Variant;
}

/** An error raised before anything was asked of the provider: a clean failure, safe to try again. */
const nothingHappened = (e: unknown): Error => Object.assign(e instanceof Error ? e : new Error(String(e)), { definite: true });

/** The campaign for a variant of a test. The name is exact and unique, so it can be found again. */
export const campaignName = (testSlug: string, variant: Pick<Variant, 'id' | 'label'>): string => `pivot ${testSlug} ${variant.label} ${variant.id}`;

const batchKey = (messageIds: string[]): string => createHash('sha256').update([...messageIds].sort().join(',')).digest('hex').slice(0, 16);

const nextUtcMidnight = (d: Date): string => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 5)).toISOString();

export function makeSend(over: Partial<SendDeps> = {}): StageFn {
  const deps = { ...defaults, ...over };

  return async (ctx) => {
    const { test } = ctx;
    const s = outboundSettings(deps.settings);
    const ws = test.workspace_id;

    const batch = await approvedBatch(test.id);
    if (!batch) throw new Error('Refusing to send: there is no approved send batch for this test');

    const ids = batch.payload.messageIds;
    const inBatch = async (): Promise<Message[]> => {
      if (!ids.length) return [];
      const rows = await all<Message>(`SELECT * FROM messages WHERE test_id = ? AND direction = 'out' AND id IN (${ids.map(() => '?').join(', ')})`, test.id, ...ids);
      const byId = new Map(rows.map((m) => [m.id, m]));
      return ids.map((id) => byId.get(id)).filter((m): m is Message => !!m);
    };

    const live = s.sendMode === 'instantly';
    const afterSend = (sent: number, extra = ''): StageResult => ({
      next: 'signal',
      summary: `${sent} email${sent === 1 ? '' : 's'} of this batch ${sent === 1 ? 'is' : 'are'} sent through Instantly.${extra}`,
      waitUntil: new Date(deps.now().getTime() + FIRST_SIGNAL_HOURS * 3_600_000).toISOString(),
    });
    const dryResult = (n: number): StageResult => ({
      next: 'learn',
      summary: `Dry run: ${n} emails were recorded and nothing was sent.`,
      pause:
        `This was a dry run: ${n} emails were drafted and recorded, and nothing was sent to anyone. ` +
        `To send for real, fix this in .env and resume: ${sendingReady(s).join('; ')}.`,
    });

    let messages = await inBatch();
    let held = messages.filter((m) => m.status === 'held');
    const sentBefore = messages.filter((m) => m.status === 'sent').length;

    if (!held.length) {
      // Everything in the batch is settled: a run that was interrupted after its last write ends up here.
      if (sentBefore) return afterSend(sentBefore);
      const dry = messages.filter((m) => m.status === 'dry_run').length;
      if (dry) return dryResult(dry);
      return { next: live ? 'signal' : 'learn', summary: 'The approved batch has no held emails left; nothing was sent.' };
    }

    const prospectOf = async (m: Message) => (m.prospect_id ? await one<Prospect>('SELECT * FROM prospects WHERE id = ?', m.prospect_id) : undefined);
    const variantOf = async (m: Message) => (m.variant_id ? await one<Variant>('SELECT * FROM variants WHERE id = ?', m.variant_id) : undefined);

    /** Every guard except the cap, which is a reservation, not a check. */
    const problemsFor = async (m: Message, isLive: boolean): Promise<{ problems: string[]; prospect?: Prospect; variant?: Variant }> => {
      const p = await prospectOf(m);
      const v = await variantOf(m);
      const out: string[] = [];
      if (!p) out.push('the prospect is missing');
      if (!v) out.push('the variant is missing');
      out.push(...messageProblems({ subject: m.subject, body: m.body }, s, { live: isLive }));
      if (p) out.push(...(await prospectProblems(p, { now: deps.now(), workspaceId: ws })));
      if (p && v) {
        const again = renderEmail(v, { first_name: p.first_name?.trim() ?? '', company: p.company?.trim() ?? '', link: linkFor(m.id, s) }, s);
        if (again.subject !== m.subject || again.body !== m.body) {
          out.push('the held text no longer matches its variant and settings, so what would go is not what was approved');
        }
      }
      return { problems: out, prospect: p, variant: v };
    };

    // ---------------- dry run: no outside call ----------------
    if (!live) {
      // An email already placed in a real campaign by an earlier live attempt cannot be called a dry run.
      const committed = held.filter((m) => m.external_id);
      if (committed.length) {
        return {
          next: 'send',
          summary: 'Nothing was recorded: part of this batch is already in an Instantly campaign.',
          pause:
            `${committed.length} emails of this batch were already placed in an Instantly campaign by an earlier live attempt, and PIVOT_SEND_MODE is now dry_run. ` +
            'Set it back to "instantly" and resume to finish the send, or remove those leads in Instantly first.',
        };
      }
      const checked: { m: Message; problems: string[] }[] = [];
      for (const m of held) checked.push({ m, problems: (await problemsFor(m, false)).problems });
      await tx(async () => {
        for (const { m, problems } of checked) {
          const changed = await run("UPDATE messages SET status = 'dry_run', error = ? WHERE id = ? AND status = 'held'", problems.length ? `would be refused: ${problems.join('; ')}` : null, m.id);
          // Nothing went, so the person is still free to be written to for real.
          if (changed && m.prospect_id) await run("UPDATE prospects SET status = 'found' WHERE id = ? AND status = 'queued'", m.prospect_id);
        }
      });
      const wouldRefuse = checked.filter((c) => c.problems.length).length;
      ctx.log(`Dry run: ${held.length} emails recorded, none sent. ${wouldRefuse} would be refused by the guards as things stand.`);
      return dryResult(held.length);
    }

    // ---------------- live ----------------
    const notReady = sendingReady(s);
    if (notReady.length) {
      return {
        next: 'send',
        summary: 'Nothing was sent: live sending is not set up.',
        pause: `Nothing was sent. Live sending is not ready: ${notReady.join('; ')}. The approved emails are still held; fix this and resume.`,
      };
    }
    if (!deps.instantly.configured) {
      return {
        next: 'send',
        summary: 'Nothing was sent: there is no Instantly key.',
        pause: 'Nothing was sent. INSTANTLY_API_KEY is not set. The approved emails are still held; set it and resume.',
      };
    }

    const fail = async (m: Message, reason: string, prospectStatus: 'found' | 'dropped' = 'found') => {
      await tx(async () => {
        const changed = await run("UPDATE messages SET status = 'failed', error = ? WHERE id = ? AND status = 'held'", reason.slice(0, 2000), m.id);
        if (changed && m.prospect_id) {
          const p = await one<Prospect>('SELECT * FROM prospects WHERE id = ?', m.prospect_id);
          await update('prospects', m.prospect_id, { status: p?.email && (await isSuppressed(p.email, ws)) ? 'suppressed' : prospectStatus });
        }
      });
      await releaseSendSlot(m.id, reason);
    };

    const stoppedNow = await deps.stopped();
    if (stoppedNow !== null) {
      return {
        next: 'send',
        summary: `Sending is stopped: ${sentBefore} sent before the stop, ${held.length} approved emails stay held.`,
        pause: `All sending is stopped: ${stoppedNow}. ${held.length} approved emails are still held and nothing was lost. Allow sending again, then resume this test.`,
      };
    }

    // The mailbox. Each test has its own, so what one idea earns stays on its own domain.
    const from = await deps.sender(test, s);
    if (!from.ok) {
      return { next: 'send', summary: 'Nothing was sent: this test has no mailbox it may send from.', pause: `Nothing was sent. ${from.reason} The approved emails are still held.` };
    }
    const sender = from.sender;
    const senderKey = from.identity?.id ?? SHARED;
    const approvedFrom = batch.payload.sender ?? null;
    if (approvedFrom && normEmail(approvedFrom.email) !== sender.email) {
      return {
        next: 'send',
        summary: `Nothing was sent: the batch was approved to go from ${approvedFrom.email}, and the test now sends from ${sender.email}.`,
        pause:
          `Nothing was sent. This batch was approved to go from ${senderLine(approvedFrom)}, but the test now sends from ${senderLine(sender)}. ` +
          `What goes must be what was approved: give the test back ${approvedFrom.email} (pivot senders release, then pivot senders assign ${test.slug} --email ${approvedFrom.email}), or reject the batch to redraft it.`,
      };
    }
    // Checked here too, whatever chose the mailbox: the owner's own domain never sends.
    const guarded = senderAddressProblem(sender.email, s);
    if (guarded) return { next: 'send', summary: 'Nothing was sent: the mailbox is on a protected domain.', pause: `Nothing was sent. ${guarded}. The approved emails are still held.` };

    try {
      const account = (await deps.instantly.listAccounts()).find((a) => a.email === sender.email);
      if (!account || account.status !== 1) {
        const why = account ? `is ${account.statusText} in Instantly` : 'is not one of the mailboxes in Instantly';
        return {
          next: 'send',
          summary: `Nothing was sent: the sending account ${why}.`,
          pause: `Nothing was sent. The sending account ${sender.email} ${why}. The approved emails are still held; fix the mailbox in Instantly, run pivot senders sync, and resume.`,
        };
      }

      // What an earlier attempt already got into a campaign, by the ledger: a crash between the
      // call and the write below must not leave a lead in Instantly that this run knows nothing of.
      const adds = await all<{ response_json: string | null }>("SELECT response_json FROM effects WHERE test_id = ? AND kind = 'instantly.leads.add' AND status = 'done'", test.id);
      for (const row of adds) {
        const r = JSON.parse(row.response_json ?? 'null') as AddResult | null;
        for (const e of r?.enrolled ?? []) {
          await run("UPDATE messages SET external_id = ? WHERE id = ? AND test_id = ? AND status = 'held' AND external_id IS NULL", `${r!.campaignId}/${e.leadId ?? ''}`, e.messageId, test.id);
        }
      }
      messages = await inBatch();
      held = messages.filter((m) => m.status === 'held');

      // Guards, on everything not yet committed to a campaign.
      const items: Item[] = [];
      const refusals: string[] = [];
      const candidates: Item[] = [];
      for (const m of held) {
        if (m.external_id) {
          const p = await prospectOf(m);
          const v = await variantOf(m);
          if (p && v) items.push({ message: m, prospect: p, variant: v });
          continue;
        }
        const { problems, prospect, variant } = await problemsFor(m, true);
        if (problems.length) {
          refusals.push(problems.join('; '));
          await fail(m, problems.join('; '));
        } else candidates.push({ message: m, prospect: prospect!, variant: variant! });
      }
      if (refusals.length) ctx.log(`${refusals.length} emails refused by the guards: ${[...new Set(refusals)].join(' | ')}`);

      // The daily cap: a slot per message, taken under a lock shared by every worker and every test.
      // And the mailbox's own limit, under the same lock.
      const identityCap = from.identity ? { id: from.identity.id, dailyLimit: Math.max(0, Math.floor(from.dailyLimit ?? 0)) } : null;
      const slots = await reserveSendSlots(candidates.map((c) => c.message.id), { cap: s.dailySendCap, testId: test.id, runId: ctx.runId, now: deps.now(), identity: identityCap });
      const granted = new Set(slots.granted);
      const waiting = candidates.filter((c) => !granted.has(c.message.id));
      items.push(...candidates.filter((c) => granted.has(c.message.id)));
      const capLine =
        slots.identity && slots.identity.usedToday >= slots.identity.limit
          ? `the daily limit of ${slots.identity.limit} for ${sender.email} is reached (${slots.identity.usedToday} used today)`
          : `the daily cap of ${slots.cap} is reached (${slots.usedToday} used today)`;
      if (waiting.length) ctx.log(`${capLine[0].toUpperCase()}${capLine.slice(1)}: ${waiting.length} approved emails stay held for tomorrow.`);

      // One campaign per variant.
      const groups = new Map<string, Item[]>();
      for (const it of items) groups.set(it.variant.id, [...(groups.get(it.variant.id) ?? []), it]);

      let sentNow = 0;
      const stopped: string[] = [];
      // The stop switch is read again right before every step that changes Instantly, not only when
      // the stage starts: a person who stops sending must not watch a batch already under way go out.
      let halted: string | null = null;
      const halt = async (): Promise<boolean> => {
        halted = await deps.stopped();
        return halted !== null;
      };
      for (const group of groups.values()) {
        const variant = group[0].variant;
        const name = campaignName(test.slug, variant);
        const template = renderEmail(variant, INSTANTLY_VALUES, s);

        if (await halt()) break;

        // A campaign keeps the mailbox it was made with. If this test has moved to another, its old campaign must not carry new leads.
        const madeFrom = await campaignMadeFrom(test.id, variant.id);
        if (madeFrom && madeFrom !== senderKey) {
          const was = madeFrom === SHARED ? 'the shared mailbox' : ((await one<{ email: string }>('SELECT email FROM sending_identities WHERE id = ?', madeFrom))?.email ?? `the mailbox ${madeFrom}`);
          stopped.push(`the Instantly campaign "${name}" was made to send from ${was}, and this test now sends from ${sender.email}, so nothing was added to it. Give the test back ${was}, or reject this batch to redraft it`);
          continue;
        }

        const campaign = await effect<InstantlyCampaign>(
          {
            key: `instantly.campaign.create:${test.id}:${variant.id}`,
            kind: 'instantly.campaign.create',
            provider: 'instantly',
            testId: test.id,
            runId: ctx.runId,
            request: { name, variantId: variant.id, sender: senderKey },
            repeatable: false,
          },
          async () => {
            // Find or create. The name is exact, so a campaign made by an attempt that never heard back is found here.
            const existing = await deps.instantly.findCampaignByName(name).catch((e) => {
              throw nothingHappened(e);
            });
            if (existing) return existing;
            try {
              return await deps.instantly.createCampaign({
                name,
                subject: template.subject,
                body: template.body,
                sendingAccount: sender.email,
                dailyLimit: Math.max(1, Math.min(s.dailySendCap, s.batchSize, from.dailyLimit ?? Infinity)),
              });
            } catch (e) {
              if (isDefiniteFailure(e)) throw e;
              // No answer. Look before giving up: if it is there, it was created.
              const found = await deps.instantly.findCampaignByName(name).catch(() => null);
              if (found) return found;
              throw e;
            }
          },
        );

        const toAdd = group.filter((g) => !g.message.external_id);
        if (toAdd.length && (await halt())) break;
        if (toAdd.length) {
          const emailOf = (g: Item) => normEmail(g.prospect.email);
          const added = await effect<AddResult>(
            {
              key: `instantly.leads.add:${campaign.id}:${batchKey(toAdd.map((g) => g.message.id))}`,
              kind: 'instantly.leads.add',
              provider: 'instantly',
              testId: test.id,
              runId: ctx.runId,
              request: { campaignId: campaign.id, messageIds: toAdd.map((g) => g.message.id) },
              repeatable: false,
            },
            async () => {
              // Which addresses the campaign already holds: those are never added again.
              const before = await deps.instantly.listLeadStatuses(campaign.id).catch((e) => {
                throw nothingHappened(e);
              });
              const have = new Map(before.map((l) => [l.email, l.id ?? null]));
              const missing = toAdd.filter((g) => !have.has(emailOf(g)));
              if (missing.length) {
                const leads: InstantlyLead[] = missing.map(({ message, prospect }) => ({
                  email: normEmail(prospect.email),
                  firstName: prospect.first_name?.trim(),
                  lastName: prospect.name?.trim().split(/\s+/).slice(1).join(' ') || null,
                  company: prospect.company?.trim(),
                  customVariables: { pivot_link: linkFor(message.id, s), pivot_message_id: message.id },
                }));
                let named = false;
                try {
                  const res = await deps.instantly.addLeads(campaign.id, leads);
                  for (const c of res.created) have.set(c.email, c.id);
                  named = res.created.length > 0 || res.uploaded === 0;
                } catch (e) {
                  if (isDefiniteFailure(e)) throw e;
                  // No answer. The campaign itself says whether they went in.
                  const after = await deps.instantly.listLeadStatuses(campaign.id).catch(() => null);
                  if (!after || !missing.every((g) => after.some((l) => l.email === emailOf(g)))) throw e;
                  for (const l of after) have.set(l.email, l.id ?? null);
                  named = true;
                }
                if (!named) {
                  // Instantly took some but did not say which: read the campaign.
                  for (const l of await deps.instantly.listLeadStatuses(campaign.id)) have.set(l.email, l.id ?? null);
                }
              }
              return {
                campaignId: campaign.id,
                enrolled: toAdd.filter((g) => have.has(emailOf(g))).map((g) => ({ messageId: g.message.id, leadId: have.get(emailOf(g)) ?? null })),
                refused: toAdd.filter((g) => !have.has(emailOf(g))).map((g) => g.message.id),
              };
            },
          );

          const leadOf = new Map(added.enrolled.map((e) => [e.messageId, e.leadId]));
          await tx(async () => {
            for (const g of toAdd) {
              if (!leadOf.has(g.message.id)) continue;
              const ext = `${campaign.id}/${leadOf.get(g.message.id) ?? ''}`;
              await run("UPDATE messages SET external_id = ? WHERE id = ? AND status = 'held'", ext, g.message.id);
              g.message.external_id = ext;
            }
          });
          // Instantly leaves out anyone it already has in the workspace, has blocked, or cannot use. Those were not sent.
          for (const g of toAdd) {
            if (leadOf.has(g.message.id)) continue;
            await fail(g.message, `Instantly did not take this lead for campaign ${campaign.id} (already in its workspace, on its block list, or an address it cannot use)`, 'dropped');
          }
        }

        const enrolled = group.filter((g) => g.message.external_id);
        if (!enrolled.length) {
          ctx.log(`Variant ${variant.label}: Instantly took none of the ${group.length} leads; nothing was switched on for it.`);
          continue;
        }

        // Before switching on: the campaign must hold nobody this test does not stand behind.
        const ours = new Set(
          (
            await all<{ email: string | null }>(
              `SELECT lower(p.email) AS email FROM messages m JOIN prospects p ON p.id = m.prospect_id
               WHERE m.test_id = ? AND m.variant_id = ? AND m.direction = 'out' AND (m.status = 'sent' OR (m.status = 'held' AND m.external_id IS NOT NULL))`,
              test.id,
              variant.id,
            )
          ).map((r) => r.email),
        );
        const strangers = (await deps.instantly.listLeadStatuses(campaign.id)).filter((l) => (l.state === 'active' || l.state === 'paused' || l.state === 'unknown') && !ours.has(l.email));
        if (strangers.length) {
          stopped.push(
            `the Instantly campaign "${name}" holds ${strangers.length} address${strangers.length === 1 ? '' : 'es'} that Pivot has no approved, cleared email for, so it was not switched on. Remove them in Instantly, then resume`,
          );
          continue;
        }

        if (await halt()) break;
        await effect(
          {
            key: `instantly.campaign.activate:${campaign.id}:${batch.approval.id}`,
            kind: 'instantly.campaign.activate',
            provider: 'instantly',
            testId: test.id,
            runId: ctx.runId,
            request: { campaignId: campaign.id, approvalId: batch.approval.id },
            // Switching a campaign on twice sends nothing twice: each lead gets the one email once.
            repeatable: true,
          },
          async () => (await deps.instantly.activateCampaign(campaign.id), { activated: true }),
        );

        // Only now, with the lead confirmed in the campaign and the campaign on, is a message "sent".
        const sentAt = deps.now().toISOString();
        const marked = await tx(async () => {
          let n = 0;
          for (const g of enrolled) {
            const changed = await run("UPDATE messages SET status = 'sent', sent_at = ?, error = NULL WHERE id = ? AND status = 'held'", sentAt, g.message.id);
            if (!changed) continue;
            n++;
            await update('prospects', g.prospect.id, { status: 'contacted' });
          }
          await update('variants', variant.id, { status: 'live' });
          return n;
        });
        sentNow += marked;
        ctx.log(`Variant ${variant.label}: campaign "${name}" is on with ${marked} new lead${marked === 1 ? '' : 's'}`);
        log.info('batch sent', { test: test.id, campaign: campaign.id, variant: variant.id, sent: marked, identity: from.identity?.id ?? 'shared' });
      }

      const sent = sentBefore + sentNow;
      if (sent) {
        const pageId =
          batch.payload.pageId ??
          (ctx.hypothesis
            ? (await one<{ id: string }>("SELECT id FROM pages WHERE test_id = ? AND hypothesis_id = ? AND status != 'retired' ORDER BY created_at DESC, id DESC LIMIT 1", test.id, ctx.hypothesis.id))?.id
            : undefined);
        if (pageId) await run("UPDATE pages SET status = 'live' WHERE id = ? AND status = 'draft'", pageId);
      }

      if (halted !== null) {
        // Not a failure: nothing is marked failed, every unsent email stays held and approved, and its
        // slot under the cap stays reserved. Resuming, once sending is allowed, finishes from here.
        const left = await count(`SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND status = 'held' AND id IN (${ids.map(() => '?').join(', ')})`, test.id, ...ids);
        ctx.log(`Sending is stopped (${halted}). ${sent} of this batch were already sent; ${left} stay held.`);
        return {
          next: 'send',
          summary: `Sending is stopped: ${sent} sent before the stop, ${left} approved emails stay held.`,
          pause: `All sending is stopped: ${halted}. ${sent} emails of this batch had gone before the stop; ${left} are still held and nothing was lost. Allow sending again, then resume this test to finish.`,
        };
      }
      if (stopped.length) {
        return {
          next: 'send',
          summary: `${sent} sent; the send was stopped: ${stopped.join('; ')}.`,
          pause: `The send was stopped before it finished (${sent} of this batch are sent): ${stopped.join('; ')}.`,
        };
      }
      const stillHeld = await count(`SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND status = 'held' AND id IN (${ids.map(() => '?').join(', ')})`, test.id, ...ids);
      if (stillHeld) {
        return {
          next: 'send',
          summary: `${sent} sent so far. ${stillHeld} approved emails wait for tomorrow: ${capLine}.`,
          waitUntil: nextUtcMidnight(deps.now()),
        };
      }
      if (!sent) {
        const reasons = [...new Set(refusals)].join(' | ') || 'Instantly took none of the leads';
        return {
          next: 'outreach',
          summary: `Nothing was sent: all ${held.length} emails were refused or failed.`,
          pause: `Nothing was sent. All ${held.length} approved emails were refused or failed: ${reasons}. Resume to draft a new batch.`,
        };
      }
      const notSent = messages.length - sent;
      return afterSend(sent, notSent ? ` ${notSent} were not sent (refused by a guard or not taken by Instantly).` : '');
    } catch (err) {
      if (!(err instanceof InstantlyAuthError)) throw err; // an UncertainEffectError goes to the engine untouched
      return {
        next: 'send',
        summary: 'The send stopped: Instantly refused the key.',
        pause: `The send stopped. ${err.message} Emails not yet sent are still held.`,
      };
    }
  };
}

/** The Instantly campaign ids this test has sent through. */
export async function campaignIdsOf(testId: string): Promise<string[]> {
  const rows = await all<{ campaign: string | null }>(
    "SELECT DISTINCT split_part(external_id, '/', 1) AS campaign FROM messages WHERE test_id = ? AND direction = 'out' AND status = 'sent' AND external_id IS NOT NULL",
    testId,
  );
  return rows.map((r) => String(r.campaign ?? '')).filter(Boolean);
}

export const send = makeSend();
