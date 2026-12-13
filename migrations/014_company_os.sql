-- Company in a Box: the open-source "Company in a Box" runtime schema.
-- Synthesizes Pivot's durable state-machine & effects ledger with:
--   * Drag-and-drop executable Mini-Company Canvas (nodes & wires: Senses -> Signals -> Agents -> Gates -> Hands)
--   * Paperclip-inspired Agent Org Chart (reports_to_id, per-agent budget_usd/spent_usd, BYO-agent adapters, heartbeats)
--   * MIT Project NANDA AgentFacts & A2A public discovery
--   * YC QM / OneCLI zero-trust connector secret_ref broker & external MCP hub
--   * Population-backwards ("Follow the Money") 2-stage needle funnel
--   * Intent-graded signals, per-company CRM Warm Graph, taste memory, free-work decks, safe contact forms,
--     native Google Calendar/Meet booking (/book/:slug), HMAC Stripe checkout (/pay/:token), 3-tier MVP artifacts,
--     supervised computer-use login handoffs, and the 1-person Morning Tinder-Swipe Deck (/review).

-- 1. Accounts, sessions & workspace roles (works locally with zero login, or hosted with sign-in).
CREATE TABLE os_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,                         -- scrypt salt:hash; NULL for OAuth-only users
  google_sub TEXT UNIQUE,
  avatar_url TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE os_workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES os_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE os_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES os_users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,            -- sha256 of session token; raw token never stored
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_os_sessions_user ON os_sessions(user_id, revoked_at);

-- 2. Mini-Company Blueprint: North Star, voice/style, model runner, autonomy, NANDA discovery & genome.
CREATE TABLE company_blueprints (
  test_id TEXT PRIMARY KEY REFERENCES tests(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  north_star TEXT NOT NULL,
  style_guide TEXT NOT NULL,
  model_provider TEXT NOT NULL DEFAULT 'anthropic' CHECK (model_provider IN ('anthropic', 'openai', 'gemini', 'openai_compatible')),
  model_smart TEXT,
  model_fast TEXT,
  model_base_url TEXT,
  build_mode TEXT NOT NULL DEFAULT 'sell_first' CHECK (build_mode IN ('sell_first', 'interactive_demo', 'full_mvp')),
  autonomy_mode TEXT NOT NULL DEFAULT 'review' CHECK (autonomy_mode IN ('review', 'earned', 'auto')),
  heartbeat_enabled INTEGER NOT NULL DEFAULT 1,
  heartbeat_minutes INTEGER NOT NULL DEFAULT 60,
  public_agent_facts INTEGER NOT NULL DEFAULT 1,
  timezone TEXT NOT NULL DEFAULT 'America/Chicago',
  digest_hour INTEGER NOT NULL DEFAULT 8,
  booking_config_json TEXT NOT NULL DEFAULT '{}',
  forked_from TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_blueprints_ws ON company_blueprints(workspace_id, updated_at DESC);

-- 3. Universal Connectors & External MCP Hub (zero-trust secret_ref broker: raw keys never enter prompts or exports).
CREATE TABLE company_connectors (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT REFERENCES tests(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sense', 'hand', 'both', 'mcp', 'infra', 'browser_seat')),
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'connected', 'needs_browser_login', 'error')),
  auth_mode TEXT NOT NULL DEFAULT 'api_key' CHECK (auth_mode IN ('api_key', 'oauth', 'mcp_http', 'mcp_stdio', 'computer_use', 'webhook')),
  account_handle TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  secret_ref TEXT,                            -- env var or local vault key name; never a raw secret
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_connectors_company ON company_connectors(workspace_id, test_id, provider);

-- 4. Composable Custom Agents / Employees (Org Chart reporting lines, per-agent budgets, BYO-agent adapters).
CREATE TABLE company_agents (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL CHECK (department IN ('executive', 'research', 'sales', 'marketing', 'product', 'operations')),
  reports_to_id TEXT REFERENCES company_agents(id) ON DELETE SET NULL,
  adapter_kind TEXT NOT NULL DEFAULT 'builtin_llm' CHECK (adapter_kind IN ('builtin_llm', 'mcp_tool', 'http_webhook', 'computer_use')),
  adapter_config_json TEXT NOT NULL DEFAULT '{}',
  role_summary TEXT NOT NULL,
  instructions TEXT NOT NULL,
  subscribe_signals_json TEXT NOT NULL DEFAULT '[]',
  produce_actions_json TEXT NOT NULL DEFAULT '[]',
  connectors_json TEXT NOT NULL DEFAULT '[]',
  schedule_cron TEXT,
  heartbeat_minutes INTEGER,
  model_tier TEXT NOT NULL DEFAULT 'smart',
  budget_usd DOUBLE PRECISION NOT NULL DEFAULT 2.0,
  spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  autonomy TEXT NOT NULL DEFAULT 'approval_required' CHECK (autonomy IN ('approval_required', 'earned_auto', 'auto_internal')),
  enabled INTEGER NOT NULL DEFAULT 1,
  clean_approvals INTEGER NOT NULL DEFAULT 0,
  skipped_drafts INTEGER NOT NULL DEFAULT 0,
  pos_x INTEGER NOT NULL DEFAULT 0,
  pos_y INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (test_id, slug)
);
CREATE INDEX idx_agents_company ON company_agents(test_id, enabled);

CREATE TABLE company_agent_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES company_agents(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  signal_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed')),
  summary TEXT,
  output_json TEXT,
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_agent_runs_test ON company_agent_runs(test_id, created_at DESC);

-- 5. Drag-and-Drop Visual Mini-Company Canvas (executable graph of Senses, Signal Filters, Agents, Gates & Hands).
CREATE TABLE company_canvas_nodes (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('sense', 'signal_filter', 'agent', 'gate', 'hand', 'product', 'mcp')),
  subtype TEXT NOT NULL,
  label TEXT NOT NULL,
  ref_id TEXT,                                -- links to company_agents.id, company_connectors.id, or product_artifacts.id
  pos_x INTEGER NOT NULL DEFAULT 80,
  pos_y INTEGER NOT NULL DEFAULT 80,
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_canvas_nodes_test ON company_canvas_nodes(test_id);

CREATE TABLE company_canvas_edges (
  id TEXT PRIMARY KEY,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  from_node_id TEXT NOT NULL REFERENCES company_canvas_nodes(id) ON DELETE CASCADE,
  to_node_id TEXT NOT NULL REFERENCES company_canvas_nodes(id) ON DELETE CASCADE,
  edge_kind TEXT NOT NULL DEFAULT 'flow' CHECK (edge_kind IN ('flow', 'signal', 'action', 'approval', 'reports_to')),
  label TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, from_node_id, to_node_id, edge_kind)
);
CREATE INDEX idx_canvas_edges_test ON company_canvas_edges(test_id);

-- 6. Population-Backwards ("Follow the Money") Needle Funnel & Graded Intent Signals.
CREATE TABLE population_hunts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT REFERENCES tests(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  population_query TEXT NOT NULL,
  geography TEXT,
  entity_count INTEGER NOT NULL DEFAULT 0,
  needles_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'triaging', 'verifying', 'distilled', 'failed')),
  wedges_json TEXT NOT NULL DEFAULT '[]',
  cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_pop_hunts_ws ON population_hunts(workspace_id, created_at DESC);

CREATE TABLE population_entities (
  id TEXT PRIMARY KEY,
  hunt_id TEXT NOT NULL REFERENCES population_hunts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  domain TEXT,
  category TEXT,
  location TEXT,
  decision_maker TEXT,
  decision_maker_title TEXT,
  contact_email TEXT,
  contact_form_url TEXT,
  triage_hypothesis TEXT,
  search_query TEXT,
  verdict TEXT NOT NULL DEFAULT 'pending' CHECK (verdict IN ('pending', 'needle_found', 'weak_signals_only', 'nothing_found')),
  needle_summary TEXT,
  source_url TEXT,
  source_title TEXT,
  blatancy_score INTEGER,
  deliverability_score INTEGER,
  bespoke_hook TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_pop_entities_hunt ON population_entities(hunt_id, verdict);

CREATE TABLE company_signals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  grade TEXT NOT NULL CHECK (grade IN ('A', 'B', 'C', 'noise')),
  has_explicit_intent INTEGER NOT NULL DEFAULT 0,
  actor_name TEXT,
  actor_role TEXT,
  actor_company TEXT,
  actor_domain TEXT,
  actor_email TEXT,
  title TEXT NOT NULL,
  evidence_quote TEXT NOT NULL,
  source_url TEXT,
  why_now TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'routed', 'acted', 'dismissed')),
  routed_agent_id TEXT,
  dedupe_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, dedupe_key)
);
CREATE INDEX idx_signals_company ON company_signals(test_id, grade, status, created_at DESC);

-- 7. Built-in Per-Company CRM (Stigmergic Shared Blackboard & Warm Graph) + Taste / Episodic Memory.
CREATE TABLE company_crm_contacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  name TEXT,
  title TEXT,
  company TEXT,
  domain TEXT,
  email TEXT,
  social_handle TEXT,
  warmth TEXT NOT NULL DEFAULT 'cold' CHECK (warmth IN ('cold', 'gifted', 'warm', 'in_conversation', 'call_booked', 'customer', 'do_not_contact')),
  deal_value_cents INTEGER NOT NULL DEFAULT 0,
  next_step TEXT,
  notes_json TEXT NOT NULL DEFAULT '[]',
  last_touch_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (test_id, dedupe_key)
);
CREATE INDEX idx_crm_company ON company_crm_contacts(test_id, warmth, updated_at DESC);

CREATE TABLE company_memories (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  agent_slug TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('swipe_feedback', 'chief_directive', 'market_fact', 'voice_rule')),
  rule_text TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_memories_company ON company_memories(test_id, kind, created_at DESC);

-- 8. Preemptive "Free Work" Executive Mini-Decks (/briefs/:token) & Safe SMB Contact Forms.
CREATE TABLE free_work_briefs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  prospect_id TEXT REFERENCES prospects(id) ON DELETE SET NULL,
  token TEXT NOT NULL UNIQUE,
  target_org TEXT NOT NULL,
  target_person TEXT,
  headline TEXT NOT NULL,
  subheadline TEXT NOT NULL,
  slides_json TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '[]',
  cta_label TEXT NOT NULL DEFAULT 'Book a 15-minute walkthrough',
  cta_url TEXT,
  views_count INTEGER NOT NULL DEFAULT 0,
  first_viewed_at TEXT,
  last_viewed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_briefs_test ON free_work_briefs(test_id, created_at DESC);

CREATE TABLE contact_forms (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  page_url TEXT NOT NULL,
  site_kind TEXT NOT NULL DEFAULT 'company' CHECK (site_kind IN ('company', 'personal', 'solo_consultant')),
  status TEXT NOT NULL CHECK (status IN ('usable', 'captcha_blocked', 'robots_disallowed', 'terms_restricted', 'no_form')),
  mailto_email TEXT,
  fields_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT,
  last_submitted_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, page_url)
);

-- 9. Native Self-Hosted Booking Engine (/book/:slug), HMAC Stripe Checkout (/pay/:token), Product Artifacts & Operator Tasks.
CREATE TABLE native_bookings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  meeting_slug TEXT NOT NULL,
  attendee_name TEXT NOT NULL,
  attendee_email_hash TEXT NOT NULL,
  company_name TEXT,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  timezone TEXT NOT NULL,
  notes TEXT,
  meet_url TEXT,
  gcal_event_id TEXT,
  variant_id TEXT REFERENCES variants(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'booked' CHECK (state IN ('booked', 'cancelled', 'moved')),
  dossier_md TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_native_bookings_test ON native_bookings(test_id, state, starts_at);

CREATE TABLE billing_invoices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'usd',
  kind TEXT NOT NULL DEFAULT 'pilot' CHECK (kind IN ('pilot', 'deposit', 'subscription', 'consultation')),
  stripe_session_id TEXT,
  stripe_payment_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'invoiced', 'paid', 'void')),
  paid_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_billing_test ON billing_invoices(test_id, status);

CREATE TABLE product_artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  tier TEXT NOT NULL CHECK (tier IN ('sell_first', 'interactive_demo', 'full_mvp')),
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  spec_json TEXT NOT NULL DEFAULT '{}',
  html_bundle TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '{}',
  deploy_url TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live', 'retired')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_artifacts_test ON product_artifacts(test_id, created_at DESC);

CREATE TABLE operator_tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT REFERENCES tests(id) ON DELETE CASCADE,
  connector_id TEXT REFERENCES company_connectors(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('login_handoff', 'account_setup', 'web_workflow')),
  title TEXT NOT NULL,
  target_url TEXT NOT NULL,
  instructions TEXT NOT NULL,
  allowed_domains_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'awaiting_login' CHECK (status IN ('awaiting_login', 'queued', 'running', 'completed', 'blocked')),
  live_view_note TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 10. Unified Tinder-Swipe Morning Deck & Above-the-Line Notification Log.
CREATE TABLE swipe_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES company_agents(id) ON DELETE SET NULL,
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('email_outreach', 'reply_booking', 'social_post', 'free_work_gift', 'spend_quote', 'code_release', 'contact_form')),
  channel TEXT NOT NULL,
  recipient TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  why TEXT NOT NULL,
  evidence_url TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'skipped', 'later')),
  skip_reason TEXT,
  edited_body TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_swipe_ws_status ON swipe_items(workspace_id, status, created_at DESC);

CREATE TABLE above_line_alerts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  test_id TEXT REFERENCES tests(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('call_booked', 'positive_reply', 'payment_paid', 'signup', 'urgent_blocker')),
  headline TEXT NOT NULL,
  detail TEXT NOT NULL,
  delivered_channels_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_alerts_ws ON above_line_alerts(workspace_id, created_at DESC);
