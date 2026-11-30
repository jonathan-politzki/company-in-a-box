// Instantly API v2. Base https://api.instantly.ai/api/v2, Authorization: Bearer <key>.
// The key is never printed or logged.
//
//   List accounts     GET   /accounts                 items[] { email, status (1 active, 2 paused, <0 error), daily_limit,
//                                                     warmup_status (1 on, 0 off), stat_warmup_score (0-100) }
//   List campaigns    GET   /campaigns                limit, search, starting_after
//   Create campaign   POST  /campaigns                created as a draft; status is read-only on create
//   Add leads         POST  /leads/add                campaign_id, leads[] with custom_variables
//   Activate          POST  /campaigns/{id}/activate
//   Pause             POST  /campaigns/{id}/pause
//   List emails       GET   /emails                   campaign_id, email_type=received
//   List leads        POST  /leads/list               campaign; status -1 bounced, -2 unsubscribed
//
// Only the send stage calls anything here that changes Instantly, and only
// after the batch was approved. Every call goes through request() in
// src/http.ts: reads are retried, a call that changes anything is made once,
// and the caller wraps it in effect() so a retried stage never repeats it.
//
// Shapes confirmed against the live API with read-only calls (accounts,
// campaigns with search, leads/list, emails) on 2026-11-29: lists answer
// { items, next_starting_after }; a bad key answers 401. An account carries
// stat_warmup_score and warmup_status beside status and daily_limit.

import { config } from '../config';
import { senderAddressProblem } from '../guards';
import { HttpError, request } from '../http';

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

export interface InstantlyAccount {
  email: string;
  status: number;
  statusText: string;
  dailyLimit: number | null;
  /** Instantly's warm-up score, 0 to 100, or null when it reports none. */
  warmupScore: number | null;
  /** 1 when warm-up is running, 0 when it is off; null when not reported. */
  warmupStatus: number | null;
}

export interface InstantlyCampaign {
  id: string;
  name: string;
  status: number;
}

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

export interface InstantlyLead {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  customVariables?: Record<string, string>;
}

export interface AddLeadsResult {
  uploaded: number;
  /** The leads Instantly says it created. Empty when it does not say. */
  created: { email: string; id: string | null }[];
}

export interface InstantlyReply {
  id: string;
  /** The address of the lead the email belongs to. */
  lead: string;
  subject: string;
  text: string;
  isAutoReply: boolean;
  at: string | null;
}

export interface InstantlyLeadStatus {
  email: string;
  state: LeadState;
  /** Instantly's id for the lead, when it gives one. */
  id?: string | null;
}

/** Instantly would not accept the key. A setting for a person to fix, not something to try again. */
export class InstantlyAuthError extends Error {
  /** The request was refused, so nothing happened. */
  definite = true;
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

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
export function toInstantlyBody(text: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc(String(text).trim()).split('\n').join('<br/>');
}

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
  schedules: [
    {
      name: 'Weekdays 9 to 5 Eastern',
      timing: { from: '09:00', to: '17:00' },
      days: { '0': false, '1': true, '2': true, '3': true, '4': true, '5': true, '6': false },
      timezone: 'America/Detroit',
    },
  ],
};

/** Refused here, before anything was asked of Instantly: a clean failure. */
const refused = (message: string): Error => Object.assign(new Error(message), { definite: true });

export function makeInstantly(opts: { apiKey?: string; dailySendCap?: number; protectedDomains?: string[] } = {}): InstantlyClient {
  const apiKey = opts.apiKey ?? config.instantlyApiKey;
  const cap = opts.dailySendCap ?? config.dailySendCap;
  const protectedDomains = () => opts.protectedDomains ?? config.protectedDomains;

  /** `read`: the call changes nothing in Instantly, so it may be repeated after a timeout. */
  async function call(method: 'GET' | 'POST', pathname: string, o: { params?: Record<string, string | number | undefined>; body?: unknown; read?: boolean } = {}): Promise<any> {
    if (!apiKey) throw new InstantlyAuthError(0, 'INSTANTLY_API_KEY is not set. Put an Instantly API v2 key in .env and resume.');
    const params = Object.fromEntries(Object.entries(o.params ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    try {
      return await request('instantly', `${INSTANTLY_BASE}${pathname}`, {
        method,
        headers: { authorization: `Bearer ${apiKey}` },
        query: params,
        body: o.body,
        timeoutMs: 60_000,
        retries: (o.read ?? method === 'GET') ? 2 : 0,
      });
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
        throw new InstantlyAuthError(
          e.status,
          `Instantly refused the API key (${e.status} on ${pathname}). INSTANTLY_API_KEY in .env is wrong, revoked, or lacks the scope for this call. Put a working API v2 key there and resume.`,
        );
      }
      throw e;
    }
  }

  /** Every page of a cursor list, up to maxPages. */
  async function pages(fn: (after: string | undefined) => Promise<any>, maxPages = 20): Promise<any[]> {
    const out: any[] = [];
    let after: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const r = await fn(after);
      out.push(...(Array.isArray(r?.items) ? r.items : []));
      after = r?.next_starting_after ?? undefined;
      if (!after) break;
    }
    return out;
  }

  const id = (s: string) => encodeURIComponent(s);
  const toCampaign = (c: any): InstantlyCampaign => ({ id: String(c?.id ?? ''), name: String(c?.name ?? ''), status: Number(c?.status) });

  const client: InstantlyClient = {
    configured: !!apiKey,

    async listAccounts() {
      const items = await pages((after) => call('GET', '/accounts', { params: { limit: 100, starting_after: after } }));
      const numOrNull = (v: unknown) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
      return items.map((a) => ({
        email: String(a?.email ?? '').trim().toLowerCase(),
        status: Number(a?.status),
        statusText: ACCOUNT_STATUS[String(a?.status)] ?? `status ${a?.status}`,
        dailyLimit: numOrNull(a?.daily_limit),
        warmupScore: numOrNull(a?.stat_warmup_score),
        warmupStatus: numOrNull(a?.warmup_status),
      }));
    },

    async listCampaigns(search) {
      const items = await pages((after) => call('GET', '/campaigns', { params: { limit: 100, search, starting_after: after } }));
      return items.map(toCampaign);
    },

    async findCampaignByName(name) {
      // The search matches loosely; only an exact name is the campaign.
      const items = await pages((after) => call('GET', '/campaigns', { params: { limit: 100, search: name, starting_after: after } }), 5);
      const exact = items.map(toCampaign).filter((c) => c.id && c.name === name);
      return exact[0] ?? null;
    },

    async createCampaign(spec) {
      if (!spec.name.trim()) throw refused('a campaign needs a name');
      if (!spec.sendingAccount.trim()) throw refused('a campaign needs a sending account');
      // The last line of defence for the owner's own domain: whatever the caller decided, no campaign is made to send from it.
      const guarded = senderAddressProblem(spec.sendingAccount, { protectedDomains: protectedDomains() });
      if (guarded) throw refused(`refusing: ${guarded}`);
      if (!Number.isInteger(spec.dailyLimit) || spec.dailyLimit < 1) throw refused('daily_limit must be a whole number of 1 or more');
      if (spec.dailyLimit > cap) throw refused(`refusing: daily_limit ${spec.dailyLimit} is above the daily cap of ${cap}`);
      const created = toCampaign(
        await call('POST', '/campaigns', {
          body: {
            name: spec.name,
            campaign_schedule: SCHEDULE,
            // One email, no follow-ups.
            sequences: [{ steps: [{ type: 'email', delay: 0, delay_unit: 'days', variants: [{ subject: spec.subject, body: toInstantlyBody(spec.body) }] }] }],
            email_list: [spec.sendingAccount],
            daily_limit: spec.dailyLimit,
            stop_on_reply: true,
            open_tracking: false,
            link_tracking: false,
            text_only: true,
            auto_variant_select: null,
          },
        }),
      );
      if (!created.id) throw new Error(`Instantly did not return an id for the campaign "${spec.name}"`);
      // A new campaign must not be sending before its leads are checked and it is switched on deliberately.
      if (created.status !== 0 && created.status !== 2) {
        await client.pauseCampaign(created.id).catch(() => {});
        throw new Error(
          `refusing to continue: Instantly created "${spec.name}" with status ${created.status} (${CAMPAIGN_STATUS[String(created.status)] ?? 'unknown'}), not a draft. It was paused at once; check it in Instantly.`,
        );
      }
      return created;
    },

    async addLeads(campaignId, leads) {
      if (!leads.length || leads.length > 1000) throw refused('addLeads takes 1 to 1000 leads a call');
      const json = await call('POST', '/leads/add', {
        body: {
          campaign_id: campaignId,
          // Someone already in the workspace is being written to by another campaign: leave them out.
          skip_if_in_workspace: true,
          leads: leads.map((l) => ({
            email: l.email,
            ...(l.firstName ? { first_name: l.firstName } : {}),
            ...(l.lastName ? { last_name: l.lastName } : {}),
            ...(l.company ? { company_name: l.company } : {}),
            ...(l.customVariables && Object.keys(l.customVariables).length ? { custom_variables: l.customVariables } : {}),
          })),
        },
      });
      const created = (Array.isArray(json?.created_leads) ? json.created_leads : [])
        .filter((c: any) => c?.email)
        .map((c: any) => ({ email: String(c.email).toLowerCase(), id: c.id ? String(c.id) : null }));
      const uploaded = Number(json?.leads_uploaded);
      return { uploaded: Number.isFinite(uploaded) ? uploaded : created.length, created };
    },

    async activateCampaign(campaignId) {
      await call('POST', `/campaigns/${id(campaignId)}/activate`);
    },

    async pauseCampaign(campaignId) {
      await call('POST', `/campaigns/${id(campaignId)}/pause`);
    },

    async listReplies(campaignId) {
      const items = await pages(
        (after) => call('GET', '/emails', { params: { campaign_id: campaignId, email_type: 'received', limit: 100, starting_after: after } }),
        10,
      );
      return items
        .filter((m) => m?.id)
        .map((m) => ({
          id: String(m.id),
          lead: String(m.lead ?? m.from_address_email ?? '').toLowerCase(),
          subject: String(m.subject ?? ''),
          text: typeof m.body?.text === 'string' && m.body.text.trim() ? m.body.text : fromHtml(m.body?.html),
          isAutoReply: m.is_auto_reply === true || Number(m.is_auto_reply) === 1,
          at: m.timestamp_email ? String(m.timestamp_email) : null,
        }));
    },

    async listLeadStatuses(campaignId) {
      const items = await pages((after) => call('POST', '/leads/list', { body: { campaign: campaignId, limit: 100, starting_after: after }, read: true }));
      return items
        .filter((l) => l?.email)
        .map((l) => ({ email: String(l.email).toLowerCase(), state: LEAD_STATE[String(l.status)] ?? 'unknown', id: l.id ? String(l.id) : null }));
    },
  };
  return client;
}

export const instantly: InstantlyClient = makeInstantly();
