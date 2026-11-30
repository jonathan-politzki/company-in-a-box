// Pause every Instantly campaign Pivot switched on. Called by `pivot stop`
// right after the stop switch is set: the switch keeps Pivot from starting
// anything new, and this stops what Instantly is already sending.
//
// The campaigns are read from the effects ledger (every activation Pivot ever
// made is a row there). Each pause goes through request() (in the Instantly
// client) and effect(). Pausing is safe to repeat.

import { all } from './db';
import { effect } from './effects';
import { log } from './log';
import { instantly as defaultInstantly, type InstantlyClient } from './tools/instantly';

export interface PauseResult {
  paused: number;
  /** One line per campaign that could not be paused: its id and why. These are still sending. */
  failed: string[];
}

interface Activated {
  campaign: string;
  test_id: string | null;
  activations: number;
}

/** Every campaign Pivot created and switched on, with the test it belongs to. */
export async function activatedCampaigns(): Promise<Activated[]> {
  const rows = await all<{ request_json: string | null; test_id: string | null }>(
    "SELECT request_json, test_id FROM effects WHERE kind = 'instantly.campaign.activate' AND status = 'done' ORDER BY created_at, id",
  );
  const byId = new Map<string, Activated>();
  for (const r of rows) {
    let id: unknown;
    try {
      id = (JSON.parse(r.request_json ?? 'null') as { campaignId?: unknown } | null)?.campaignId;
    } catch {
      continue;
    }
    if (typeof id !== 'string' || !id) continue;
    const seen = byId.get(id);
    if (seen) seen.activations++;
    else byId.set(id, { campaign: id, test_id: r.test_id, activations: 1 });
  }
  return [...byId.values()];
}

/**
 * Pause, at Instantly, every campaign Pivot created and activated.
 *
 * The ledger key is the campaign, the day, and how many times Pivot has
 * switched that campaign on: calling this again the same day does not call
 * Instantly again for a campaign already paused, but a campaign switched on
 * again since (sending was allowed, a batch went, and now it is stopped once
 * more) has a new key and is paused again. A failed pause is always retried.
 */
export async function pauseActiveCampaigns(deps: { instantly?: InstantlyClient; now?: () => Date } = {}): Promise<PauseResult> {
  const client = deps.instantly ?? defaultInstantly;
  const day = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const campaigns = await activatedCampaigns();
  const failed: string[] = [];
  let paused = 0;

  const pauseOne = async (c: Activated) => {
    try {
      await effect(
        {
          key: `instantly.campaign.pause:${c.campaign}:${day}:${c.activations}`,
          kind: 'instantly.campaign.pause',
          provider: 'instantly',
          testId: c.test_id,
          request: { campaignId: c.campaign, why: 'stop switch' },
          // Pausing a paused campaign changes nothing, so an unanswered call is simply made again.
          repeatable: true,
        },
        async () => (await client.pauseCampaign(c.campaign), { paused: true }),
      );
      paused++;
    } catch (err) {
      failed.push(`${c.campaign}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // A few at a time: quick with thousands of campaigns, gentle on the provider's rate limit.
  const queue = [...campaigns];
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) await pauseOne(c);
  }));

  log.info('campaigns paused by the stop switch', { paused, failed: failed.length, total: campaigns.length });
  return { paused, failed };
}
