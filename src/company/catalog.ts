// Company in a Box Catalog & Mini-Company Graph Primitives.
// Defines the opinionated drag-and-drop building blocks (Senses, Signal Filters, Agents, Gates, Hands,
// External MCPs, and Computer-Use Seats), the zero-trust connector secret_ref registry, the atomic
// Mini-Company initializer, live drag-and-drop canvas graph mutations, and MIT Project NANDA AgentFacts.

import { config } from '../core/config';
import { all, getActiveHypothesis, getTest, insert, insertIfAbsent, newId, now, one, run, tx, update } from '../core/db';
import { pageUrl } from '../market/links';

export type NodeKind = 'sense' | 'signal_filter' | 'agent' | 'gate' | 'hand' | 'product' | 'mcp';
export type EdgeKind = 'flow' | 'signal' | 'action' | 'approval' | 'reports_to';
export type Department = 'executive' | 'research' | 'sales' | 'marketing' | 'product' | 'operations';
export type AdapterKind = 'builtin_llm' | 'mcp_tool' | 'http_webhook' | 'computer_use';

export interface CompanyBlueprint {
  test_id: string;
  workspace_id: string;
  display_name: string;
  tagline: string;
  north_star: string;
  style_guide: string;
  model_provider: 'anthropic' | 'openai' | 'gemini' | 'openai_compatible';
  model_smart: string | null;
  model_fast: string | null;
  model_base_url: string | null;
  build_mode: 'sell_first' | 'interactive_demo' | 'full_mvp';
  autonomy_mode: 'review' | 'earned' | 'auto';
  heartbeat_enabled: number;
  heartbeat_minutes: number;
  public_agent_facts: number;
  timezone: string;
  digest_hour: number;
  booking_config_json: string;
  forked_from: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanyConnector {
  id: string;
  workspace_id: string;
  test_id: string | null;
  provider: string;
  kind: 'sense' | 'hand' | 'both' | 'mcp' | 'infra' | 'browser_seat';
  label: string;
  status: 'disconnected' | 'connected' | 'needs_browser_login' | 'error';
  auth_mode: 'api_key' | 'oauth' | 'mcp_http' | 'mcp_stdio' | 'computer_use' | 'webhook';
  account_handle: string | null;
  config_json: string;
  secret_ref: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanyAgent {
  id: string;
  test_id: string;
  workspace_id: string;
  slug: string;
  name: string;
  title: string;
  department: Department;
  reports_to_id: string | null;
  adapter_kind: AdapterKind;
  adapter_config_json: string;
  role_summary: string;
  instructions: string;
  subscribe_signals_json: string;
  produce_actions_json: string;
  connectors_json: string;
  schedule_cron: string | null;
  heartbeat_minutes: number | null;
  model_tier: string;
  budget_usd: number;
  spent_usd: number;
  autonomy: 'approval_required' | 'earned_auto' | 'auto_internal';
  enabled: number;
  clean_approvals: number;
  skipped_drafts: number;
  pos_x: number;
  pos_y: number;
  created_at: string;
  updated_at: string;
}

export interface CanvasNode {
  id: string;
  test_id: string;
  workspace_id: string;
  kind: NodeKind;
  subtype: string;
  label: string;
  ref_id: string | null;
  pos_x: number;
  pos_y: number;
  config_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface CanvasEdge {
  id: string;
  test_id: string;
  workspace_id: string;
  from_node_id: string;
  to_node_id: string;
  edge_kind: EdgeKind;
  label: string | null;
  created_at: string;
}

export interface ConnectorCatalogItem {
  provider: string;
  label: string;
  category: 'email_calendar' | 'social_content' | 'revenue_infra' | 'research_signals' | 'mcp_browser';
  kind: CompanyConnector['kind'];
  authMode: CompanyConnector['auth_mode'];
  defaultSecretRef: string | null;
  setupGuide: string;
  loginUrl?: string;
}

/** Universal connector registry for company senses, hands, and external MCP tools. */
export const CONNECTOR_CATALOG: ConnectorCatalogItem[] = [
  { provider: 'google_workspace', label: 'Google (Gmail + Calendar & Meet)', category: 'email_calendar', kind: 'both', authMode: 'oauth', defaultSecretRef: 'GOOGLE_REFRESH_TOKEN', setupGuide: 'Connect Google OAuth for live free/busy `/book/:slug` scheduling, Meet links, and Gmail reply threads.', loginUrl: 'https://accounts.google.com' },
  { provider: 'instantly', label: 'Instantly Warmed Email Fleet', category: 'email_calendar', kind: 'both', authMode: 'api_key', defaultSecretRef: 'INSTANTLY_API_KEY', setupGuide: 'Sync warmed per-domain mailboxes and ingest Unibox replies.' },
  { provider: 'resend', label: 'Resend Transactional Mail', category: 'email_calendar', kind: 'hand', authMode: 'api_key', defaultSecretRef: 'RESEND_API_KEY', setupGuide: 'Send transactional booking confirmations, daily digests, and free-work deck links.' },
  { provider: 'cal_com', label: 'Cal.com Booking Webhooks', category: 'email_calendar', kind: 'sense', authMode: 'webhook', defaultSecretRef: 'PIVOT_CAL_WEBHOOK_SECRET', setupGuide: 'Receive signed BOOKING_CREATED / RESCHEDULED / CANCELLED webhooks.' },
  { provider: 'contact_forms', label: 'Safe SMB Website Contact Forms', category: 'email_calendar', kind: 'hand', authMode: 'computer_use', defaultSecretRef: null, setupGuide: 'Discover robots.txt/ToS-compliant SMB contact forms and mailto: addresses (never solves CAPTCHAs).' },
  { provider: 'x', label: 'X (Twitter) Account', category: 'social_content', kind: 'both', authMode: 'oauth', defaultSecretRef: 'X_CLIENT_SECRET', setupGuide: 'Monitor buyer questions & publish threads/replies in this company’s voice.', loginUrl: 'https://x.com/i/flow/login' },
  { provider: 'instagram', label: 'Instagram Professional', category: 'social_content', kind: 'both', authMode: 'oauth', defaultSecretRef: 'INSTAGRAM_ACCESS_TOKEN', setupGuide: 'Publish carousels, Reels, and Stories; ingest comments as signals.', loginUrl: 'https://www.instagram.com/accounts/login/' },
  { provider: 'linkedin', label: 'LinkedIn Profile & Company Page', category: 'social_content', kind: 'both', authMode: 'oauth', defaultSecretRef: 'LINKEDIN_ACCESS_TOKEN', setupGuide: 'Publish founder/company posts and monitor high-intent commenters.', loginUrl: 'https://www.linkedin.com/login' },
  { provider: 'tiktok', label: 'TikTok / Buffer Publishing', category: 'social_content', kind: 'hand', authMode: 'oauth', defaultSecretRef: 'BUFFER_API_KEY', setupGuide: 'Publish short-form vertical videos and read public video comments.', loginUrl: 'https://www.tiktok.com/login' },
  { provider: 'youtube', label: 'YouTube Channel', category: 'social_content', kind: 'both', authMode: 'oauth', defaultSecretRef: 'YOUTUBE_REFRESH_TOKEN', setupGuide: 'Monitor topical videos/comments and publish product demos & breakdowns.' },
  { provider: 'substack', label: 'Substack Publication', category: 'social_content', kind: 'hand', authMode: 'computer_use', defaultSecretRef: 'SUBSTACK_SID', setupGuide: 'Draft and publish weekly essays and Substack Notes.', loginUrl: 'https://substack.com/sign-in' },
  { provider: 'reddit', label: 'Reddit & Hacker News Listener', category: 'research_signals', kind: 'sense', authMode: 'api_key', defaultSecretRef: 'APIFY_TOKEN', setupGuide: 'Pull public threads where buyers ask for recommendations or complain about incumbents.' },
  { provider: 'exa', label: 'Exa Web & News Search', category: 'research_signals', kind: 'sense', authMode: 'api_key', defaultSecretRef: 'EXA_API_KEY', setupGuide: 'Live web research, competitor pricing verification, and population needle verification.' },
  { provider: 'jean', label: 'Jean Customer Research Lab', category: 'research_signals', kind: 'both', authMode: 'api_key', defaultSecretRef: 'JEAN_API_KEY', setupGuide: 'Test offers on Digital Twins and run AI-moderated interviews with real recruited buyers.' },
  { provider: 'apollo', label: 'Apollo / Crustdata People Search', category: 'research_signals', kind: 'sense', authMode: 'api_key', defaultSecretRef: 'APOLLO_API_KEY', setupGuide: 'Resolve verified work emails for decision-makers at high-intent accounts.' },
  { provider: 'stripe', label: 'Stripe Checkout & Billing', category: 'revenue_infra', kind: 'both', authMode: 'api_key', defaultSecretRef: 'STRIPE_SECRET_KEY', setupGuide: 'Create hosted `/pay/:token` checkouts and reconcile live revenue via signed webhooks.' },
  { provider: 'cloudflare_domains', label: 'Cloudflare / Vercel Domains & DNS', category: 'revenue_infra', kind: 'infra', authMode: 'api_key', defaultSecretRef: 'CLOUDFLARE_API_TOKEN', setupGuide: 'Search domain availability, quote registration, and configure DNS/SPF/DKIM.' },
  { provider: 'github', label: 'GitHub Repository & Fork Sync', category: 'revenue_infra', kind: 'both', authMode: 'api_key', defaultSecretRef: 'GITHUB_TOKEN', setupGuide: 'Index open-source foundations, publish forkable `company.yaml` repos, and ship MVP code.' },
  { provider: 'mcp_server', label: 'External MCP Server (HTTP / Stdio)', category: 'mcp_browser', kind: 'mcp', authMode: 'mcp_http', defaultSecretRef: null, setupGuide: 'Attach any Model Context Protocol server (Linear, Notion, Supabase, Slack, custom internal tools).' },
  { provider: 'computer_use', label: 'Computer-Use Browser Seat', category: 'mcp_browser', kind: 'browser_seat', authMode: 'computer_use', defaultSecretRef: null, setupGuide: 'Supervised browser session for logging into accounts or running web workflows with no public API.' },
];

export interface PaletteBlock {
  id: string;
  kind: NodeKind;
  subtype: string;
  label: string;
  description: string;
  department?: Department;
  provider?: string;
}

/** Drag-and-drop palette blocks shown in the Mini-Company Visual Builder sidebar. */
export const PALETTE_BLOCKS: PaletteBlock[] = [
  // Senses (Information In)
  { id: 'sense_web', kind: 'sense', subtype: 'exa_watch', label: 'Web & News Watch', description: 'Search live web pages, announcements & filings via Exa.', provider: 'exa' },
  { id: 'sense_population', kind: 'sense', subtype: 'population_hunt', label: 'Population Needle Hunt', description: 'Work backwards from any population to find blatant unmet wants.' },
  { id: 'sense_social', kind: 'sense', subtype: 'social_intent', label: 'Social & Community Intent', description: 'Listen to Reddit, HN, X & LinkedIn asks and complaints.', provider: 'reddit' },
  { id: 'sense_reviews', kind: 'sense', subtype: 'competitor_reviews', label: 'Competitor Review Miner', description: 'Pull 1–3 star G2/Capterra complaints on incumbents.' },
  { id: 'sense_jean', kind: 'sense', subtype: 'jean_study', label: 'Jean Buyer Study', description: 'Digital Twins + AI-moderated interviews with real people.', provider: 'jean' },
  { id: 'mcp_custom', kind: 'mcp', subtype: 'mcp_server', label: 'Custom MCP Connector', description: 'Plug in any external MCP tool server (Linear, Notion, DB).', provider: 'mcp_server' },
  // Signal Filter
  { id: 'filter_intent', kind: 'signal_filter', subtype: 'intent_grader', label: 'Intent Grader (A/B/C)', description: 'Grades signals strictly on explicit intent + sourced URLs.' },
  // Agents (Employees)
  { id: 'agent_chief', kind: 'agent', subtype: 'chief-of-staff', label: 'CEO / Chief of Staff', description: 'Coordinates org chart, filters drafts against North Star & allocates budget.', department: 'executive' },
  { id: 'agent_researcher', kind: 'agent', subtype: 'market-scout', label: 'Market & Dossier Scout', description: 'Builds sourced account dossiers and verifies buyer fit.', department: 'research' },
  { id: 'agent_sdr', kind: 'agent', subtype: 'outbound-sdr', label: 'Free-Work & Breadcrumb SDR', description: 'Builds 4-slide free-work briefs + 60-word zero-hedge openers.', department: 'sales' },
  { id: 'agent_closer', kind: 'agent', subtype: 'booking-closer', label: 'Calendar Booking Closer', description: 'Answers prospect replies from true facts and books calls on calendar.', department: 'sales' },
  { id: 'agent_marketer', kind: 'agent', subtype: 'social-marketer', label: 'Brand & Social Voice Agent', description: 'Publishes in company style across X, Instagram, LinkedIn & Substack.', department: 'marketing' },
  { id: 'agent_builder', kind: 'agent', subtype: 'product-builder', label: 'Product & MVP Builder', description: 'Builds landing pages, interactive calculators & deployable app code.', department: 'product' },
  // Governance Gates
  { id: 'gate_swipe', kind: 'gate', subtype: 'tinder_swipe', label: 'Morning Swipe Gate', description: 'Holds external actions for 1-tap mobile swipe right/left review.' },
  { id: 'gate_earned', kind: 'gate', subtype: 'earned_autonomy', label: 'Earned-Autonomy Gate', description: 'Auto-releases low-risk actions after N clean human approvals.' },
  // Products & Hands (Actions Out)
  { id: 'product_site', kind: 'product', subtype: 'live_product', label: 'Live Site & Prototype', description: 'Hosted landing page, interactive tool, or working MVP app.' },
  { id: 'hand_email', kind: 'hand', subtype: 'email_fleet', label: 'Email & Contact Forms', description: 'Per-domain warmed email (Instantly/Gmail) + safe SMB contact forms.', provider: 'instantly' },
  { id: 'hand_calendar', kind: 'hand', subtype: 'calendar_booking', label: 'Calendar & Meet (/book)', description: 'Self-hosted Google Calendar/Meet booking page + Cal.com sync.', provider: 'google_workspace' },
  { id: 'hand_social', kind: 'hand', subtype: 'social_channels', label: 'X · Instagram · LinkedIn', description: 'Multi-channel social publishing & engagement.', provider: 'x' },
  { id: 'hand_stripe', kind: 'hand', subtype: 'stripe_checkout', label: 'Stripe Checkout (/pay)', description: 'HMAC-signed payment links, pilot invoices & revenue webhooks.', provider: 'stripe' },
  { id: 'hand_browser', kind: 'hand', subtype: 'computer_use', label: 'Computer-Use Browser Seat', description: 'Supervised browser agent for logins & non-API web tasks.', provider: 'computer_use' },
];

/** Zero-trust secret check: reports whether a connector's secret_ref is present in env without reading/returning the value. */
export function isSecretConfigured(secretRef: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!secretRef) return false;
  return Boolean(env[secretRef]?.trim());
}

export const defaultBookingConfig = (companyName: string) => ({
  timezone: 'America/Chicago',
  meetingTypes: [
    {
      slug: 'intro',
      title: `${companyName} · 15-Min Discovery & Walkthrough`,
      minutes: 15,
      bufferAfterMinutes: 10,
      minNoticeHours: 4,
      maxDaysAhead: 21,
      maxPerDay: 6,
      hours: {
        mon: ['09:00-12:00', '13:00-17:00'],
        tue: ['09:00-12:00', '13:00-17:00'],
        wed: ['09:00-12:00', '13:00-17:00'],
        thu: ['09:00-12:00', '13:00-17:00'],
        fri: ['09:00-12:00', '13:00-16:00'],
      },
      questions: [{ id: 'focus', label: 'What is the #1 workflow or bottleneck you want to solve?', required: false }],
    },
  ],
});

/**
 * Provision (or return existing) full Mini-Company OS state for a `tests.id` company:
 * Blueprint (North Star + Style Guide), Org Chart of Agents (with reporting lines & budgets),
 * Connectors, and the wired Drag-and-Drop Canvas Graph. Safe to repeat (idempotent).
 */
export async function ensureMiniCompany(
  testId: string,
  opts: {
    displayName?: string;
    tagline?: string;
    northStar?: string;
    styleGuide?: string;
    modelProvider?: CompanyBlueprint['model_provider'];
    buildMode?: CompanyBlueprint['build_mode'];
    autonomyMode?: CompanyBlueprint['autonomy_mode'];
    forkedFrom?: string | null;
  } = {},
): Promise<CompanyBlueprint> {
  const existing = await one<CompanyBlueprint>('SELECT * FROM company_blueprints WHERE test_id = ?', testId);
  if (existing) return existing;

  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);

  const displayName =
    (opts.displayName?.trim() || test.slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())).slice(0, 80);
  const tagline = (opts.tagline?.trim() || test.idea.slice(0, 140)).slice(0, 200);
  const northStar =
    opts.northStar?.trim() ||
    [
      `# ${displayName} — North Star`,
      '',
      `## Core Thesis`,
      test.idea,
      '',
      '## Primary Goal',
      'Validate real market pull by earning positive buyer replies, booking qualified discovery calls on the calendar, and collecting real revenue.',
      '',
      '## Non-Negotiable Guardrails',
      '- Only contact people with sourced evidence of fit or explicit intent.',
      '- Lead with genuine utility (preemptive free work or sharp, honest <60-word breadcrumbs).',
      '- Never invent customer logos, metrics, or sender credentials.',
      '- Every external message or spend passes the swipe gate until autonomy is earned.',
    ].join('\n');

  const styleGuide =
    opts.styleGuide?.trim() ||
    [
      `# ${displayName} — Brand Voice & Style`,
      '',
      '- **Tone:** Direct, peer-to-peer founder voice. Zero corporate jargon, zero hype words ("revolutionary", "synergy").',
      '- **Cold Email:** Plain text, under 60 words, cites one specific verified fact about their business, ends with one low-friction question and an easy opt-out.',
      '- **Social (X / LinkedIn / Instagram):** Specific numbers, concrete before/after workflow teardowns, opinionated and useful even if they never buy.',
    ].join('\n');

  const t = now();

  await tx(async () => {
    const inserted = await insertIfAbsent('company_blueprints', {
      test_id: test.id,
      workspace_id: test.workspace_id,
      display_name: displayName,
      tagline,
      north_star: northStar,
      style_guide: styleGuide,
      model_provider: opts.modelProvider ?? 'anthropic',
      model_smart: null,
      model_fast: null,
      model_base_url: null,
      build_mode: opts.buildMode ?? 'interactive_demo',
      autonomy_mode: opts.autonomyMode ?? 'review',
      heartbeat_enabled: 1,
      heartbeat_minutes: 60,
      public_agent_facts: 1,
      timezone: 'America/Chicago',
      digest_hour: 8,
      booking_config_json: JSON.stringify(defaultBookingConfig(displayName)),
      forked_from: opts.forkedFrom ?? null,
      created_at: t,
      updated_at: t,
    });
    if (!inserted) return;

    // Seed core connectors for this mini-company, auto-detecting configured env vars without copying secrets.
    const defaultProviders = ['exa', 'jean', 'instantly', 'google_workspace', 'stripe', 'x', 'instagram', 'linkedin', 'contact_forms'];
    const connectorIds = new Map<string, string>();
    for (const prov of defaultProviders) {
      const cat = CONNECTOR_CATALOG.find((c) => c.provider === prov)!;
      const cid = newId('con');
      connectorIds.set(prov, cid);
      const hasEnv = isSecretConfigured(cat.defaultSecretRef);
      const status: CompanyConnector['status'] =
        prov === 'contact_forms'
          ? 'connected'
          : hasEnv
            ? 'connected'
            : cat.authMode === 'computer_use'
              ? 'needs_browser_login'
              : 'disconnected';
      await insert('company_connectors', {
        id: cid,
        workspace_id: test.workspace_id,
        test_id: test.id,
        provider: cat.provider,
        kind: cat.kind,
        label: cat.label,
        status,
        auth_mode: cat.authMode,
        account_handle: null,
        config_json: JSON.stringify({ setupGuide: cat.setupGuide, loginUrl: cat.loginUrl ?? null }),
        secret_ref: cat.defaultSecretRef,
        last_checked_at: t,
        last_error: null,
        created_at: t,
        updated_at: t,
      });
    }

    // Seed the Mini-Company Org Chart (CEO -> Scout, SDR, Closer, Marketer, Product Builder).
    const chiefId = newId('agt');
    const scoutId = newId('agt');
    const sdrId = newId('agt');
    const closerId = newId('agt');
    const marketerId = newId('agt');
    const builderId = newId('agt');

    const agents: Omit<CompanyAgent, 'clean_approvals' | 'skipped_drafts' | 'spent_usd' | 'created_at' | 'updated_at'>[] = [
      {
        id: chiefId,
        test_id: test.id,
        workspace_id: test.workspace_id,
        slug: 'chief-of-staff',
        name: 'Chief of Staff',
        title: 'Autonomous CEO & Quality Gate',
        department: 'executive',
        reports_to_id: null,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: 'Aligns every agent action with the North Star, reviews queued drafts, and reallocates focus toward booked calls.',
        instructions: 'Review active signals, CRM progress, and pending drafts against the North Star and Style Guide. Reject generic or hedged outreach and prioritize actions that book real calls.',
        subscribe_signals_json: JSON.stringify(['call_booked', 'payment_paid', 'daily_review']),
        produce_actions_json: JSON.stringify(['chief_directive', 'crm_update']),
        connectors_json: JSON.stringify(['google_workspace', 'stripe']),
        schedule_cron: '45 8 * * *',
        heartbeat_minutes: 120,
        model_tier: 'smart',
        budget_usd: 2.0,
        autonomy: 'auto_internal',
        enabled: 1,
        pos_x: 520,
        pos_y: 60,
      },
      {
        id: scoutId,
        test_id: test.id,
        workspace_id: test.workspace_id,
        slug: 'signal-scout',
        name: 'Signal & Needle Scout',
        title: 'Head of Market Intelligence',
        department: 'research',
        reports_to_id: chiefId,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: 'Hunts high-intent buyer signals, population needles, and sourced account facts.',
        instructions: 'Search the target population and public channels for explicit, recent buyer pain. Every signal must cite a real URL; grade A only when explicit intent or a blatant bottleneck is verified.',
        subscribe_signals_json: JSON.stringify(['population_needle', 'web_search', 'social_intent']),
        produce_actions_json: JSON.stringify(['grade_signal', 'crm_update']),
        connectors_json: JSON.stringify(['exa', 'jean']),
        schedule_cron: '0 */4 * * *',
        heartbeat_minutes: 240,
        model_tier: 'fast',
        budget_usd: 1.5,
        autonomy: 'auto_internal',
        enabled: 1,
        pos_x: 310,
        pos_y: 170,
      },
      {
        id: sdrId,
        test_id: test.id,
        workspace_id: test.workspace_id,
        slug: 'outbound-sdr',
        name: 'Free-Work & Outbound SDR',
        title: 'Founding Account Executive',
        department: 'sales',
        reports_to_id: chiefId,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: 'Creates tailored 4-slide free-work briefs and 60-word zero-hedge breadcrumb openers for Grade-A/B accounts.',
        instructions: 'For each qualified signal or prospect, assemble a concrete 4-slide free-work brief grounded in their public facts, and draft a <60-word plain-text breadcrumb email or safe contact-form note.',
        subscribe_signals_json: JSON.stringify(['grade_a_signal', 'population_needle']),
        produce_actions_json: JSON.stringify(['free_work_gift', 'email_outreach', 'contact_form']),
        connectors_json: JSON.stringify(['instantly', 'contact_forms']),
        schedule_cron: null,
        heartbeat_minutes: 60,
        model_tier: 'smart',
        budget_usd: 2.5,
        autonomy: 'approval_required',
        enabled: 1,
        pos_x: 520,
        pos_y: 220,
      },
      {
        id: closerId,
        test_id: test.id,
        workspace_id: test.workspace_id,
        slug: 'booking-closer',
        name: 'Calendar Closer',
        title: 'Inbound & Reply Concierge',
        department: 'sales',
        reports_to_id: chiefId,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: 'Answers positive/question replies strictly from verified facts and books discovery calls on `/book/:slug`.',
        instructions: 'When a prospect replies with interest or a question, answer concisely using only true facts from the blueprint and offer 2 concrete open calendar times plus the `/book` link.',
        subscribe_signals_json: JSON.stringify(['inbound_reply', 'signup']),
        produce_actions_json: JSON.stringify(['reply_booking', 'crm_update']),
        connectors_json: JSON.stringify(['google_workspace', 'instantly']),
        schedule_cron: null,
        heartbeat_minutes: 15,
        model_tier: 'smart',
        budget_usd: 1.5,
        autonomy: 'approval_required',
        enabled: 1,
        pos_x: 520,
        pos_y: 350,
      },
      {
        id: marketerId,
        test_id: test.id,
        workspace_id: test.workspace_id,
        slug: 'social-marketer',
        name: 'Brand & Social Voice',
        title: 'Head of Content (X · IG · LinkedIn)',
        department: 'marketing',
        reports_to_id: chiefId,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: 'Turns research findings and workflow teardowns into native X threads, LinkedIn posts, and Instagram carousels.',
        instructions: 'Write in the company Style Guide. Turn real market insights and product demos into high-signal posts tailored separately for X, LinkedIn, and Instagram without clichés.',
        subscribe_signals_json: JSON.stringify(['market_insight', 'product_shipped']),
        produce_actions_json: JSON.stringify(['social_post']),
        connectors_json: JSON.stringify(['x', 'instagram', 'linkedin']),
        schedule_cron: '15 9 * * 1-5',
        heartbeat_minutes: 360,
        model_tier: 'smart',
        budget_usd: 1.5,
        autonomy: 'approval_required',
        enabled: 1,
        pos_x: 520,
        pos_y: 480,
      },
      {
        id: builderId,
        test_id: test.id,
        workspace_id: test.workspace_id,
        slug: 'product-builder',
        name: 'Product & MVP Builder',
        title: 'Founding Product Engineer',
        department: 'product',
        reports_to_id: chiefId,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: 'Builds and iterates on the live landing page, interactive workflow prototype, and MVP codebase from buyer feedback.',
        instructions: 'Ship honest, self-contained interactive tools and landing pages that let buyers experience the value immediately before booking a call or paying via Stripe.',
        subscribe_signals_json: JSON.stringify(['jean_feedback', 'call_feedback']),
        produce_actions_json: JSON.stringify(['code_release']),
        connectors_json: JSON.stringify(['stripe']),
        schedule_cron: null,
        heartbeat_minutes: null,
        model_tier: 'smart',
        budget_usd: 2.0,
        autonomy: 'approval_required',
        enabled: 1,
        pos_x: 310,
        pos_y: 410,
      },
    ];

    for (const a of agents) {
      await insert('company_agents', {
        ...a,
        spent_usd: 0,
        clean_approvals: 0,
        skipped_drafts: 0,
        created_at: t,
        updated_at: t,
      });
    }

    // Seed the Visual Drag-and-Drop Canvas Nodes & Edges!
    const nWeb = newId('nd');
    const nPop = newId('nd');
    const nJean = newId('nd');
    const nFilter = newId('nd');
    const nChief = newId('nd');
    const nScout = newId('nd');
    const nSdr = newId('nd');
    const nCloser = newId('nd');
    const nMarketer = newId('nd');
    const nBuilder = newId('nd');
    const nSwipe = newId('nd');
    const nSite = newId('nd');
    const nEmail = newId('nd');
    const nCal = newId('nd');
    const nSocial = newId('nd');
    const nStripe = newId('nd');

    const nodes: Omit<CanvasNode, 'created_at' | 'updated_at'>[] = [
      { id: nWeb, test_id: test.id, workspace_id: test.workspace_id, kind: 'sense', subtype: 'exa_watch', label: 'Web & Filings Watch', ref_id: connectorIds.get('exa') ?? null, pos_x: 40, pos_y: 100, config_json: '{}', status: 'ready' },
      { id: nPop, test_id: test.id, workspace_id: test.workspace_id, kind: 'sense', subtype: 'population_hunt', label: 'Population Needle Hunt', ref_id: null, pos_x: 40, pos_y: 220, config_json: '{}', status: 'ready' },
      { id: nJean, test_id: test.id, workspace_id: test.workspace_id, kind: 'sense', subtype: 'jean_study', label: 'Jean Buyer Panel', ref_id: connectorIds.get('jean') ?? null, pos_x: 40, pos_y: 350, config_json: '{}', status: 'ready' },
      { id: nScout, test_id: test.id, workspace_id: test.workspace_id, kind: 'agent', subtype: 'market-scout', label: 'Signal & Needle Scout', ref_id: scoutId, pos_x: 260, pos_y: 160, config_json: '{}', status: 'ready' },
      { id: nFilter, test_id: test.id, workspace_id: test.workspace_id, kind: 'signal_filter', subtype: 'intent_grader', label: 'Intent Grader (A/B/C)', ref_id: null, pos_x: 260, pos_y: 280, config_json: '{}', status: 'ready' },
      { id: nBuilder, test_id: test.id, workspace_id: test.workspace_id, kind: 'agent', subtype: 'product-builder', label: 'Product & MVP Builder', ref_id: builderId, pos_x: 260, pos_y: 410, config_json: '{}', status: 'ready' },
      { id: nChief, test_id: test.id, workspace_id: test.workspace_id, kind: 'agent', subtype: 'chief-of-staff', label: 'CEO / Chief of Staff', ref_id: chiefId, pos_x: 500, pos_y: 60, config_json: '{}', status: 'ready' },
      { id: nSdr, test_id: test.id, workspace_id: test.workspace_id, kind: 'agent', subtype: 'outbound-sdr', label: 'Free-Work & Outbound SDR', ref_id: sdrId, pos_x: 500, pos_y: 200, config_json: '{}', status: 'ready' },
      { id: nCloser, test_id: test.id, workspace_id: test.workspace_id, kind: 'agent', subtype: 'booking-closer', label: 'Calendar Closer', ref_id: closerId, pos_x: 500, pos_y: 330, config_json: '{}', status: 'ready' },
      { id: nMarketer, test_id: test.id, workspace_id: test.workspace_id, kind: 'agent', subtype: 'social-marketer', label: 'Brand & Social Voice', ref_id: marketerId, pos_x: 500, pos_y: 460, config_json: '{}', status: 'ready' },
      { id: nSwipe, test_id: test.id, workspace_id: test.workspace_id, kind: 'gate', subtype: 'tinder_swipe', label: 'Morning Swipe Gate', ref_id: null, pos_x: 750, pos_y: 280, config_json: '{}', status: 'ready' },
      { id: nSite, test_id: test.id, workspace_id: test.workspace_id, kind: 'product', subtype: 'live_product', label: 'Live Site & Prototype', ref_id: null, pos_x: 980, pos_y: 90, config_json: '{}', status: 'ready' },
      { id: nEmail, test_id: test.id, workspace_id: test.workspace_id, kind: 'hand', subtype: 'email_fleet', label: 'Email & Contact Forms', ref_id: connectorIds.get('instantly') ?? null, pos_x: 980, pos_y: 200, config_json: '{}', status: 'ready' },
      { id: nCal, test_id: test.id, workspace_id: test.workspace_id, kind: 'hand', subtype: 'calendar_booking', label: 'Calendar & Meet (/book)', ref_id: connectorIds.get('google_workspace') ?? null, pos_x: 980, pos_y: 310, config_json: '{}', status: 'ready' },
      { id: nSocial, test_id: test.id, workspace_id: test.workspace_id, kind: 'hand', subtype: 'social_channels', label: 'X · Instagram · LinkedIn', ref_id: connectorIds.get('x') ?? null, pos_x: 980, pos_y: 420, config_json: '{}', status: 'ready' },
      { id: nStripe, test_id: test.id, workspace_id: test.workspace_id, kind: 'hand', subtype: 'stripe_checkout', label: 'Stripe Checkout (/pay)', ref_id: connectorIds.get('stripe') ?? null, pos_x: 980, pos_y: 530, config_json: '{}', status: 'ready' },
    ];

    for (const nd of nodes) {
      await insert('company_canvas_nodes', { ...nd, created_at: t, updated_at: t });
    }

    const edges: [string, string, EdgeKind, string?][] = [
      [nWeb, nScout, 'signal', 'pages'],
      [nPop, nScout, 'signal', 'needles'],
      [nScout, nFilter, 'signal', 'sourced facts'],
      [nFilter, nSdr, 'signal', 'Grade A/B'],
      [nJean, nBuilder, 'signal', 'buyer language'],
      [nChief, nSdr, 'reports_to', 'directs'],
      [nChief, nCloser, 'reports_to', 'directs'],
      [nChief, nMarketer, 'reports_to', 'directs'],
      [nBuilder, nSwipe, 'approval', 'release'],
      [nSdr, nSwipe, 'approval', 'brief + opener'],
      [nCloser, nSwipe, 'approval', 'slot reply'],
      [nMarketer, nSwipe, 'approval', 'posts'],
      [nSwipe, nSite, 'action', 'publish'],
      [nSwipe, nEmail, 'action', 'send'],
      [nSwipe, nCal, 'action', 'book'],
      [nSwipe, nSocial, 'action', 'post'],
      [nSite, nStripe, 'flow', 'checkout'],
    ];
    for (const [from, to, kind, label] of edges) {
      await insert('company_canvas_edges', {
        id: newId('edg'),
        test_id: test.id,
        workspace_id: test.workspace_id,
        from_node_id: from,
        to_node_id: to,
        edge_kind: kind,
        label: label ?? null,
        created_at: t,
      });
    }
  });

  return (await one<CompanyBlueprint>('SELECT * FROM company_blueprints WHERE test_id = ?', testId))!;
}

/** Read the entire Mini-Company OS snapshot (blueprint, org-chart agents, connectors, canvas graph, counts). */
export async function getMiniCompanyGraph(testId: string) {
  const blueprint = await ensureMiniCompany(testId);
  const [test, agents, connectors, nodes, edges, signalsCount, crmCount, memories, swipeWaiting] = await Promise.all([
    getTest(testId),
    all<CompanyAgent>('SELECT * FROM company_agents WHERE test_id = ? ORDER BY created_at, id', testId),
    all<CompanyConnector>('SELECT * FROM company_connectors WHERE test_id = ? OR (workspace_id = ? AND test_id IS NULL) ORDER BY created_at, id', testId, blueprint.workspace_id),
    all<CanvasNode>('SELECT * FROM company_canvas_nodes WHERE test_id = ? ORDER BY created_at, id', testId),
    all<CanvasEdge>('SELECT * FROM company_canvas_edges WHERE test_id = ? ORDER BY created_at, id', testId),
    one<{ n: number }>('SELECT COUNT(*)::int AS n FROM company_signals WHERE test_id = ?', testId),
    one<{ n: number }>('SELECT COUNT(*)::int AS n FROM company_crm_contacts WHERE test_id = ?', testId),
    all<{ id: string; kind: string; agent_slug: string | null; rule_text: string; source: string; created_at: string }>(
      'SELECT id, kind, agent_slug, rule_text, source, created_at FROM company_memories WHERE test_id = ? ORDER BY created_at DESC LIMIT 30',
      testId,
    ),
    one<{ n: number }>("SELECT COUNT(*)::int AS n FROM swipe_items WHERE test_id = ? AND status = 'waiting'", testId),
  ]);

  return {
    test,
    blueprint,
    agents,
    connectors: connectors.map((c) => ({
      ...c,
      secretConfigured: isSecretConfigured(c.secret_ref),
    })),
    canvas: { nodes, edges },
    counts: {
      signals: signalsCount?.n ?? 0,
      crmContacts: crmCount?.n ?? 0,
      swipeWaiting: swipeWaiting?.n ?? 0,
    },
    memories,
    palette: PALETTE_BLOCKS,
    connectorCatalog: CONNECTOR_CATALOG,
  };
}

/** Drop a new building block onto the Mini-Company Canvas (also creates backing agent or connector when appropriate). */
export async function addCanvasBlock(
  testId: string,
  input: {
    kind: NodeKind;
    subtype: string;
    label?: string;
    posX: number;
    posY: number;
    department?: Department;
    instructions?: string;
    mcpUrl?: string;
    provider?: string;
  },
): Promise<{ node: CanvasNode; agent?: CompanyAgent; connector?: CompanyConnector }> {
  const bp = await ensureMiniCompany(testId);
  const block = PALETTE_BLOCKS.find((b) => b.kind === input.kind && b.subtype === input.subtype);
  const label = (input.label?.trim() || block?.label || input.subtype).slice(0, 80);
  const posX = Math.max(0, Math.min(2400, Math.round(input.posX)));
  const posY = Math.max(0, Math.min(1800, Math.round(input.posY)));
  const t = now();

  let refId: string | null = null;
  let createdAgent: CompanyAgent | undefined;
  let createdConnector: CompanyConnector | undefined;

  await tx(async () => {
    if (input.kind === 'agent') {
      const baseSlug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'custom-agent';
      let slug = baseSlug;
      for (let i = 2; await one('SELECT 1 AS x FROM company_agents WHERE test_id = ? AND slug = ?', testId, slug); i++) {
        slug = `${baseSlug}-${i}`;
      }
      const chief = await one<{ id: string }>("SELECT id FROM company_agents WHERE test_id = ? AND slug = 'chief-of-staff'", testId);
      const aid = newId('agt');
      refId = aid;
      await insert('company_agents', {
        id: aid,
        test_id: testId,
        workspace_id: bp.workspace_id,
        slug,
        name: label,
        title: block?.description?.slice(0, 80) || 'Custom Autonomous Agent',
        department: input.department ?? block?.department ?? 'operations',
        reports_to_id: chief?.id ?? null,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: block?.description || `Custom ${label} agent for ${bp.display_name}.`,
        instructions:
          input.instructions?.trim() ||
          `Operate as ${label} for ${bp.display_name}. Follow the company North Star and Style Guide strictly, ground every factual claim in a verified source URL, and queue external actions to the Swipe Gate.`,
        subscribe_signals_json: '[]',
        produce_actions_json: JSON.stringify(['email_outreach', 'social_post']),
        connectors_json: '[]',
        schedule_cron: null,
        heartbeat_minutes: 60,
        model_tier: 'smart',
        budget_usd: 2.0,
        spent_usd: 0,
        autonomy: 'approval_required',
        enabled: 1,
        clean_approvals: 0,
        skipped_drafts: 0,
        pos_x: posX,
        pos_y: posY,
        created_at: t,
        updated_at: t,
      });
      createdAgent = await one<CompanyAgent>('SELECT * FROM company_agents WHERE id = ?', aid);
    } else if (input.kind === 'mcp' || input.provider) {
      const prov = input.provider || (input.kind === 'mcp' ? 'mcp_server' : input.subtype);
      const cat = CONNECTOR_CATALOG.find((c) => c.provider === prov);
      const cid = newId('con');
      refId = cid;
      await insert('company_connectors', {
        id: cid,
        workspace_id: bp.workspace_id,
        test_id: testId,
        provider: prov,
        kind: input.kind === 'mcp' ? 'mcp' : (cat?.kind ?? 'both'),
        label,
        status: input.mcpUrl ? 'connected' : isSecretConfigured(cat?.defaultSecretRef) ? 'connected' : 'disconnected',
        auth_mode: input.kind === 'mcp' ? 'mcp_http' : (cat?.authMode ?? 'api_key'),
        account_handle: input.mcpUrl?.trim() || null,
        config_json: JSON.stringify({ mcpUrl: input.mcpUrl?.trim() || null, setupGuide: cat?.setupGuide ?? '' }),
        secret_ref: cat?.defaultSecretRef ?? null,
        last_checked_at: t,
        last_error: null,
        created_at: t,
        updated_at: t,
      });
      createdConnector = await one<CompanyConnector>('SELECT * FROM company_connectors WHERE id = ?', cid);
    }

    const nid = newId('nd');
    await insert('company_canvas_nodes', {
      id: nid,
      test_id: testId,
      workspace_id: bp.workspace_id,
      kind: input.kind,
      subtype: input.subtype,
      label,
      ref_id: refId,
      pos_x: posX,
      pos_y: posY,
      config_json: JSON.stringify({ mcpUrl: input.mcpUrl ?? null }),
      status: 'ready',
      created_at: t,
      updated_at: t,
    });
  });

  const node = (await one<CanvasNode>('SELECT * FROM company_canvas_nodes WHERE test_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', testId))!;
  return { node, agent: createdAgent, connector: createdConnector };
}

export async function moveCanvasNode(testId: string, nodeId: string, posX: number, posY: number): Promise<boolean> {
  const x = Math.max(0, Math.min(2400, Math.round(posX)));
  const y = Math.max(0, Math.min(1800, Math.round(posY)));
  const nd = await one<CanvasNode>('SELECT * FROM company_canvas_nodes WHERE id = ? AND test_id = ?', nodeId, testId);
  if (!nd) return false;
  await update('company_canvas_nodes', nodeId, { pos_x: x, pos_y: y, updated_at: now() });
  if (nd.kind === 'agent' && nd.ref_id) {
    await run('UPDATE company_agents SET pos_x = ?, pos_y = ?, updated_at = ? WHERE id = ? AND test_id = ?', x, y, now(), nd.ref_id, testId);
  }
  return true;
}

/** Wire two nodes on the Drag-and-Drop Canvas and synchronize underlying agent org-chart / connector subscriptions! */
export async function connectCanvasNodes(
  testId: string,
  fromNodeId: string,
  toNodeId: string,
  edgeKind?: EdgeKind,
  label?: string,
): Promise<CanvasEdge> {
  if (fromNodeId === toNodeId) throw new Error('Cannot wire a node to itself.');
  const [fromNode, toNode] = await Promise.all([
    one<CanvasNode>('SELECT * FROM company_canvas_nodes WHERE id = ? AND test_id = ?', fromNodeId, testId),
    one<CanvasNode>('SELECT * FROM company_canvas_nodes WHERE id = ? AND test_id = ?', toNodeId, testId),
  ]);
  if (!fromNode || !toNode) throw new Error('Both canvas nodes must belong to this company.');

  const inferredKind: EdgeKind =
    edgeKind ??
    (fromNode.kind === 'agent' && toNode.kind === 'agent'
      ? 'reports_to'
      : fromNode.kind === 'sense' || fromNode.kind === 'signal_filter'
        ? 'signal'
        : toNode.kind === 'gate'
          ? 'approval'
          : 'action');

  const eid = newId('edg');
  await tx(async () => {
    await insertIfAbsent('company_canvas_edges', {
      id: eid,
      test_id: testId,
      workspace_id: fromNode.workspace_id,
      from_node_id: fromNodeId,
      to_node_id: toNodeId,
      edge_kind: inferredKind,
      label: label?.trim().slice(0, 60) || inferredKind,
      created_at: now(),
    });

    // Synchronize runtime behavior with visual wiring!
    if (inferredKind === 'reports_to' && fromNode.ref_id && toNode.ref_id) {
      await run('UPDATE company_agents SET reports_to_id = ?, updated_at = ? WHERE id = ? AND test_id = ?', fromNode.ref_id, now(), toNode.ref_id, testId);
    }
    if ((fromNode.kind === 'mcp' || fromNode.kind === 'sense') && toNode.kind === 'agent' && toNode.ref_id) {
      const ag = await one<CompanyAgent>('SELECT connectors_json, subscribe_signals_json FROM company_agents WHERE id = ?', toNode.ref_id);
      if (ag) {
        const subs = new Set<string>(JSON.parse(ag.subscribe_signals_json || '[]'));
        subs.add(fromNode.subtype);
        await update('company_agents', toNode.ref_id, { subscribe_signals_json: JSON.stringify([...subs]), updated_at: now() });
      }
    }
    if (fromNode.kind === 'agent' && (toNode.kind === 'hand' || toNode.kind === 'mcp') && fromNode.ref_id) {
      const ag = await one<CompanyAgent>('SELECT connectors_json FROM company_agents WHERE id = ?', fromNode.ref_id);
      if (ag) {
        const cons = new Set<string>(JSON.parse(ag.connectors_json || '[]'));
        cons.add(toNode.subtype);
        await update('company_agents', fromNode.ref_id, { connectors_json: JSON.stringify([...cons]), updated_at: now() });
      }
    }
  });

  return (await one<CanvasEdge>(
    'SELECT * FROM company_canvas_edges WHERE test_id = ? AND from_node_id = ? AND to_node_id = ? AND edge_kind = ?',
    testId,
    fromNodeId,
    toNodeId,
    inferredKind,
  ))!;
}

export async function removeCanvasNode(testId: string, nodeId: string): Promise<boolean> {
  const nd = await one<CanvasNode>('SELECT * FROM company_canvas_nodes WHERE id = ? AND test_id = ?', nodeId, testId);
  if (!nd) return false;
  await tx(async () => {
    await run('DELETE FROM company_canvas_nodes WHERE id = ? AND test_id = ?', nodeId, testId);
    if (nd.kind === 'agent' && nd.ref_id) {
      await run('UPDATE company_agents SET enabled = 0, updated_at = ? WHERE id = ? AND test_id = ?', now(), nd.ref_id, testId);
    }
  });
  return true;
}

export async function removeCanvasEdge(testId: string, edgeId: string): Promise<boolean> {
  return (await run('DELETE FROM company_canvas_edges WHERE id = ? AND test_id = ?', edgeId, testId)) > 0;
}

/**
 * MIT Media Lab Project NANDA `AgentFacts` & A2A discovery card for a Mini-Company.
 * Published at `/c/:slug/agent-facts.json` (and listed in `/.well-known/agent-facts.json`) when `public_agent_facts = 1`.
 * Contains zero PII and zero credentials.
 */
export async function buildCompanyAgentFacts(testId: string) {
  const bp = await one<CompanyBlueprint>('SELECT * FROM company_blueprints WHERE test_id = ?', testId);
  const test = await getTest(testId);
  if (!bp || !test || !bp.public_agent_facts) return null;
  const [hyp, agents, page] = await Promise.all([
    getActiveHypothesis(test.id),
    all<CompanyAgent>('SELECT slug, name, title, department, role_summary FROM company_agents WHERE test_id = ? AND enabled = 1 ORDER BY created_at', test.id),
    one<{ slug: string }>("SELECT slug FROM pages WHERE test_id = ? AND status != 'retired' ORDER BY created_at DESC LIMIT 1", test.id),
  ]);

  return {
    schema: 'https://projectnanda.org/schemas/agent-facts/v1',
    protocol: 'nanda-agentfacts/1.0',
    a2a_compatible: true,
    id: `urn:pivot:company:${test.slug}`,
    slug: test.slug,
    name: bp.display_name,
    tagline: bp.tagline,
    offer: hyp?.offer ?? test.idea,
    target_customer: hyp?.icp.summary ?? null,
    endpoints: {
      landing_page: page ? pageUrl(page.slug) : null,
      booking_url: `${config.publicBaseUrl}/book/${encodeURIComponent(test.slug)}`,
      agent_facts: `${config.publicBaseUrl}/c/${encodeURIComponent(test.slug)}/agent-facts.json`,
    },
    capabilities: [
      'discovery_call_booking',
      'free_work_audit',
      ...(bp.build_mode !== 'sell_first' ? ['interactive_prototype'] : []),
    ],
    organization: {
      autonomy_mode: bp.autonomy_mode,
      agents: agents.map((a) => ({
        slug: a.slug,
        name: a.name,
        title: a.title,
        department: a.department,
        capability: a.role_summary,
      })),
    },
    governance: {
      human_oversight: bp.autonomy_mode !== 'auto',
      synthetic_evidence_separated: true,
      pii_exposed: false,
    },
    updated_at: bp.updated_at,
  };
}
