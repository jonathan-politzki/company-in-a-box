// CompanyOS Hono API & Public Edge Sub-Routers.
// Keeps all Company-in-a-Box HTTP endpoints modular in one file so src/server.ts and src/public.ts
// mount them with two lines each. Every /api/os/* route inherits Pivot's workspace authentication
// and readOnly guards; public routes (/book/:slug, /briefs/:token, /pay/:token, /app/:slug,
// /os/review, /.well-known/agent-facts.json, /webhooks/stripe) apply strict CSP & signature checks.

import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  createUserWorkspace,
  loginWithGoogle,
  loginWithPassword,
  registerAccount,
  resolveSessionToken,
  revokeSessionToken,
  switchSessionWorkspace,
} from '../accounts';
import { SESSION_COOKIE, type Principal } from '../auth';
import { all, one, run, update } from '../db';
import { createTest } from '../engine';
import { availableModelProviders } from '../model-gateway';
import type { Test } from '../types';
import { architectMiniCompany, decomposeBrainDump, executeCompanyAgent } from './architect';
import {
  attachStripeCheckoutSession,
  createCompanyInvoice,
  ingestStripeWebhookEvent,
  listCompanyInvoices,
  renderPublicInvoicePage,
  verifyStripeWebhookSignature,
} from './billing';
import { bookCompanyCall, getAvailableBookingSlots, renderPublicBookingPage } from './booking-engine';
import { buildCompanyProductArtifact, getLiveProductArtifactBySlug, listProductArtifacts } from './builder';
import {
  addCanvasBlock,
  buildCompanyAgentFacts,
  connectCanvasNodes,
  ensureMiniCompany,
  getMiniCompanyGraph,
  moveCanvasNode,
  removeCanvasEdge,
  removeCanvasNode,
} from './catalog';
import { buildFreeWorkBrief, listFreeWorkBriefs, renderFreeWorkBriefByToken } from './free-work';
import {
  buildGenomeFromCompany,
  exportOpenSourceCompanyRepo,
  forkOpenSourceCompany,
  listExampleCompanyTemplates,
  renderCompanyYaml,
} from './genome';
import { discoverAndStoreContactForm, draftReplyToBookCall, ingestCompanySignal } from './gtm';
import { handleMcpRpc } from './mcp-server';
import { getPopulationHunt, launchMiniCompanyFromWedge, listPopulationHunts, runPopulationHunt } from './population';
import {
  completeBrowserLoginHandoff,
  configureCompanyConnector,
  listOperatorTasks,
  probeExternalMcpConnector,
  requestBrowserLoginHandoff,
  sanitizeRemoteForkSource,
  searchCompanyDomains,
} from './provisioner';
import {
  forgeCompanyTool,
  handleOwnerPhoneSms,
  handleOwnerPhoneVoice,
  listAgentBusMessages,
  listForgedCompanyTools,
  onboardApprenticeFromTranscript,
  replyAgentBusMessage,
  runForgedCompanyTool,
  sendAgentBusMessage,
  verifyTwilioWebhookSignature,
} from './runtime-primitives';
import {
  buildSetupAndStackManifest,
  checkDomainViaPorkbunApi,
  harvestSignalsToIdeaCandidates,
  prepareIncorporationPacket,
  provisionCloudflareDnsRecords,
  provisionGitHubCompanyRepository,
  provisionStripeConnectAccount,
  provisionStripePaymentLink,
} from './stack-apis';
import {
  buildExecutiveDigest,
  decideSwipeCard,
  getUnifiedSwipeDeck,
  renderMobileSwipePageHtml,
  verifyMobileSwipeToken,
  type SwipeDecision,
} from './swipe-and-digest';

type ApiEnv = { Variables: { who: Principal } };

async function findWorkspaceCompany(workspaceId: string, idOrSlug: string): Promise<Test> {
  const row = await one<Test>(
    'SELECT * FROM tests WHERE workspace_id = ? AND (id = ? OR slug = ?) ORDER BY (id = ?) DESC LIMIT 1',
    workspaceId,
    idOrSlug,
    idOrSlug,
    idOrSlug,
  );
  if (!row) {
    const err = new Error(`No company ${idOrSlug}`);
    (err as any).status = 404;
    throw err;
  }
  return row;
}

/** Public account registration & login routes mounted BEFORE the `/api/*` auth wall (`/api/auth/*`). */
export function createAuthRoutes(): Hono {
  const auth = new Hono();

  const issueCookie = (c: Context, token: string) => {
    setCookie(c, SESSION_COOKIE, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: 30 * 86_400,
      secure: c.req.url.startsWith('https://'),
    });
  };

  auth.post('/register', async (c) => {
    try {
      const body = await c.req.json();
      const out = await registerAccount(body);
      issueCookie(c, out.token);
      return c.json(out);
    } catch (e: any) {
      return c.json({ error: e?.message || 'Registration failed' }, 400);
    }
  });

  auth.post('/login', async (c) => {
    try {
      const body = await c.req.json();
      const out = await loginWithPassword(body);
      issueCookie(c, out.token);
      return c.json(out);
    } catch (e: any) {
      return c.json({ error: e?.message || 'Sign-in failed' }, 401);
    }
  });

  auth.post('/google', async (c) => {
    try {
      const body = await c.req.json();
      const out = await loginWithGoogle(String(body?.idToken ?? ''));
      issueCookie(c, out.token);
      return c.json(out);
    } catch (e: any) {
      return c.json({ error: e?.message || 'Google sign-in failed' }, 401);
    }
  });

  auth.post('/logout', async (c) => {
    const tok = getCookie(c, SESSION_COOKIE) || (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (tok) await revokeSessionToken(tok);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  auth.get('/me', async (c) => {
    const tok = getCookie(c, SESSION_COOKIE) || (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    const resolved = tok ? await resolveSessionToken(tok) : undefined;
    return c.json({ session: resolved ?? null });
  });

  return auth;
}

/** Authenticated CompanyOS API sub-app mounted at `/api/os`. */
export function createCompanyOsApi(): Hono<ApiEnv> {
  const os = new Hono<ApiEnv>();
  const ws = (c: Context<ApiEnv>) => c.get('who').workspaceId;

  os.onError((err, c) => {
    const status = (err as any)?.status === 404 ? 404 : 400;
    return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
  });

  // --- Workspace, Setup Manifest & Model Providers Overview ---
  os.get('/setup/manifest', (c) => c.json(buildSetupAndStackManifest(ws(c))));

  os.post('/signals/harvest-to-ideas', async (c) => {
    const body = await c.req.json();
    return c.json(await harvestSignalsToIdeaCandidates(ws(c), body?.signals ?? []));
  });

  os.get('/overview', async (c) => {
    const workspaceId = ws(c);
    const [digest, templates, hunts] = await Promise.all([
      buildExecutiveDigest(workspaceId),
      Promise.resolve(listExampleCompanyTemplates()),
      listPopulationHunts(workspaceId),
    ]);
    return c.json({
      workspaceId,
      modelProviders: availableModelProviders(),
      digest,
      templates,
      populationHunts: hunts,
    });
  });

  os.post('/workspaces', async (c) => {
    const who = c.get('who');
    if (!who.userId) return c.json({ error: 'Sign in with a user account to create additional workspaces.' }, 400);
    const body = await c.req.json();
    const created = await createUserWorkspace(who.userId, String(body?.name ?? ''), who.tokenId);
    return c.json({ workspace: created });
  });

  os.post('/workspaces/switch', async (c) => {
    const who = c.get('who');
    if (!who.userId || !who.tokenId) return c.json({ error: 'Active user session required.' }, 400);
    const body = await c.req.json();
    await switchSessionWorkspace(who.tokenId, who.userId, String(body?.workspaceId ?? ''));
    return c.json({ ok: true, workspaceId: body.workspaceId });
  });

  // --- Create Single Mini-Company, Brain-Dump Decomposer & Fork Open-Source Company ---
  os.post('/companies', async (c) => {
    const body = await c.req.json();
    const test = await createTest(String(body?.idea ?? ''), {
      workspaceId: ws(c),
      budgetUsd: body?.budgetUsd ? Number(body.budgetUsd) : undefined,
      deskOnly: body?.deskOnly === true,
    });
    const bp = await ensureMiniCompany(test.id, {
      displayName: body?.displayName,
      tagline: body?.tagline,
      modelProvider: body?.modelProvider,
      buildMode: body?.buildMode,
    });
    if (body?.autonomyMode === 'auto' || body?.autonomyMode === 'earned' || body?.autonomyMode === 'review') {
      await run('UPDATE company_blueprints SET autonomy_mode = ? WHERE test_id = ?', body.autonomyMode, test.id);
    }
    return c.json({ testId: test.id, slug: test.slug, blueprint: bp });
  });

  // Bulk spawn up to 100 throwaway autonomous Mini-Companies in one request
  os.post('/spawn', async (c) => {
    const body = await c.req.json();
    const rawIdeas: string[] = Array.isArray(body?.ideas)
      ? body.ideas.map((x: unknown) => String(x ?? '').trim()).filter((s: string) => s.length >= 5)
      : String(body?.text ?? '')
          .split(/\r?\n/)
          .map((l: string) => l.replace(/^[-*\d.)\s]+/, '').trim())
          .filter((s: string) => s.length >= 5 && !s.startsWith('#'));
    if (rawIdeas.length === 0) return c.json({ error: 'Provide at least one idea to spawn.' }, 400);

    const autonomy = body?.autonomyMode === 'review' ? 'review' : 'auto';
    const budgetEach = body?.budgetUsdEach ? Number(body.budgetUsdEach) : undefined;
    const spawned: { testId: string; slug: string; idea: string; autonomyMode: string }[] = [];
    for (const idea of rawIdeas.slice(0, 100)) {
      const test = await createTest(idea, { workspaceId: ws(c), budgetUsd: budgetEach, deskOnly: body?.deskOnly === true });
      await ensureMiniCompany(test.id, { buildMode: body?.buildMode ?? 'interactive_demo' });
      await run('UPDATE company_blueprints SET autonomy_mode = ? WHERE test_id = ?', autonomy, test.id);
      spawned.push({ testId: test.id, slug: test.slug, idea: test.idea, autonomyMode: autonomy });
    }
    return c.json({ count: spawned.length, autonomyMode: autonomy, companies: spawned });
  });

  os.post('/brain-dump', async (c) => {
    const body = await c.req.json();
    const result = await decomposeBrainDump(ws(c), String(body?.text ?? ''), {
      maxCompanies: body?.maxCompanies ? Number(body.maxCompanies) : undefined,
      budgetUsdEach: body?.budgetUsdEach ? Number(body.budgetUsdEach) : undefined,
      deskOnly: body?.deskOnly !== false,
    });
    return c.json(result);
  });

  os.post('/fork', async (c) => {
    const body = await c.req.json();
    const safeSource = sanitizeRemoteForkSource(body?.genome ?? body?.source);
    const forked = await forkOpenSourceCompany(ws(c), safeSource as any, {
      localize: body?.localize,
      displayName: body?.displayName,
      budgetUsd: body?.budgetUsd ? Number(body.budgetUsd) : undefined,
      deskOnly: body?.deskOnly !== false,
    });
    return c.json(forked);
  });

  // --- Population-Backwards ("Follow the Money") Needle Funnel ---
  os.get('/populations', async (c) => c.json({ hunts: await listPopulationHunts(ws(c)) }));
  os.get('/populations/:huntId', async (c) => c.json({ hunt: await getPopulationHunt(ws(c), c.req.param('huntId')) }));
  os.post('/populations', async (c) => {
    const body = await c.req.json();
    const hunt = await runPopulationHunt(ws(c), {
      name: body?.name,
      populationQuery: String(body?.populationQuery ?? ''),
      geography: body?.geography,
      entities: Array.isArray(body?.entities) ? body.entities : undefined,
      maxEntities: body?.maxEntities ? Number(body.maxEntities) : undefined,
    });
    return c.json({ hunt });
  });
  os.post('/populations/:huntId/launch', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const launched = await launchMiniCompanyFromWedge(ws(c), c.req.param('huntId'), Number(body?.wedgeIndex ?? 0), {
      budgetUsd: body?.budgetUsd ? Number(body.budgetUsd) : undefined,
      deskOnly: body?.deskOnly ?? false,
    });
    return c.json(launched);
  });

  // --- Mini-Company Canvas, Blueprint, Agents, Signals, CRM & Connectors ---
  os.get('/companies/:id/graph', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const [graph, signals, crm, briefs, invoices, artifacts, operatorTasks, agentRuns] = await Promise.all([
      getMiniCompanyGraph(test.id),
      all('SELECT * FROM company_signals WHERE test_id = ? ORDER BY (grade = \'A\') DESC, created_at DESC LIMIT 40', test.id),
      all('SELECT * FROM company_crm_contacts WHERE test_id = ? ORDER BY updated_at DESC LIMIT 50', test.id),
      listFreeWorkBriefs(test.id),
      listCompanyInvoices(test.id),
      listProductArtifacts(test.id),
      listOperatorTasks(test.id),
      all('SELECT * FROM company_agent_runs WHERE test_id = ? ORDER BY created_at DESC LIMIT 25', test.id),
    ]);
    return c.json({ ...graph, signals, crm, briefs, invoices, artifacts, operatorTasks, agentRuns });
  });

  os.patch('/companies/:id/blueprint', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    await ensureMiniCompany(test.id);
    const body = await c.req.json();
    const allowed: Record<string, string> = {
      displayName: 'display_name',
      tagline: 'tagline',
      northStar: 'north_star',
      styleGuide: 'style_guide',
      modelProvider: 'model_provider',
      modelSmart: 'model_smart',
      modelFast: 'model_fast',
      modelBaseUrl: 'model_base_url',
      buildMode: 'build_mode',
      autonomyMode: 'autonomy_mode',
      timezone: 'timezone',
    };
    const sets: string[] = ['updated_at = ?'];
    const vals: (string | number | null)[] = [new Date().toISOString()];
    for (const [k, col] of Object.entries(allowed)) {
      if (body[k] !== undefined) {
        sets.push(`${col} = ?`);
        vals.push(body[k] === '' ? null : body[k]);
      }
    }
    vals.push(test.id);
    await run(`UPDATE company_blueprints SET ${sets.join(', ')} WHERE test_id = ?`, ...vals);
    return c.json(await getMiniCompanyGraph(test.id));
  });

  os.post('/companies/:id/architect', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await architectMiniCompany(test.id, String(body?.instruction ?? '')));
  });

  // Drag-and-Drop Canvas Node & Edge Operations
  os.post('/companies/:id/canvas/nodes', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    const added = await addCanvasBlock(test.id, {
      kind: body.kind,
      subtype: String(body.subtype ?? 'custom'),
      label: body.label,
      posX: Number(body.posX ?? 200),
      posY: Number(body.posY ?? 200),
      department: body.department,
      instructions: body.instructions,
      mcpUrl: body.mcpUrl,
      provider: body.provider,
    });
    return c.json({ ...added, graph: await getMiniCompanyGraph(test.id) });
  });

  os.patch('/companies/:id/canvas/nodes/:nodeId', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    await moveCanvasNode(test.id, c.req.param('nodeId'), Number(body.posX ?? 0), Number(body.posY ?? 0));
    return c.json({ ok: true });
  });

  os.delete('/companies/:id/canvas/nodes/:nodeId', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    await removeCanvasNode(test.id, c.req.param('nodeId'));
    return c.json({ graph: await getMiniCompanyGraph(test.id) });
  });

  os.post('/companies/:id/canvas/edges', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    const edge = await connectCanvasNodes(test.id, String(body.fromNodeId), String(body.toNodeId), body.edgeKind, body.label);
    return c.json({ edge, graph: await getMiniCompanyGraph(test.id) });
  });

  os.delete('/companies/:id/canvas/edges/:edgeId', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    await removeCanvasEdge(test.id, c.req.param('edgeId'));
    return c.json({ graph: await getMiniCompanyGraph(test.id) });
  });

  // Agent Editing & Execution
  os.patch('/companies/:id/agents/:agentId', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const agent = await one<{ id: string }>('SELECT id FROM company_agents WHERE id = ? AND test_id = ?', c.req.param('agentId'), test.id);
    if (!agent) return c.json({ error: 'No such agent' }, 404);
    const body = await c.req.json();
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    for (const [k, col] of [
      ['name', 'name'],
      ['title', 'title'],
      ['instructions', 'instructions'],
      ['roleSummary', 'role_summary'],
      ['budgetUsd', 'budget_usd'],
      ['autonomy', 'autonomy'],
      ['modelTier', 'model_tier'],
      ['adapterKind', 'adapter_kind'],
    ] as const) {
      if (body[k] !== undefined) patch[col] = body[k];
    }
    if (body.enabled !== undefined) patch.enabled = body.enabled ? 1 : 0;
    await update('company_agents', agent.id, patch);
    if (body.name) {
      await run('UPDATE company_canvas_nodes SET label = ? WHERE test_id = ? AND ref_id = ?', String(body.name).slice(0, 80), test.id, agent.id);
    }
    return c.json(await getMiniCompanyGraph(test.id));
  });

  os.post('/companies/:id/agents/:agentSlug/run', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    const res = await executeCompanyAgent(test.id, c.req.param('agentSlug'), {
      signalId: body?.signalId,
      directive: body?.directive,
    });
    return c.json(res);
  });

  // Signals, Free-Work Briefs, Contact Forms, Booking SDR, Invoices, Product MVP & Domain Provisioning
  os.post('/companies/:id/signals', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await ingestCompanySignal(test.id, body));
  });

  os.post('/companies/:id/free-work', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await buildFreeWorkBrief(test.id, body));
  });

  os.post('/companies/:id/contact-forms/discover', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await discoverAndStoreContactForm(test.id, String(body?.pageUrl ?? '')));
  });

  os.post('/companies/:id/booking-reply', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await draftReplyToBookCall(test.id, body));
  });

  os.post('/companies/:id/invoices', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await createCompanyInvoice(test.id, body));
  });

  os.post('/companies/:id/invoices/:invoiceId/stripe', async (c) => {
    await findWorkspaceCompany(ws(c), c.req.param('id'));
    return c.json(await attachStripeCheckoutSession(c.req.param('invoiceId')));
  });

  os.post('/companies/:id/build-product', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(await buildCompanyProductArtifact(test.id, { tier: body?.tier }));
  });

  os.get('/companies/:id/domains/search', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const q = c.req.query('q') || test.slug;
    return c.json({ candidates: await searchCompanyDomains(q, { liveLookup: c.req.query('live') === '1' }) });
  });

  // Connectors, External MCP Probing & Computer-Use Login Handoffs
  os.post('/companies/:id/connectors', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json({ connector: await configureCompanyConnector(test.id, body) });
  });

  os.post('/companies/:id/connectors/:connectorId/probe-mcp', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    return c.json(await probeExternalMcpConnector(test.id, c.req.param('connectorId')));
  });

  os.post('/companies/:id/connectors/:connectorId/browser-login', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json({ task: await requestBrowserLoginHandoff(test.id, c.req.param('connectorId'), body?.instructions) });
  });

  os.post('/companies/:id/operator-tasks/:taskId/complete', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json({ task: await completeBrowserLoginHandoff(test.id, c.req.param('taskId'), body?.accountHandle) });
  });

  // --- Apprentice Onboarding, Peer-to-Peer @agent Bus & Zero-Secret Tool Forge ---
  os.post('/companies/:id/apprentices', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await onboardApprenticeFromTranscript(test.id, { transcript: String(body?.transcript ?? ''), channelHint: body?.channelHint }));
  });

  os.get('/companies/:id/agent-bus', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    return c.json({ messages: await listAgentBusMessages(test.id, c.req.query('to')) });
  });

  os.post('/companies/:id/agent-bus', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await sendAgentBusMessage(test.id, body));
  });

  os.post('/companies/:id/agent-bus/:msgId/reply', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await replyAgentBusMessage(test.id, c.req.param('msgId') ?? '', String(body?.body ?? '')));
  });

  os.get('/companies/:id/forge', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    return c.json({ tools: await listForgedCompanyTools(test.id) });
  });

  os.post('/companies/:id/forge', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await forgeCompanyTool(test.id, body));
  });

  os.post('/companies/:id/forge/:toolName/run', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(await runForgedCompanyTool(test.id, c.req.param('toolName') ?? '', body?.payload ?? {}));
  });

  // --- Full Company Stack APIs (Stripe Connect, Atlas/Firstbase Formation, Cloudflare DNS, Porkbun, GitHub) ---
  os.post('/companies/:id/stack/stripe-connect', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(await provisionStripeConnectAccount(test.id, body));
  });

  os.post('/companies/:id/stack/payment-link', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await provisionStripePaymentLink(test.id, body));
  });

  os.post('/companies/:id/stack/incorporate', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(await prepareIncorporationPacket(test.id, body));
  });

  os.post('/companies/:id/stack/dns', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await provisionCloudflareDnsRecords(test.id, body));
  });

  os.post('/companies/:id/stack/domain', async (c) => {
    await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json();
    return c.json(await checkDomainViaPorkbunApi(String(body?.domain ?? '')));
  });

  os.post('/companies/:id/stack/github', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    return c.json(
      await provisionGitHubCompanyRepository(test.id, {
        repoName: body?.repoName,
        org: body?.org,
        isPrivate: body?.isPrivate,
      }),
    );
  });

  // Export Forkable Open-Source Company (`company.yaml` + Docker bundle — always sandboxed under companies/)
  os.get('/companies/:id/genome', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    const genome = await buildGenomeFromCompany(test.id);
    return c.json({ genome, yaml: renderCompanyYaml(genome) });
  });

  os.post('/companies/:id/export', async (c) => {
    const test = await findWorkspaceCompany(ws(c), c.req.param('id'));
    return c.json(await exportOpenSourceCompanyRepo(test.id, { overwrite: true }));
  });

  // --- Morning Tinder-Swipe Deck & Executive Digest ---
  os.get('/swipe', async (c) => c.json({ cards: await getUnifiedSwipeDeck(ws(c), 50) }));
  const handleSwipeDecide = async (c: Context<ApiEnv>) => {
    const body = await c.req.json();
    const res = await decideSwipeCard(ws(c), c.req.param('cardId') ?? '', body?.decision as SwipeDecision, {
      reason: body?.reason,
      editedBody: body?.editedBody,
    });
    return c.json({ ...res, remaining: (await getUnifiedSwipeDeck(ws(c), 50)).length });
  };
  os.post('/swipe/:cardId', handleSwipeDecide);
  os.post('/swipe/:cardId/decide', handleSwipeDecide);
  os.get('/digest', async (c) => c.json(await buildExecutiveDigest(ws(c), Number(c.req.query('hours') || 24))));

  // --- Built-in CompanyOS MCP Server over HTTP JSON-RPC (`POST /api/os/mcp`) ---
  os.post('/mcp', async (c) => {
    const who = c.get('who');
    const payload = await c.req.json();
    const reply = await handleMcpRpc(payload, who.workspaceId, Boolean(who.readOnly));
    if (!reply) return c.body(null, 202);
    return c.json(reply);
  });

  return os;
}

const cspBlockHashes = (html: string, tag: 'style' | 'script'): string =>
  [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map((m) => `'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`)
    .join(' ') || "'none'";

const cspForHtml = (html: string): string =>
  `default-src 'none'; style-src ${cspBlockHashes(html, 'style')}; script-src ${cspBlockHashes(html, 'script')}; img-src data:; ` +
  "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** Public Edge routes for CompanyOS (`/book/:slug`, `/briefs/:token`, `/pay/:token`, `/app/:slug`, `/os/review`, NANDA `AgentFacts`, Stripe webhooks). */
export function createCompanyOsPublicRoutes(): Hono {
  const pub = new Hono();

  const htmlReply = (c: Context, html: string, status: 200 | 400 | 403 | 404 = 200) => {
    c.header('Content-Security-Policy', cspForHtml(html));
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    return c.html(html, status);
  };

  // MIT Project NANDA AgentFacts & A2A Discovery
  pub.get('/.well-known/agent-facts.json', async (c) => {
    const rows = await all<{ test_id: string }>('SELECT test_id FROM company_blueprints WHERE public_agent_facts = 1 ORDER BY updated_at DESC LIMIT 100');
    const facts = (await Promise.all(rows.map((r) => buildCompanyAgentFacts(r.test_id)))).filter(Boolean);
    return c.json({ protocol: 'nanda-agentfacts/1.0', count: facts.length, companies: facts });
  });

  pub.get('/c/:slug/agent-facts.json', async (c) => {
    const slug = c.req.param('slug');
    const test = await one<{ id: string }>('SELECT id FROM tests WHERE slug = ? OR id = ? LIMIT 1', slug, slug);
    const facts = test ? await buildCompanyAgentFacts(test.id) : null;
    return facts ? c.json(facts) : c.text('Not found', 404);
  });

  // Preemptive Free-Work 4-Slide Executive Briefs (/briefs/:token)
  pub.get('/briefs/:token', async (c) => {
    const ua = c.req.header('user-agent') ?? '';
    const isBot = c.req.method === 'HEAD' || /bot|crawl|spider|preview|scan|curl|python/i.test(ua);
    const html = await renderFreeWorkBriefByToken(c.req.param('token'), { isBot });
    return html ? htmlReply(c, html) : c.text('Not found', 404);
  });

  // Self-Hosted Native Google Calendar & Meet Booking Page (/book/:slug)
  pub.get('/book/:slug', async (c) => {
    const html = await renderPublicBookingPage(c.req.param('slug'));
    return html ? htmlReply(c, html) : c.text('Not found', 404);
  });

  pub.get('/book/:slug/slots.json', async (c) => {
    const avail = await getAvailableBookingSlots(c.req.param('slug'), { viewerTimezone: c.req.query('tz') });
    if (!avail) return c.json({ error: 'Not found' }, 404);
    return c.json({
      company: avail.blueprint.display_name,
      meetingType: avail.meetingType,
      timezone: avail.viewerTimezone,
      slots: avail.slots,
    });
  });

  pub.post('/book/:slug', async (c) => {
    const slug = c.req.param('slug');
    const ct = c.req.header('content-type') ?? '';
    const raw = await c.req.text();
    const fields: Record<string, any> = ct.includes('application/json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw));
    try {
      const booked = await bookCompanyCall(slug, {
        startIso: String(fields.startIso ?? ''),
        name: String(fields.name ?? ''),
        email: String(fields.email ?? ''),
        company: fields.company ? String(fields.company) : undefined,
        notes: fields.notes ? String(fields.notes) : undefined,
        timezone: fields.timezone ? String(fields.timezone) : undefined,
      });
      if (ct.includes('application/json')) return c.json({ ok: true, booking: booked });
      const html = await renderPublicBookingPage(slug, { bookedTime: booked.humanTime });
      return html ? htmlReply(c, html) : c.text('Booked', 200);
    } catch (e: any) {
      if (ct.includes('application/json')) return c.json({ ok: false, error: e?.message || 'Booking failed' }, 400);
      const html = await renderPublicBookingPage(slug, { error: e?.message || 'Could not complete booking.' });
      return html ? htmlReply(c, html, 400) : c.text('Bad request', 400);
    }
  });

  // Live Interactive Prototype & MVP Product Artifacts (/app/:slug)
  pub.get('/app/:slug', async (c) => {
    const art = await getLiveProductArtifactBySlug(c.req.param('slug'));
    return art ? htmlReply(c, art.html_bundle) : c.text('Not found', 404);
  });

  // Self-Serve Signed Invoice & Stripe Checkout Page (/pay/:token) + Stripe Webhook
  pub.get('/pay/:token', async (c) => {
    const html = await renderPublicInvoicePage(c.req.param('token'));
    return html ? htmlReply(c, html) : c.text('Not found', 404);
  });

  pub.post('/webhooks/stripe', async (c) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? '';
    if (!secret) return c.text('Not found', 404);
    const raw = await c.req.text();
    const sig = c.req.header('stripe-signature') ?? '';
    if (!verifyStripeWebhookSignature(raw, sig, secret)) return c.json({ ok: false }, 401);
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.json({ ok: false }, 400);
    }
    const res = await ingestStripeWebhookEvent(payload);
    return c.json({ ok: true, ...res });
  });

  // Signed Two-Step Mobile Tinder-Swipe Morning Deck (/os/review)
  pub.get('/os/review', async (c) => {
    const ws = c.req.query('ws') ?? '';
    const exp = Number(c.req.query('exp'));
    const sig = c.req.query('sig') ?? '';
    if (!verifyMobileSwipeToken(ws, exp, sig)) return c.text('Expired or invalid review link', 403);
    return htmlReply(c, await renderMobileSwipePageHtml(ws, exp, sig));
  });

  pub.post('/os/review', async (c) => {
    const fields = Object.fromEntries(new URLSearchParams(await c.req.text()));
    const ws = String(fields.ws ?? '');
    const exp = Number(fields.exp);
    const sig = String(fields.sig ?? '');
    if (!verifyMobileSwipeToken(ws, exp, sig)) return c.text('Expired or invalid review link', 403);
    const decision = (['approve', 'skip', 'later'].includes(String(fields.decision)) ? fields.decision : 'later') as SwipeDecision;
    await decideSwipeCard(ws, String(fields.cardId ?? ''), decision, { reason: fields.reason ? String(fields.reason) : undefined });
    const flash = decision === 'approve' ? 'Approved!' : decision === 'skip' ? 'Skipped & saved rule to company memory.' : 'Saved for later.';
    return htmlReply(c, await renderMobileSwipePageHtml(ws, exp, sig, flash));
  });

  // Signed Twilio Voice & SMS Operator Door In
  pub.post('/webhooks/twilio/sms', async (c) => {
    const token = process.env.TWILIO_AUTH_TOKEN?.trim() ?? '';
    if (!token) return c.text('Not found', 404);
    const raw = await c.req.text();
    const params = Object.fromEntries(new URLSearchParams(raw));
    const sig = c.req.header('x-twilio-signature') ?? '';
    if (!verifyTwilioWebhookSignature(c.req.url, params, sig, token)) return c.text('Unauthorized', 401);
    c.header('Content-Type', 'text/xml; charset=utf-8');
    return c.body(await handleOwnerPhoneSms(params), 200);
  });

  pub.post('/webhooks/twilio/voice', async (c) => {
    const token = process.env.TWILIO_AUTH_TOKEN?.trim() ?? '';
    if (!token) return c.text('Not found', 404);
    const raw = await c.req.text();
    const params = Object.fromEntries(new URLSearchParams(raw));
    const sig = c.req.header('x-twilio-signature') ?? '';
    if (!verifyTwilioWebhookSignature(c.req.url, params, sig, token)) return c.text('Unauthorized', 401);
    c.header('Content-Type', 'text/xml; charset=utf-8');
    return c.body(await handleOwnerPhoneVoice(params), 200);
  });

  return pub;
}
