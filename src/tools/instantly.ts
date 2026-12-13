// Instantly API v2, https://api.instantly.ai/api/v2 with Authorization: Bearer <key>. Lists answer { items, next_starting_after }
// (confirmed read-only against the live API, 2026-11-29); a bad key answers 401.
//   GET /accounts, GET /campaigns (search), POST /campaigns (a draft), POST /leads/add, POST /campaigns/{id}/activate|pause,
//   GET /emails (email_type=received), POST /leads/list (status -1 bounced, -2 unsubscribed)
// Only the send stage changes anything here, after the batch was approved. Reads are retried; a call that changes anything
// is made once, and the caller wraps it in effect() so a retried stage never repeats it.

import { config } from '../core/config';
import { senderAddressProblem } from '../core/guards';
import { arr, call, finite, ProviderAuthError } from './shared';

export const INSTANTLY_BASE = 'https://api.instantly.ai/api/v2';

export const CAMPAIGN_STATUS: Record<string, string> = {
  '0': 'draft', '1': 'active', '2': 'paused', '3': 'completed', '4': 'running subsequences',
  '-1': 'accounts unhealthy', '-2': 'bounce protect', '-99': 'account suspended',
};
export const ACCOUNT_STATUS: Record<string, string> = {
  '1': 'active', '2': 'paused', '-1': 'connection error', '-2': 'soft bounce error', '-3': 'sending error',
};
export type LeadState = 'active' | 'paused' | 'completed' | 'bounced' | 'unsubscribed' | 'skipped' | 'unknown';
const LEAD_STATE: Record<string, LeadState> = {
  '1': 'active', '2': 'paused', '3': 'completed', '-1': 'bounced', '-2': 'unsubscribed', '-3': 'skipped',
};

/** warmupScore: 0 to 100; warmupStatus: 1 running, 0 off. Null when Instantly reports none. */
export interface InstantlyAccount { email: string; status: number; statusText: string; dailyLimit: number | null; warmupScore: number | null; warmupStatus: number | null }
export interface InstantlyCampaign { id: string; name: string; status: number }

export interface CampaignSpec {
  name: string;
  /** Plain text. May hold Instantly variables: {{firstName}}, {{companyName}} and any custom variable. */
  subject: string;
  body: string;
  /** The mailbox that sends. */
  sendingAccount: string;
  /** Emails a day for this campaign. Refused above the daily cap. */
  dailyLimit: number;
}

export interface InstantlyLead { email: string; firstName?: string | null; lastName?: string | null; company?: string | null; customVariables?: Record<string, string> }
/** `created`: the leads Instantly says it created; empty when it does not say. */
export interface AddLeadsResult { uploaded: number; created: { email: string; id: string | null }[] }
/** `lead`: the address of the lead the email belongs to. */
export interface InstantlyReply { id: string; lead: string; subject: string; text: string; isAutoReply: boolean; at: string | null }
export interface InstantlyLeadStatus { email: string; state: LeadState; id?: string | null }

/** Instantly would not accept the key. A setting for a person to fix, not something to try again. */
export class InstantlyAuthError extends ProviderAuthError {}

export interface InstantlyClient {
  readonly configured: boolean;
  listAccounts(): Promise<InstantlyAccount[]>;
  listCampaigns(search?: string): Promise<InstantlyCampaign[]>;
  /** The campaign with exactly this name, or null. Used to find a campaign whose creation was not confirmed. */
  findCampaignByName(name: string): Promise<InstantlyCampaign | null>;
  /** Created paused (a draft), plain text, stops on reply, no open or link tracking. */
  createCampaign(spec: CampaignSpec): Promise<InstantlyCampaign>;
  addLeads(campaignId: string, leads: InstantlyLead[]): Promise<AddLeadsResult>;
  activateCampaign(campaignId: string): Promise<void>;
  pauseCampaign(campaignId: string): Promise<void>;
  /** Emails received in a campaign: replies, automatic replies and bounce notices. */
  listReplies(campaignId: string): Promise<InstantlyReply[]>;
  /** Every lead of a campaign with its state; bounced and unsubscribed are the ones that matter. */
  listLeadStatuses(campaignId: string): Promise<InstantlyLeadStatus[]>;
}

/** Plain text to what Instantly stores: lines joined with <br/>, everything escaped. Variables {{x}} pass through. */
export const toInstantlyBody = (text: string): string =>
  String(text).trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').split('\n').join('<br/>');

/** Instantly's HTML back to plain text. */
export function fromHtml(html: unknown): string {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Weekdays, working hours, Eastern time. Instantly's timezone list has no America/New_York; America/Detroit is the same time.
const SCHEDULE = {
  schedules: [{ name: 'Weekdays 9 to 5 Eastern', timing: { from: '09:00', to: '17:00' }, days: { '0': false, '1': true, '2': true, '3': true, '4': true, '5': true, '6': false }, timezone: 'America/Detroit' }],
};

/** Refused here, before anything was asked of Instantly: a clean failure. */
const refused = (message: string): Error => Object.assign(new Error(message), { definite: true });
const toCampaign = (c: any): InstantlyCampaign => ({ id: String(c?.id ?? ''), name: String(c?.name ?? ''), status: Number(c?.status) });
const lower = (v: unknown) => String(v).toLowerCase();

type Params = Record<string, string | number | undefined>;

export function makeInstantly(opts: { apiKey?: string; dailySendCap?: number; protectedDomains?: string[] } = {}): InstantlyClient {
  const apiKey = opts.apiKey ?? config.instantlyApiKey;
  const cap = opts.dailySendCap ?? config.dailySendCap;

  /** `read`: the call changes nothing in Instantly, so it may be repeated after a timeout. */
  async function send(method: 'GET' | 'POST', pathname: string, o: { params?: Params; body?: unknown; read?: boolean } = {}): Promise<any> {
    if (!apiKey) throw new InstantlyAuthError(0, 'INSTANTLY_API_KEY is not set. Put an Instantly API v2 key in .env and resume.');
    const query = Object.fromEntries(Object.entries(o.params ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const retries = (o.read ?? method === 'GET') ? 2 : 0;
    return call('instantly', `${INSTANTLY_BASE}${pathname}`, { method, headers: { authorization: `Bearer ${apiKey}` }, query, body: o.body, timeoutMs: 60_000, retries }, (e) =>
      e.status === 401 || e.status === 403
        ? new InstantlyAuthError(e.status, `Instantly refused the API key (${e.status} on ${pathname}). INSTANTLY_API_KEY in .env is wrong, revoked, or lacks the scope for this call. Put a working API v2 key there and resume.`)
        : null,
    );
  }

  /** Every item of a cursor list, up to maxPages. */
  async function pages(method: 'GET' | 'POST', pathname: string, params: Params, maxPages = 20): Promise<any[]> {
    const out: any[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const page = { limit: 100, ...params, starting_after: after };
      const r = method === 'GET' ? await send('GET', pathname, { params: page }) : await send('POST', pathname, { body: page, read: true });
      out.push(...arr(r?.items));
      after = r?.next_starting_after ?? undefined;
      if (!after) break;
    }
    return out;
  }

  const act = (campaignId: string, action: 'activate' | 'pause') => send('POST', `/campaigns/${encodeURIComponent(campaignId)}/${action}`).then(() => {});

  const client: InstantlyClient = {
    configured: !!apiKey,

    async listAccounts() {
      return (await pages('GET', '/accounts', {})).map((a) => ({
        email: String(a?.email ?? '').trim().toLowerCase(),
        status: Number(a?.status),
        statusText: ACCOUNT_STATUS[String(a?.status)] ?? `status ${a?.status}`,
        dailyLimit: finite(a?.daily_limit),
        warmupScore: finite(a?.stat_warmup_score),
        warmupStatus: finite(a?.warmup_status),
      }));
    },

    listCampaigns: async (search) => (await pages('GET', '/campaigns', { search })).map(toCampaign),

    async findCampaignByName(name) {
      // The search matches loosely; only an exact name is the campaign.
      return (await pages('GET', '/campaigns', { search: name }, 5)).map(toCampaign).find((c) => c.id && c.name === name) ?? null;
    },

    async createCampaign(spec) {
      if (!spec.name.trim()) throw refused('a campaign needs a name');
      if (!spec.sendingAccount.trim()) throw refused('a campaign needs a sending account');
      // The last line of defence for the owner's own domain: whatever the caller decided, no campaign is made to send from it.
      const guarded = senderAddressProblem(spec.sendingAccount, { protectedDomains: opts.protectedDomains ?? config.protectedDomains });
      if (guarded) throw refused(`refusing: ${guarded}`);
      if (!Number.isInteger(spec.dailyLimit) || spec.dailyLimit < 1) throw refused('daily_limit must be a whole number of 1 or more');
      if (spec.dailyLimit > cap) throw refused(`refusing: daily_limit ${spec.dailyLimit} is above the daily cap of ${cap}`);
      // One email, no follow-ups.
      const step = { type: 'email', delay: 0, delay_unit: 'days', variants: [{ subject: spec.subject, body: toInstantlyBody(spec.body) }] };
      const body = {
        name: spec.name,
        campaign_schedule: SCHEDULE,
        sequences: [{ steps: [step] }],
        email_list: [spec.sendingAccount],
        daily_limit: spec.dailyLimit,
        stop_on_reply: true,
        open_tracking: false,
        link_tracking: false,
        text_only: true,
        auto_variant_select: null,
      };
      const created = toCampaign(await send('POST', '/campaigns', { body }));
      if (!created.id) throw new Error(`Instantly did not return an id for the campaign "${spec.name}"`);
      // A new campaign must not be sending before its leads are checked and it is switched on deliberately.
      if (created.status !== 0 && created.status !== 2) {
        await client.pauseCampaign(created.id).catch(() => {});
        const status = `${created.status} (${CAMPAIGN_STATUS[String(created.status)] ?? 'unknown'})`;
        throw new Error(`refusing to continue: Instantly created "${spec.name}" with status ${status}, not a draft. It was paused at once; check it in Instantly.`);
      }
      return created;
    },

    async addLeads(campaignId, leads) {
      if (!leads.length || leads.length > 1000) throw refused('addLeads takes 1 to 1000 leads a call');
      const rows = leads.map((l) => ({
        email: l.email,
        ...(l.firstName ? { first_name: l.firstName } : {}),
        ...(l.lastName ? { last_name: l.lastName } : {}),
        ...(l.company ? { company_name: l.company } : {}),
        ...(l.customVariables && Object.keys(l.customVariables).length ? { custom_variables: l.customVariables } : {}),
      }));
      // Someone already in the workspace is being written to by another campaign: leave them out.
      const json = await send('POST', '/leads/add', { body: { campaign_id: campaignId, skip_if_in_workspace: true, leads: rows } });
      const created = arr(json?.created_leads)
        .filter((c) => c?.email)
        .map((c) => ({ email: lower(c.email), id: c.id ? String(c.id) : null }));
      const uploaded = Number(json?.leads_uploaded);
      return { uploaded: Number.isFinite(uploaded) ? uploaded : created.length, created };
    },

    activateCampaign: (campaignId) => act(campaignId, 'activate'),
    pauseCampaign: (campaignId) => act(campaignId, 'pause'),

    async listReplies(campaignId) {
      return (await pages('GET', '/emails', { campaign_id: campaignId, email_type: 'received' }, 10))
        .filter((m) => m?.id)
        .map((m) => ({
          id: String(m.id),
          lead: lower(m.lead ?? m.from_address_email ?? ''),
          subject: String(m.subject ?? ''),
          text: typeof m.body?.text === 'string' && m.body.text.trim() ? m.body.text : fromHtml(m.body?.html),
          isAutoReply: m.is_auto_reply === true || Number(m.is_auto_reply) === 1,
          at: m.timestamp_email ? String(m.timestamp_email) : null,
        }));
    },

    async listLeadStatuses(campaignId) {
      return (await pages('POST', '/leads/list', { campaign: campaignId }))
        .filter((l) => l?.email)
        .map((l) => ({ email: lower(l.email), state: LEAD_STATE[String(l.status)] ?? 'unknown', id: l.id ? String(l.id) : null }));
    },
  };
  return client;
}

export const instantly: InstantlyClient = makeInstantly();
