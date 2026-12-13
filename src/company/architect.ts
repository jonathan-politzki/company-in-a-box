// Company in a Box Brain-Dump Decomposer, Conversational Mini-Company Architect & Custom Agent Runner.
//
// 1. decomposeBrainDump(): turns a messy 5,000-word voice note or rant into 1..10 autonomous Mini-Companies,
//    each initialized with its own North Star, Style Guide, Org Chart of Custom Agents, Connectors & Canvas.
// 2. architectMiniCompany(): lets anyone build or rewire a Mini-Company just by talking in plain English.
// 3. runCompanyAgent(): executes any agent in the org chart (built-in LLM, external MCP tool, HTTP webhook,
//    or supervised Computer-Use task), enforces per-agent USD budgets, injects taste memories from past swipes,
//    and queues outbound drafts/posts/gifts into the unified Tinder-Swipe Deck.

import { z } from 'zod';
import { all, getTest, insert, insertIfAbsent, newId, now, one, run, tx, update } from '../core/db';
import { createTest } from '../core/engine';
import { request } from '../core/http';
import { generateJson as defaultGenerateJson, type CostSink } from '../model/llm';
import { log } from '../core/log';
import {
  CONNECTOR_CATALOG,
  connectCanvasNodes,
  ensureMiniCompany,
  getMiniCompanyGraph,
  isSecretConfigured,
  type CompanyAgent,
  type CompanyBlueprint,
  type Department,
} from './catalog';
import { companyCostSink } from './cost';
import { assertSafeOutboundUrl } from './provisioner';
import { formatTeammateRosterForPrompt, recordAgentOutcomeAndAdjustCadence } from './runtime-primitives';

const DEPARTMENTS = ['executive', 'research', 'sales', 'marketing', 'product', 'operations'] as const;

const customAgentSpecSchema = z.object({
  slug: z.string().min(2).max(40),
  name: z.string().min(2).max(80),
  title: z.string().min(2).max(80),
  department: z.enum(DEPARTMENTS),
  reportsToSlug: z.string().nullable(),
  roleSummary: z.string().min(5).max(300),
  instructions: z.string().min(10).max(4000),
  subscribeSignals: z.array(z.string()).max(10),
  produceActions: z.array(z.string()).max(10),
  connectors: z.array(z.string()).max(10),
  budgetUsd: z.number().min(0.1).max(100),
  autonomy: z.enum(['approval_required', 'earned_auto', 'auto_internal']),
});

export const brainDumpSchema = z.object({
  summary: z.string().min(5),
  companies: z
    .array(
      z.object({
        displayName: z.string().min(2).max(80),
        tagline: z.string().min(5).max(200),
        idea: z.string().min(15).max(3000),
        northStar: z.string().min(20).max(6000),
        styleGuide: z.string().min(20).max(4000),
        buildMode: z.enum(['sell_first', 'interactive_demo', 'full_mvp']),
        targetCalls: z.number().int().min(1).max(100),
        days: z.number().int().min(1).max(30),
        customAgents: z.array(customAgentSpecSchema).max(5),
      }),
    )
    .min(1)
    .max(10),
});

export const architectMutationSchema = z.object({
  reply: z.string().min(5),
  displayName: z.string().min(2).max(80).nullable(),
  tagline: z.string().min(3).max(200).nullable(),
  northStar: z.string().min(10).max(8000).nullable(),
  styleGuide: z.string().min(10).max(6000).nullable(),
  modelProvider: z.enum(['anthropic', 'openai', 'gemini', 'openai_compatible']).nullable(),
  modelSmart: z.string().max(120).nullable(),
  buildMode: z.enum(['sell_first', 'interactive_demo', 'full_mvp']).nullable(),
  autonomyMode: z.enum(['review', 'earned', 'auto']).nullable(),
  upsertAgents: z.array(customAgentSpecSchema).max(6),
  disableAgentSlugs: z.array(z.string()).max(6),
  addConnectors: z
    .array(
      z.object({
        provider: z.string().min(2).max(60),
        label: z.string().min(2).max(80),
        accountHandle: z.string().max(200).nullable(),
      }),
    )
    .max(6),
  memoryRule: z.string().max(500).nullable(),
});

const workspaceCostSink = (workspaceId: string, testId?: string): CostSink => ({
  log: (line) => log.info('companyos', { workspace: workspaceId, test: testId ?? null, line }),
  async addCost(usd) {
    if (usd > 0 && testId) await run('UPDATE tests SET spent_usd = spent_usd + ? WHERE id = ?', usd, testId);
  },
});

const cleanSlug = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'custom-agent';

async function applyCustomAgent(
  testId: string,
  workspaceId: string,
  spec: z.infer<typeof customAgentSpecSchema>,
  idx = 0,
): Promise<string> {
  const slug = cleanSlug(spec.slug);
  const parent = spec.reportsToSlug
    ? await one<{ id: string }>('SELECT id FROM company_agents WHERE test_id = ? AND slug = ?', testId, cleanSlug(spec.reportsToSlug))
    : await one<{ id: string }>("SELECT id FROM company_agents WHERE test_id = ? AND slug = 'chief-of-staff'", testId);
  const existing = await one<CompanyAgent>('SELECT * FROM company_agents WHERE test_id = ? AND slug = ?', testId, slug);
  const t = now();

  if (existing) {
    await update('company_agents', existing.id, {
      name: spec.name.slice(0, 80),
      title: spec.title.slice(0, 80),
      department: spec.department,
      reports_to_id: parent && parent.id !== existing.id ? parent.id : existing.reports_to_id,
      role_summary: spec.roleSummary,
      instructions: spec.instructions,
      subscribe_signals_json: JSON.stringify(spec.subscribeSignals),
      produce_actions_json: JSON.stringify(spec.produceActions),
      connectors_json: JSON.stringify(spec.connectors),
      budget_usd: spec.budgetUsd,
      autonomy: spec.autonomy,
      enabled: 1,
      updated_at: t,
    });
    await run('UPDATE company_canvas_nodes SET label = ?, updated_at = ? WHERE test_id = ? AND ref_id = ?', spec.name.slice(0, 80), t, testId, existing.id);
    return existing.id;
  }

  const aid = newId('agt');
  const posX = 500;
  const posY = 140 + ((idx + 3) % 5) * 110;
  await insert('company_agents', {
    id: aid,
    test_id: testId,
    workspace_id: workspaceId,
    slug,
    name: spec.name.slice(0, 80),
    title: spec.title.slice(0, 80),
    department: spec.department,
    reports_to_id: parent?.id ?? null,
    adapter_kind: 'builtin_llm',
    adapter_config_json: '{}',
    role_summary: spec.roleSummary,
    instructions: spec.instructions,
    subscribe_signals_json: JSON.stringify(spec.subscribeSignals),
    produce_actions_json: JSON.stringify(spec.produceActions),
    connectors_json: JSON.stringify(spec.connectors),
    schedule_cron: null,
    heartbeat_minutes: 60,
    model_tier: 'smart',
    budget_usd: spec.budgetUsd,
    spent_usd: 0,
    autonomy: spec.autonomy,
    enabled: 1,
    clean_approvals: 0,
    skipped_drafts: 0,
    pos_x: posX,
    pos_y: posY,
    created_at: t,
    updated_at: t,
  });

  const nid = newId('nd');
  await insert('company_canvas_nodes', {
    id: nid,
    test_id: testId,
    workspace_id: workspaceId,
    kind: 'agent',
    subtype: slug,
    label: spec.name.slice(0, 80),
    ref_id: aid,
    pos_x: posX,
    pos_y: posY,
    config_json: '{}',
    status: 'ready',
    created_at: t,
    updated_at: t,
  });

  // Wire into org chart (reports_to) and into the Morning Swipe Gate automatically!
  if (parent?.id) {
    const parentNode = await one<{ id: string }>('SELECT id FROM company_canvas_nodes WHERE test_id = ? AND ref_id = ?', testId, parent.id);
    if (parentNode) await connectCanvasNodes(testId, parentNode.id, nid, 'reports_to', 'directs').catch(() => {});
  }
  const swipeNode = await one<{ id: string }>("SELECT id FROM company_canvas_nodes WHERE test_id = ? AND kind = 'gate' LIMIT 1", testId);
  if (swipeNode) await connectCanvasNodes(testId, nid, swipeNode.id, 'approval', 'review').catch(() => {});
  return aid;
}

/**
 * Decompose a raw, unordered brain dump (voice transcript, essay, X thread) into 1..10 live Mini-Companies.
 */
export async function decomposeBrainDump(
  workspaceId: string,
  rawText: string,
  opts: {
    maxCompanies?: number;
    budgetUsdEach?: number;
    deskOnly?: boolean;
    generateJson?: typeof defaultGenerateJson;
  } = {},
) {
  const text = String(rawText ?? '').trim();
  if (text.length < 15) throw new Error('Drop at least a sentence or note describing what you want to build.');
  if (text.length > 25_000) throw new Error('Brain dump can be at most 25,000 characters.');
  const maxCompanies = Math.max(1, Math.min(10, opts.maxCompanies ?? 5));
  const gen = opts.generateJson ?? defaultGenerateJson;

  const drafted = await gen({
    ctx: workspaceCostSink(workspaceId),
    playbook: 'brain-dump',
    input: { raw_brain_dump: text, maxCompanies },
    schema: brainDumpSchema,
    effort: 'high',
  });

  const created: { testId: string; slug: string; displayName: string; tagline: string; buildMode: string }[] = [];
  for (const c of drafted.companies.slice(0, maxCompanies)) {
    const test = await createTest(c.idea, {
      workspaceId,
      budgetUsd: opts.budgetUsdEach,
      deskOnly: opts.deskOnly ?? true,
    });
    const endsAt = new Date(Date.parse(test.created_at) + c.days * 86_400_000).toISOString();
    const plan = {
      version: 1 as const,
      name: c.displayName.slice(0, 80),
      idea: c.idea.slice(0, 12_000),
      days: c.days,
      targetCalls: c.targetCalls,
      prototype: c.buildMode === 'sell_first' ? ('none' as const) : ('time-estimator' as const),
    };
    await insertIfAbsent('company_runs', {
      test_id: test.id,
      plan_json: JSON.stringify(plan),
      ends_at: endsAt,
    });
    await ensureMiniCompany(test.id, {
      displayName: c.displayName,
      tagline: c.tagline,
      northStar: c.northStar,
      styleGuide: c.styleGuide,
      buildMode: c.buildMode,
    });
    for (const [idx, ag] of c.customAgents.entries()) {
      await applyCustomAgent(test.id, workspaceId, ag, idx);
    }
    created.push({
      testId: test.id,
      slug: test.slug,
      displayName: c.displayName,
      tagline: c.tagline,
      buildMode: c.buildMode,
    });
  }

  return { summary: drafted.summary, companies: created };
}

/**
 * Talk-to-Design Conversational Mini-Company Architect.
 * Modifies a Mini-Company's North Star, Brand Voice, Model Vendor, Org Chart Agents, Connectors/MCPs & Canvas.
 */
export async function architectMiniCompany(
  testId: string,
  instruction: string,
  opts: { generateJson?: typeof defaultGenerateJson } = {},
) {
  const prompt = String(instruction ?? '').trim();
  if (!prompt) throw new Error('Tell the architect what you want to add or change.');
  const snap = await getMiniCompanyGraph(testId);
  const gen = opts.generateJson ?? defaultGenerateJson;

  const sink = await companyCostSink(testId, 'company-architect');
  let plan: z.infer<typeof architectMutationSchema>;
  try {
    plan = await gen({
      ctx: sink,
      playbook: 'company-architect',
      modelOverride: snap.blueprint.model_smart ?? undefined,
      vendorOverride: snap.blueprint.model_provider,
      baseUrlOverride: snap.blueprint.model_base_url ?? undefined,
      input: {
        founder_request: prompt,
        current_blueprint: {
          displayName: snap.blueprint.display_name,
          tagline: snap.blueprint.tagline,
          northStar: snap.blueprint.north_star,
          styleGuide: snap.blueprint.style_guide,
          modelProvider: snap.blueprint.model_provider,
          modelSmart: snap.blueprint.model_smart,
          buildMode: snap.blueprint.build_mode,
          autonomyMode: snap.blueprint.autonomy_mode,
        },
        current_agents: snap.agents.map((a) => ({
          slug: a.slug,
          name: a.name,
          title: a.title,
          department: a.department,
          roleSummary: a.role_summary,
          budgetUsd: a.budget_usd,
          autonomy: a.autonomy,
          enabled: Boolean(a.enabled),
        })),
        current_connectors: snap.connectors.map((c) => ({ provider: c.provider, label: c.label, status: c.status })),
      },
      schema: architectMutationSchema,
      effort: 'medium',
    });
  } finally {
    await sink.release();
  }

  await tx(async () => {
    const patch: Record<string, unknown> = { updated_at: now() };
    if (plan.displayName) patch.display_name = plan.displayName;
    if (plan.tagline) patch.tagline = plan.tagline;
    if (plan.northStar) patch.north_star = plan.northStar;
    if (plan.styleGuide) patch.style_guide = plan.styleGuide;
    if (plan.modelProvider) patch.model_provider = plan.modelProvider;
    if (plan.modelSmart) patch.model_smart = plan.modelSmart;
    if (plan.buildMode) patch.build_mode = plan.buildMode;
    if (plan.autonomyMode) patch.autonomy_mode = plan.autonomyMode;
    await run(
      `UPDATE company_blueprints SET ${Object.keys(patch).map((k) => `${k} = ?`).join(', ')} WHERE test_id = ?`,
      ...(Object.values(patch) as (string | number | null)[]),
      testId,
    );

    for (const slug of plan.disableAgentSlugs) {
      await run('UPDATE company_agents SET enabled = 0, updated_at = ? WHERE test_id = ? AND slug = ?', now(), testId, cleanSlug(slug));
    }

    for (const c of plan.addConnectors) {
      const cat = CONNECTOR_CATALOG.find((x) => x.provider === c.provider);
      const exists = await one('SELECT 1 AS x FROM company_connectors WHERE test_id = ? AND provider = ? AND COALESCE(account_handle, \'\') = ?', testId, c.provider, c.accountHandle ?? '');
      if (!exists) {
        const cid = newId('con');
        const isMcp = c.provider === 'mcp_server';
        await insert('company_connectors', {
          id: cid,
          workspace_id: snap.blueprint.workspace_id,
          test_id: testId,
          provider: c.provider,
          kind: isMcp ? 'mcp' : (cat?.kind ?? 'both'),
          label: c.label,
          status: c.accountHandle?.startsWith('http') ? 'connected' : isSecretConfigured(cat?.defaultSecretRef) ? 'connected' : 'disconnected',
          auth_mode: isMcp ? 'mcp_http' : (cat?.authMode ?? 'api_key'),
          account_handle: c.accountHandle,
          config_json: JSON.stringify({ setupGuide: cat?.setupGuide ?? '' }),
          secret_ref: cat?.defaultSecretRef ?? null,
          last_checked_at: now(),
          last_error: null,
          created_at: now(),
          updated_at: now(),
        });
        await insert('company_canvas_nodes', {
          id: newId('nd'),
          test_id: testId,
          workspace_id: snap.blueprint.workspace_id,
          kind: isMcp ? 'mcp' : cat?.kind === 'sense' ? 'sense' : 'hand',
          subtype: c.provider,
          label: c.label,
          ref_id: cid,
          pos_x: isMcp ? 80 : 980,
          pos_y: 580,
          config_json: '{}',
          status: 'ready',
          created_at: now(),
          updated_at: now(),
        });
      }
    }

    if (plan.memoryRule?.trim()) {
      await insert('company_memories', {
        id: newId('mem'),
        workspace_id: snap.blueprint.workspace_id,
        test_id: testId,
        agent_slug: null,
        kind: 'chief_directive',
        rule_text: plan.memoryRule.trim(),
        source: 'architect_chat',
        created_at: now(),
      });
    }
  });

  for (const [idx, ag] of plan.upsertAgents.entries()) {
    await applyCustomAgent(testId, snap.blueprint.workspace_id, ag, idx);
  }

  return { reply: plan.reply, graph: await getMiniCompanyGraph(testId) };
}

const agentExecutionSchema = z.object({
  summary: z.string().min(3),
  memoryLearned: z.string().nullable(),
  actions: z
    .array(
      z.object({
        kind: z.enum(['email_outreach', 'reply_booking', 'social_post', 'free_work_gift', 'code_release', 'contact_form']),
        channel: z.string().min(1).max(40),
        recipient: z.string().max(240).nullable(),
        title: z.string().min(2).max(160),
        body: z.string().min(5).max(8000),
        why: z.string().min(5).max(500),
        evidenceUrl: z.string().max(500).nullable(),
      }),
    )
    .max(5),
});

/**
 * Execute one custom agent in a Mini-Company's Org Chart!
 * Enforces Paperclip-style per-agent budgets, supports BYO-agent HTTP/MCP/Computer-Use adapters,
 * injects North Star + Style Guide + Swipe taste memories, and files external drafts into `swipe_items`.
 */
export async function executeCompanyAgent(
  testId: string,
  agentIdOrSlug: string,
  opts: {
    signalId?: string;
    directive?: string;
    generateJson?: typeof defaultGenerateJson;
  } = {},
) {
  const bp = await ensureMiniCompany(testId);
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const agent = await one<CompanyAgent>(
    'SELECT * FROM company_agents WHERE test_id = ? AND (id = ? OR slug = ?) LIMIT 1',
    testId,
    agentIdOrSlug,
    agentIdOrSlug,
  );
  if (!agent) throw new Error(`No agent ${agentIdOrSlug} in company ${test.slug}`);
  if (!agent.enabled) throw new Error(`Agent ${agent.name} is currently disabled.`);
  if (agent.spent_usd >= agent.budget_usd) {
    throw new Error(`Agent ${agent.name} reached its budget limit of $${agent.budget_usd.toFixed(2)}.`);
  }

  let runCost = 0;
  // Reserve company budget BEFORE inserting a 'running' agent_run row so a budget refusal
  // never leaves an orphaned 'running' record behind.
  const sink = await companyCostSink(testId, 'agent-run', { agent: agent.slug }, async (usd) => {
    runCost += usd;
    await run('UPDATE company_agents SET spent_usd = spent_usd + ? WHERE id = ?', usd, agent.id);
  });

  const runId = newId('arn');
  try {
    await insert('company_agent_runs', {
      id: runId,
      agent_id: agent.id,
      test_id: testId,
      signal_id: opts.signalId ?? null,
      status: 'running',
      summary: null,
      output_json: null,
      cost_usd: 0,
      created_at: now(),
    });
    const [memories, signals, contacts] = await Promise.all([
      all<{ kind: string; rule_text: string }>(
        'SELECT kind, rule_text FROM company_memories WHERE test_id = ? AND (agent_slug IS NULL OR agent_slug = ?) ORDER BY created_at DESC LIMIT 20',
        testId,
        agent.slug,
      ),
      opts.signalId
        ? all('SELECT * FROM company_signals WHERE id = ? AND test_id = ?', opts.signalId, testId)
        : all("SELECT * FROM company_signals WHERE test_id = ? AND grade IN ('A', 'B') ORDER BY created_at DESC LIMIT 8", testId),
      all('SELECT name, title, company, domain, warmth, next_step FROM company_crm_contacts WHERE test_id = ? ORDER BY updated_at DESC LIMIT 12', testId),
    ]);

    let out: z.infer<typeof agentExecutionSchema>;

    if (agent.adapter_kind === 'http_webhook') {
      const cfg = JSON.parse(agent.adapter_config_json || '{}') as { url?: string };
      if (!cfg.url) throw new Error(`Agent ${agent.name} uses http_webhook adapter without a configured url.`);
      const safeUrl = assertSafeOutboundUrl(cfg.url);
      const raw = await request<unknown>('byo_agent_webhook', safeUrl, {
        method: 'POST',
        body: { company: bp.display_name, agent: agent.slug, directive: opts.directive ?? null, signals, contacts },
        timeoutMs: 60_000,
        label: `byo-agent ${agent.slug}`,
      });
      out = agentExecutionSchema.parse(raw);
    } else if (agent.adapter_kind === 'computer_use') {
      const cfg = JSON.parse(agent.adapter_config_json || '{}') as { targetUrl?: string };
      const taskId = newId('opt');
      await insert('operator_tasks', {
        id: taskId,
        workspace_id: bp.workspace_id,
        test_id: testId,
        connector_id: null,
        kind: 'web_workflow',
        title: `${agent.name}: ${opts.directive?.slice(0, 80) || agent.role_summary.slice(0, 80)}`,
        target_url: cfg.targetUrl || 'https://example.com',
        instructions: opts.directive || agent.instructions,
        allowed_domains_json: '[]',
        status: 'queued',
        live_view_note: 'Queued for supervised Computer-Use browser seat.',
        result_json: null,
        created_at: now(),
        updated_at: now(),
      });
      out = { summary: `Queued supervised Computer-Use browser task (${taskId}).`, memoryLearned: null, actions: [] };
    } else {
      const rosterBlock = await formatTeammateRosterForPrompt(testId, agent.slug);
      const systemPrompt = [
        `You are **${agent.name}** (${agent.title}, ${agent.department} department) at **${bp.display_name}**.`,
        '',
        '## Company North Star',
        bp.north_star,
        '',
        '## Brand Voice & Style Guide',
        bp.style_guide,
        '',
        '## Your Role & Instructions',
        agent.instructions,
        '',
        rosterBlock,
        '',
        memories.length
          ? ['## Learned Company Taste & Operator Swipe Rules (obey strictly)', ...memories.map((m) => `- [${m.kind}] ${m.rule_text}`)].join('\n')
          : '',
        '',
        'Strict safety rules: Never invent sender credentials, customer logos, or unverified URLs. Every external message or social post must pass honesty checks and cite real evidence.',
      ]
        .filter(Boolean)
        .join('\n');

      const gen = opts.generateJson ?? defaultGenerateJson;
      const modelOverride =
        agent.model_tier === 'fast'
          ? (bp.model_fast ?? undefined)
          : agent.model_tier === 'smart'
            ? (bp.model_smart ?? undefined)
            : agent.model_tier;

      out = await gen({
        ctx: sink,
        playbook: `agent:${agent.slug}`,
        systemPromptOverride: systemPrompt,
        model: agent.model_tier === 'fast' ? 'fast' : 'smart',
        modelOverride,
        vendorOverride: bp.model_provider,
        baseUrlOverride: bp.model_base_url ?? undefined,
        input: {
          operator_directive: opts.directive ?? null,
          recent_graded_signals: signals,
          crm_snapshot: contacts,
          booking_link: `/book/${test.slug}`,
        },
        schema: agentExecutionSchema,
      });
    }

    // Full autonomy ('auto') ships immediately within budget; 'earned' auto-approves after >=5 clean runs with <=25% skip rate.
    const earnedReady =
      bp.autonomy_mode === 'auto' ||
      (bp.autonomy_mode === 'earned' &&
        agent.autonomy === 'earned_auto' &&
        agent.clean_approvals >= 5 &&
        agent.skipped_drafts <= Math.floor(agent.clean_approvals * 0.25));

    const queuedIds: string[] = [];
    await tx(async () => {
      if (out.memoryLearned?.trim()) {
        await insert('company_memories', {
          id: newId('mem'),
          workspace_id: bp.workspace_id,
          test_id: testId,
          agent_slug: agent.slug,
          kind: 'market_fact',
          rule_text: out.memoryLearned.trim().slice(0, 500),
          source: `agent:${agent.slug}`,
          created_at: now(),
        });
      }
      for (const act of out.actions) {
        const sid = newId('swp');
        queuedIds.push(sid);
        await insert('swipe_items', {
          id: sid,
          workspace_id: bp.workspace_id,
          test_id: testId,
          agent_id: agent.id,
          approval_id: null,
          kind: act.kind,
          channel: act.channel,
          recipient: act.recipient,
          title: act.title,
          body: act.body,
          why: act.why,
          evidence_url: act.evidenceUrl,
          payload_json: JSON.stringify({ autoApprovedByEarnedTrust: earnedReady }),
          status: earnedReady ? 'approved' : 'waiting',
          skip_reason: null,
          edited_body: null,
          decided_at: earnedReady ? now() : null,
          created_at: now(),
        });
      }
      if (opts.signalId) {
        await run("UPDATE company_signals SET status = 'acted', routed_agent_id = ? WHERE id = ? AND test_id = ?", agent.id, opts.signalId, testId);
      }
      await update('company_agent_runs', runId, {
        status: 'ok',
        summary: out.summary,
        output_json: JSON.stringify(out),
        cost_usd: runCost,
      });
    });

    await recordAgentOutcomeAndAdjustCadence(agent.id, 'clean_run');
    if (earnedReady && queuedIds.length > 0) {
      const { dispatchApprovedSwipeItem } = await import('./dispatcher');
      for (const sid of queuedIds) {
        await dispatchApprovedSwipeItem(sid, { operatorApproved: false }).catch(() => {});
      }
    }
    return { runId, summary: out.summary, queuedSwipeIds: queuedIds, earnedAutoApproved: earnedReady, costUsd: runCost };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordAgentOutcomeAndAdjustCadence(agent.id, 'blocked_or_error').catch(() => {});
    await update('company_agent_runs', runId, { status: 'failed', summary: msg.slice(0, 500), cost_usd: runCost }).catch(() => {});
    throw err;
  } finally {
    await sink.release();
  }
}
