// Company in a Box Hono API & Public Edge Sub-Routers.
// Keeps all Company in a Box HTTP endpoints modular in one file so src/server.ts and src/public.ts
// mount them with two lines each. Every /api/os/* route inherits the dashboard's workspace authentication
// and readOnly guards; the public routes here are the ones only a company has (see createCompanyOsPublicRoutes).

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
} from '../access/accounts';
import { SESSION_COOKIE, type Principal } from '../access/auth';
import { all, one, run, update } from '../core/db';
import { createTest } from '../core/engine';
import { availableModelProviders } from '../model/model-gateway';
import type { Test } from '../core/types';
import { architectMiniCompany, decomposeBrainDump, executeCompanyAgent } from './architect';
import {
  attachStripeCheckoutSession,
  createCompanyInvoice,
  listCompanyInvoices,
} from './billing';
import { getAvailableBookingSlots } from './booking-engine';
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
import { buildFreeWorkBrief, listFreeWorkBriefs } from './free-work';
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

/** Authenticated Company in a Box API sub-app mounted at `/api/os`. */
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

  os.get('/templates', (c) => c.json({ templates: listExampleCompanyTemplates() }));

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
      operator: c.get('who').operator === true,
    });
    return c.json({ ...res, remaining: (await getUnifiedSwipeDeck(ws(c), 50)).length });
  };
  os.post('/swipe/:cardId', handleSwipeDecide);
  os.post('/swipe/:cardId/decide', handleSwipeDecide);
  os.get('/digest', async (c) => c.json(await buildExecutiveDigest(ws(c), Number(c.req.query('hours') || 24))));

  // --- Built-in Company in a Box MCP Server over HTTP JSON-RPC (`POST /api/os/mcp`) ---
  os.post('/mcp', async (c) => {
    const who = c.get('who');
    const payload = await c.req.json();
    const reply = await handleMcpRpc(payload, who.workspaceId, Boolean(who.readOnly));
    if (!reply) return c.body(null, 202);
    return c.json(reply);
  });

  return os;
}

/** What the public edge (src/public.ts) lends these routes, so there is one set of headers, one body cap and one error path. */
export interface PublicEdge {
  /** Send one of our HTML documents with a policy that allows only its own inline blocks. */
  html(c: Context, html: string, status?: 200 | 400 | 403 | 404): Response;
  /** The body as text, or null when it is larger than `max` bytes. */
  body(c: Context, max: number): Promise<string | null>;
  /** Security headers on every response, and any failure turned into a plain 500. */
  guard(handler: (c: Context) => Response | Promise<Response>): (c: Context) => Response | Promise<Response>;
}

const FORM_MAX_BYTES = 16 * 1024;

/**
 * The public routes only a company has: its prototype (/app/:slug), open booking slots as JSON, AgentFacts, the
 * signed review deck (/os/review) and the owner's phone line. Pages every test shares (/book, /pay, /briefs) and
 * the Stripe webhook are in src/public.ts, once.
 */
export function createCompanyOsPublicRoutes(edge: PublicEdge): Hono {
  const pub = new Hono();
  const htmlReply = edge.html;
  const form = async (c: Context): Promise<Record<string, string> | null> => {
    const raw = await edge.body(c, FORM_MAX_BYTES);
    return raw === null ? null : Object.fromEntries(new URLSearchParams(raw));
  };

  // MIT Project NANDA AgentFacts & A2A Discovery
  pub.get('/.well-known/agent-facts.json', edge.guard(async (c) => {
    const rows = await all<{ test_id: string }>('SELECT test_id FROM company_blueprints WHERE public_agent_facts = 1 ORDER BY updated_at DESC LIMIT 100');
    const facts = (await Promise.all(rows.map((r) => buildCompanyAgentFacts(r.test_id)))).filter(Boolean);
    return c.json({ protocol: 'nanda-agentfacts/1.0', count: facts.length, companies: facts });
  }));

  pub.get('/c/:slug/agent-facts.json', edge.guard(async (c) => {
    const slug = c.req.param('slug') ?? '';
    const test = await one<{ id: string }>('SELECT id FROM tests WHERE slug = ? OR id = ? LIMIT 1', slug, slug);
    const facts = test ? await buildCompanyAgentFacts(test.id) : null;
    return facts ? c.json(facts) : c.text('Not found', 404);
  }));

  pub.get('/book/:slug/slots.json', edge.guard(async (c) => {
    const avail = await getAvailableBookingSlots(c.req.param('slug') ?? '', { viewerTimezone: c.req.query('tz') });
    if (!avail) return c.json({ error: 'Not found' }, 404);
    return c.json({
      company: avail.blueprint.display_name,
      meetingType: avail.meetingType,
      timezone: avail.viewerTimezone,
      slots: avail.slots,
    });
  }));

  // Live Interactive Prototype & MVP Product Artifacts (/app/:slug)
  pub.get('/app/:slug', edge.guard(async (c) => {
    const art = await getLiveProductArtifactBySlug(c.req.param('slug') ?? '');
    return art ? htmlReply(c, art.html_bundle) : c.text('Not found', 404);
  }));

  // Signed Two-Step Mobile Tinder-Swipe Morning Deck (/os/review)
  pub.get('/os/review', edge.guard(async (c) => {
    const ws = c.req.query('ws') ?? '';
    const exp = Number(c.req.query('exp'));
    const sig = c.req.query('sig') ?? '';
    if (!verifyMobileSwipeToken(ws, exp, sig)) return c.text('Expired or invalid review link', 403);
    return htmlReply(c, await renderMobileSwipePageHtml(ws, exp, sig));
  }));

  pub.post('/os/review', edge.guard(async (c) => {
    const fields = await form(c);
    if (!fields) return c.text('Too large', 413);
    const ws = String(fields.ws ?? '');
    const exp = Number(fields.exp);
    const sig = String(fields.sig ?? '');
    if (!verifyMobileSwipeToken(ws, exp, sig)) return c.text('Expired or invalid review link', 403);
    const decision = (['approve', 'skip', 'later'].includes(String(fields.decision)) ? fields.decision : 'later') as SwipeDecision;
    const cardId = String(fields.cardId ?? '');
    let flash: string;
    try {
      await decideSwipeCard(ws, cardId, decision, { reason: fields.reason ? String(fields.reason) : undefined });
      // A send batch ('ap:') goes out once approved. An agent's draft is only recorded: nothing sends it yet.
      flash =
        decision === 'approve'
          ? cardId.startsWith('ap:')
            ? 'Approved.'
            : 'Approved and recorded. Agent drafts are not sent automatically yet.'
          : decision === 'skip'
            ? 'Skipped & saved rule to company memory.'
            : 'Saved for later.';
    } catch (e) {
      // For example: only the operator approves spending, and not from this link.
      flash = e instanceof Error ? e.message : 'That could not be decided here.';
    }
    return htmlReply(c, await renderMobileSwipePageHtml(ws, exp, sig, flash));
  }));

  // Signed Twilio Voice & SMS Operator Door In
  pub.post('/webhooks/twilio/sms', edge.guard(async (c) => {
    const token = process.env.TWILIO_AUTH_TOKEN?.trim() ?? '';
    if (!token) return c.text('Not found', 404);
    const params = await form(c);
    if (!params) return c.text('Too large', 413);
    const sig = c.req.header('x-twilio-signature') ?? '';
    if (!verifyTwilioWebhookSignature(c.req.url, params, sig, token)) return c.text('Unauthorized', 401);
    c.header('Content-Type', 'text/xml; charset=utf-8');
    return c.body(await handleOwnerPhoneSms(params), 200);
  }));

  pub.post('/webhooks/twilio/voice', edge.guard(async (c) => {
    const token = process.env.TWILIO_AUTH_TOKEN?.trim() ?? '';
    if (!token) return c.text('Not found', 404);
    const params = await form(c);
    if (!params) return c.text('Too large', 413);
    const sig = c.req.header('x-twilio-signature') ?? '';
    if (!verifyTwilioWebhookSignature(c.req.url, params, sig, token)) return c.text('Unauthorized', 401);
    c.header('Content-Type', 'text/xml; charset=utf-8');
    return c.body(await handleOwnerPhoneVoice(params), 200);
  }));

  return pub;
}
