// Collect what came back: replies, bounces and unsubscribes from this test's
// Instantly campaigns. Everything read here goes in through ingestInbound()
// in src/replies.ts, the same door a webhook uses, so an event is stored once
// however often it is read or delivered. A safety governor pauses the test
// when the bounces or opt-outs say the outreach is doing harm, and pauses the
// test's own mailbox with it: each test sends from its own domain, so the
// damage stays on the one domain that earned it.
//
// Safe to run again at any point: reading changes nothing outside, storing is
// idempotent, and pausing a campaign goes through the effects ledger.

import { count, one } from '../db';
import { effect } from '../effects';
import { GOVERNOR_SUMMARY, governorTrips, outboundSettings, type OutboundSettings } from '../guards';
import { generateJson as defaultGenerateJson } from '../llm';
import { ingestInbound } from '../replies';
import { pauseIdentityOfTest } from '../senders';
import { InstantlyAuthError, instantly as defaultInstantly, type InstantlyClient } from '../tools/instantly';
import type { ReplyClass, StageFn } from '../types';
import { campaignIdsOf } from './send';

export { REPLY_CLOSE, REPLY_OPEN, asksToStop, delimitReply, ownWords } from '../replies';
export { BOUNCE_LIMIT, BOUNCE_MIN_SENT, GOVERNOR_SUMMARY, STOP_LIMIT, governorTrips } from '../guards';

export interface SignalDeps {
  instantly: InstantlyClient;
  generateJson: typeof defaultGenerateJson;
  now: () => Date;
  settings: Partial<OutboundSettings>;
}

const defaults: SignalDeps = { instantly: defaultInstantly, generateJson: defaultGenerateJson, now: () => new Date(), settings: {} };

/** How long to wait between looks. */
const POLL_HOURS = 3;
/** People, not rows: someone who bounced twice counts once. */
export const safetyCount = (testId: string, cls: ReplyClass): Promise<number> =>
  count("SELECT COUNT(DISTINCT COALESCE(prospect_id, id))::int AS n FROM messages WHERE test_id = ? AND direction = 'in' AND classification = ?", testId, cls);

export function makeSignal(over: Partial<SignalDeps> = {}): StageFn {
  const deps = { ...defaults, ...over };

  return async (ctx) => {
    const { test } = ctx;
    const s = outboundSettings(deps.settings);
    const nowMs = deps.now().getTime();

    const sentCount = () => count("SELECT COUNT(*)::int AS n FROM messages WHERE test_id = ? AND direction = 'out' AND status = 'sent'", test.id);
    if (!(await sentCount())) {
      return { next: 'learn', summary: 'Nothing was sent in this test, so there are no replies to wait for.' };
    }

    const reading = s.sendMode === 'instantly' && deps.instantly.configured;
    if (s.sendMode === 'instantly' && !deps.instantly.configured) ctx.log('INSTANTLY_API_KEY is not set, so replies could not be read.');
    const campaigns = reading ? await campaignIdsOf(test.id) : [];

    let newReplies = 0;
    try {
      for (const campaignId of campaigns) {
        for (const reply of await deps.instantly.listReplies(campaignId)) {
          const r = await ingestInbound(
            { provider: 'instantly', externalId: reply.id, kind: 'reply', fromEmail: reply.lead, campaignId, subject: reply.subject, body: reply.text, receivedAt: reply.at ?? undefined, isAutoReply: reply.isAutoReply },
            { ctx, generateJson: deps.generateJson },
          );
          if (r.stored) newReplies++;
        }
        // Bounces and unsubscribes Instantly knows about, whether or not an email came back.
        for (const lead of await deps.instantly.listLeadStatuses(campaignId)) {
          if (lead.state !== 'bounced' && lead.state !== 'unsubscribed') continue;
          await ingestInbound(
            { provider: 'instantly', externalId: `instantly-${lead.state}:${campaignId}:${lead.email}`, kind: lead.state === 'bounced' ? 'bounce' : 'unsubscribe', fromEmail: lead.email, campaignId },
            { ctx, generateJson: deps.generateJson },
          );
        }
      }
    } catch (err) {
      if (!(err instanceof InstantlyAuthError)) throw err;
      return { next: 'signal', summary: 'Replies could not be read: Instantly refused the key.', pause: `Replies could not be read. ${err.message}` };
    }

    // ---------------- the governor ----------------
    const sent = await sentCount();
    const bounces = await safetyCount(test.id, 'bounce');
    const stops = await safetyCount(test.id, 'unsubscribe');
    ctx.log(`${campaigns.length} campaigns read: ${newReplies} new replies. So far: ${sent} sent, ${bounces} bounced, ${stops} unsubscribed or asked to stop.`);

    const trips = governorTrips({ sent, bounces, stops });
    if (trips.length) {
      // Only something new trips it, so a person who has looked and resumed is not paused again by the same events.
      // "New" is anything stored since the run in which the governor last stopped this test was committed,
      // whether polled here or delivered by webhook.
      const lastTrip = (
        await one<{ t: string | null }>("SELECT MAX(ended_at) AS t FROM runs WHERE test_id = ? AND stage = 'signal' AND status = 'ok' AND summary LIKE ?", test.id, `${GOVERNOR_SUMMARY}%`)
      )?.t;
      const newest = await one<{ id: string }>(
        "SELECT id FROM messages WHERE test_id = ? AND direction = 'in' AND classification IN ('bounce', 'unsubscribe') AND created_at > ? ORDER BY created_at DESC, id DESC LIMIT 1",
        test.id,
        lastTrip ?? '',
      );
      if (newest) {
        let paused = 0;
        for (const id of campaigns) {
          try {
            // Pausing twice is harmless, so this may be repeated; the key ties it to the event that tripped the governor.
            await effect(
              { key: `instantly.campaign.pause:${id}:${newest.id}`, kind: 'instantly.campaign.pause', provider: 'instantly', testId: test.id, runId: ctx.runId, request: { campaignId: id }, repeatable: true },
              async () => (await deps.instantly.pauseCampaign(id), { paused: true }),
            );
            paused++;
          } catch (err) {
            ctx.log(`Could not pause campaign ${id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // No test sends from this mailbox, and its domain is not handed out, until a person has looked.
        const mailbox = await pauseIdentityOfTest(test.id, `the safety governor stopped ${test.slug}: ${trips.join('; ')}`);
        return {
          next: 'signal',
          summary: `${GOVERNOR_SUMMARY}: ${trips.join('; ')}.`,
          pause:
            `Outreach for this test was stopped: ${trips.join('; ')}. ${paused} of ${campaigns.length} Instantly campaigns were paused, and the addresses are suppressed. ` +
            (mailbox ? `Its mailbox ${mailbox.email} is paused in Pivot, and no other test will be given ${mailbox.domain}. ` : '') +
            'Look at the list and the emails before resuming.' +
            (mailbox ? ` If the domain is healthy, lift the pause with pivot senders resume ${mailbox.email}; if it is burned, retire it with pivot senders retire ${mailbox.email}.` : ''),
        };
      }
    }

    // ---------------- is the window over? ----------------
    const lastSent = (await one<{ t: string | null }>("SELECT MAX(sent_at) AS t FROM messages WHERE test_id = ? AND direction = 'out' AND status = 'sent'", test.id))?.t;
    const hours = lastSent ? (nowMs - new Date(lastSent).getTime()) / 3_600_000 : Infinity;
    const waitingOn = await count(
      `SELECT COUNT(*)::int AS n FROM prospects p WHERE p.test_id = ? AND p.status = 'contacted'
         AND EXISTS (SELECT 1 FROM messages m WHERE m.test_id = p.test_id AND m.prospect_id = p.id AND m.direction = 'out' AND m.status = 'sent')`,
      test.id,
    );
    const tally = `${newReplies} new repl${newReplies === 1 ? 'y' : 'ies'}; ${sent} sent, ${bounces} bounced, ${stops} opted out`;

    if (hours >= s.signalWindowHours) {
      return { next: 'learn', summary: `The ${s.signalWindowHours} hour window has closed (${tally}).` };
    }
    if (waitingOn === 0) {
      return { next: 'learn', summary: `Everyone written to has answered, bounced or opted out (${tally}).` };
    }
    return {
      next: 'signal',
      summary: `Still listening: ${tally}; ${waitingOn} people have not answered, ${Math.max(0, Math.round(s.signalWindowHours - hours))} hours left.`,
      waitUntil: new Date(nowMs + POLL_HOURS * 3_600_000).toISOString(),
    };
  };
}

export const signal = makeSignal();
