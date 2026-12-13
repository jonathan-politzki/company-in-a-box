// JSON-RPC 2.0 Model Context Protocol (MCP) server over HTTP (`POST /api/os/mcp`) and stdio (`pivot mcp`).

import { createInterface } from 'node:readline';
import { createTest } from '../core/engine';
import { architectMiniCompany, decomposeBrainDump, executeCompanyAgent } from './architect';
import { buildCompanyProductArtifact } from './builder';
import { ensureMiniCompany, getMiniCompanyGraph } from './catalog';
import { buildFreeWorkBrief } from './free-work';
import { forkOpenSourceCompany } from './genome';
import { launchMiniCompanyFromWedge, runPopulationHunt } from './population';
import { sanitizeRemoteForkSource } from './provisioner';
import {
  forgeCompanyTool,
  listAgentBusMessages,
  onboardApprenticeFromTranscript,
  replyAgentBusMessage,
  runForgedCompanyTool,
  sendAgentBusMessage,
} from './runtime-primitives';
import {
  buildSetupAndStackManifest,
  harvestSignalsToIdeaCandidates,
  prepareIncorporationPacket,
  provisionCloudflareDnsRecords,
  provisionGitHubCompanyRepository,
  provisionStripeConnectAccount,
  provisionStripePaymentLink,
} from './stack-apis';
import { buildExecutiveDigest, decideSwipeCard, getUnifiedSwipeDeck, type SwipeDecision } from './swipe-and-digest';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, any>, workspaceId: string) => Promise<unknown>;
}

export const COMPANY_OS_MCP_TOOLS: McpToolDef[] = [
  {
    name: 'portfolio_status',
    description: 'Executive digest across all Mini-Companies: Above-the-Line alerts, booked calls, revenue, spend, and Morning Swipe queue.',
    inputSchema: { type: 'object', properties: { sinceHours: { type: 'number' } }, additionalProperties: false },
    run: (args, ws) => buildExecutiveDigest(ws, Number(args.sinceHours) || 24),
  },
  {
    name: 'create_mini_company',
    description: 'Create a single autonomous Mini-Company in a box with its North Star, Brand Style, Org Chart of Agents, Connectors, and Drag-and-Drop Canvas.',
    inputSchema: {
      type: 'object',
      properties: {
        displayName: { type: 'string' },
        idea: { type: 'string' },
        buildMode: { type: 'string', enum: ['sell_first', 'interactive_demo', 'full_mvp'] },
        budgetUsd: { type: 'number' },
        deskOnly: { type: 'boolean' },
      },
      required: ['idea'],
      additionalProperties: false,
    },
    async run(args, ws) {
      const test = await createTest(String(args.idea), { workspaceId: ws, budgetUsd: args.budgetUsd, deskOnly: args.deskOnly ?? true });
      const bp = await ensureMiniCompany(test.id, { displayName: args.displayName, buildMode: args.buildMode });
      return { testId: test.id, slug: test.slug, displayName: bp.display_name, buildMode: bp.build_mode };
    },
  },
  {
    name: 'drop_brain_dump',
    description: 'Decompose a raw, messy voice transcript, essay, or X thread into 1..10 autonomous Mini-Companies.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        maxCompanies: { type: 'number' },
        budgetUsdEach: { type: 'number' },
        deskOnly: { type: 'boolean' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    run: (args, ws) =>
      decomposeBrainDump(ws, String(args.text), {
        maxCompanies: args.maxCompanies,
        budgetUsdEach: args.budgetUsdEach,
        deskOnly: args.deskOnly,
      }),
  },
  {
    name: 'hunt_population',
    description: 'Work backwards from any population ("Follow the Money" 2-stage needle funnel) to find sourced unmet needs and distill Company Wedges.',
    inputSchema: {
      type: 'object',
      properties: {
        populationQuery: { type: 'string' },
        geography: { type: 'string' },
        maxEntities: { type: 'number' },
        autoLaunchTopWedge: { type: 'boolean' },
      },
      required: ['populationQuery'],
      additionalProperties: false,
    },
    async run(args, ws) {
      const hunt = await runPopulationHunt(ws, {
        populationQuery: String(args.populationQuery),
        geography: args.geography,
        maxEntities: args.maxEntities,
      });
      if (args.autoLaunchTopWedge && hunt.wedges.length > 0) {
        const launched = await launchMiniCompanyFromWedge(ws, hunt.id, 0);
        return { hunt, launched };
      }
      return hunt;
    },
  },
  {
    name: 'get_company_canvas',
    description: 'Read a Mini-Company’s North Star, Style Guide, Org Chart of Agents, Connectors/MCPs, Memories, and Drag-and-Drop Canvas Graph.',
    inputSchema: { type: 'object', properties: { testId: { type: 'string' } }, required: ['testId'], additionalProperties: false },
    run: (args) => getMiniCompanyGraph(String(args.testId)),
  },
  {
    name: 'architect_company',
    description: 'Modify a Mini-Company in plain English: add/edit custom agents (marketing, SDR, builder), change voice/style, switch model vendor, or add MCPs.',
    inputSchema: {
      type: 'object',
      properties: { testId: { type: 'string' }, instruction: { type: 'string' } },
      required: ['testId', 'instruction'],
      additionalProperties: false,
    },
    run: (args) => architectMiniCompany(String(args.testId), String(args.instruction)),
  },
  {
    name: 'run_company_agent',
    description: 'Run an agent in a Mini-Company’s Org Chart (enforcing per-agent USD budget and queuing outputs to the Swipe Deck).',
    inputSchema: {
      type: 'object',
      properties: { testId: { type: 'string' }, agentSlug: { type: 'string' }, directive: { type: 'string' } },
      required: ['testId', 'agentSlug'],
      additionalProperties: false,
    },
    run: (args) => executeCompanyAgent(String(args.testId), String(args.agentSlug), { directive: args.directive }),
  },
  {
    name: 'build_free_work_brief',
    description: 'Create a cited 4-slide preemptive Free-Work Executive Brief (/briefs/:token) for a target account.',
    inputSchema: {
      type: 'object',
      properties: { testId: { type: 'string' }, targetOrg: { type: 'string' }, targetPerson: { type: 'string' }, targetEmail: { type: 'string' } },
      required: ['testId', 'targetOrg'],
      additionalProperties: false,
    },
    run: (args) =>
      buildFreeWorkBrief(String(args.testId), {
        targetOrg: String(args.targetOrg),
        targetPerson: args.targetPerson,
        targetEmail: args.targetEmail,
      }),
  },
  {
    name: 'build_product_mvp',
    description: 'Build or update a Mini-Company’s interactive workflow prototype (/app/:slug) and Dockerized MVP bundle.',
    inputSchema: {
      type: 'object',
      properties: { testId: { type: 'string' }, tier: { type: 'string', enum: ['sell_first', 'interactive_demo', 'full_mvp'] } },
      required: ['testId'],
      additionalProperties: false,
    },
    run: (args) => buildCompanyProductArtifact(String(args.testId), { tier: args.tier }),
  },
  {
    name: 'swipe_queue',
    description: 'List pending cards in the Morning Tinder-Swipe Deck across all Mini-Companies.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, additionalProperties: false },
    run: (args, ws) => getUnifiedSwipeDeck(ws, Number(args.limit) || 25),
  },
  {
    name: 'swipe_decide',
    description: 'Decide on a card in the Swipe Deck: approve (right), skip with a reason that trains future drafts (left), or later (up).',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'skip', 'later'] },
        reason: { type: 'string' },
        editedBody: { type: 'string' },
      },
      required: ['cardId', 'decision'],
      additionalProperties: false,
    },
    run: (args, ws) =>
      decideSwipeCard(ws, String(args.cardId), args.decision as SwipeDecision, {
        reason: args.reason,
        editedBody: args.editedBody,
      }),
  },
  {
    name: 'fork_open_company',
    description: 'Fork an Open-Source Company template (`ai-native-rebuild`, `chicago-smb-automation`, `oss-cloud-commercializer`, or path to `company.yaml`) in safe human-review mode.',
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string' }, localize: { type: 'string' }, deskOnly: { type: 'boolean' } },
      required: ['source'],
      additionalProperties: false,
    },
    run: (args, ws) =>
      forkOpenSourceCompany(ws, sanitizeRemoteForkSource(args.source) as any, {
        localize: args.localize,
        deskOnly: args.deskOnly ?? true,
      }),
  },
  {
    name: 'stack_readiness_manifest',
    description: 'Inspect configured API connectors, model providers, mobile PWA/Swipe URLs, and full company stack APIs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: (_args, ws) => Promise.resolve(buildSetupAndStackManifest(ws)),
  },
  {
    name: 'prepare_incorporation',
    description: 'Generate a Delaware C-Corp or LLC Formation Packet + Computer-Use browser trajectory (Stripe Atlas / Firstbase / Clerky) stopping safely before officer KYC & signature.',
    inputSchema: {
      type: 'object',
      properties: {
        testId: { type: 'string' },
        provider: { type: 'string', enum: ['stripe_atlas', 'firstbase', 'clerky'] },
        structure: { type: 'string', enum: ['delaware_c_corp', 'delaware_llc'] },
        legalStem: { type: 'string' },
      },
      required: ['testId'],
      additionalProperties: false,
    },
    run: (args) =>
      prepareIncorporationPacket(String(args.testId), {
        provider: args.provider,
        structure: args.structure,
        legalStem: args.legalStem,
      }),
  },
  {
    name: 'provision_company_stack',
    description: 'Execute programmatic infrastructure APIs for a Mini-Company: Stripe Connect sub-account, Stripe Payment Link, Cloudflare DNS zone records, or GitHub repository creation.',
    inputSchema: {
      type: 'object',
      properties: {
        testId: { type: 'string' },
        action: { type: 'string', enum: ['stripe_connect', 'stripe_payment_link', 'cloudflare_dns', 'github_repo'] },
        title: { type: 'string' },
        amountCents: { type: 'number' },
        domain: { type: 'string' },
        zoneId: { type: 'string' },
        repoName: { type: 'string' },
      },
      required: ['testId', 'action'],
      additionalProperties: false,
    },
    async run(args) {
      const id = String(args.testId);
      switch (args.action) {
        case 'stripe_connect':
          return provisionStripeConnectAccount(id);
        case 'stripe_payment_link':
          return provisionStripePaymentLink(id, { title: String(args.title || 'Pilot'), amountCents: Number(args.amountCents || 50000) });
        case 'cloudflare_dns':
          return provisionCloudflareDnsRecords(id, { domain: String(args.domain || ''), zoneId: String(args.zoneId || '') });
        case 'github_repo':
          return provisionGitHubCompanyRepository(id, { repoName: args.repoName });
        default:
          throw new Error(`Unsupported stack action: ${String(args.action)}`);
      }
    },
  },
  {
    name: 'harvest_signals_to_ideas',
    description: 'Pipe sourced public Buy mandates, RFPs, or complaint signals into Company in a Box idea_candidates so new companies start from observed market pull.',
    inputSchema: {
      type: 'object',
      properties: {
        signals: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              problem: { type: 'string' },
              buyerWho: { type: 'string' },
              suggestedOffer: { type: 'string' },
              sourceUrl: { type: 'string' },
              quote: { type: 'string' },
            },
            required: ['title', 'problem', 'buyerWho', 'suggestedOffer', 'sourceUrl', 'quote'],
          },
        },
      },
      required: ['signals'],
      additionalProperties: false,
    },
    run: (args, ws) => harvestSignalsToIdeaCandidates(ws, args.signals),
  },
  {
    name: 'onboard_apprentice_role',
    description: 'Distill a raw coaching or Computer-Use session transcript into a specialist Apprentice agent (`daily` cadence, groove steps, Do/Never rules) that graduates to weekly/monthly cadence.',
    inputSchema: {
      type: 'object',
      properties: { testId: { type: 'string' }, transcript: { type: 'string' }, channelHint: { type: 'string' } },
      required: ['testId', 'transcript'],
      additionalProperties: false,
    },
    run: (args) => onboardApprenticeFromTranscript(String(args.testId), { transcript: String(args.transcript), channelHint: args.channelHint }),
  },
  {
    name: 'agent_bus_message',
    description: 'Send, read, or reply on the internal `@agent` peer-to-peer mailbox so specialist channel seats (`@linkedin`, `@x`, `@instagram`, `@outbound`) coordinate without account collision.',
    inputSchema: {
      type: 'object',
      properties: {
        testId: { type: 'string' },
        action: { type: 'string', enum: ['send', 'inbox', 'reply'] },
        fromAgentSlug: { type: 'string' },
        toAgentSlug: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        messageId: { type: 'string' },
      },
      required: ['testId', 'action'],
      additionalProperties: false,
    },
    async run(args) {
      const tid = String(args.testId);
      if (args.action === 'inbox') return listAgentBusMessages(tid, args.toAgentSlug);
      if (args.action === 'reply') return replyAgentBusMessage(tid, String(args.messageId), String(args.body || ''));
      return sendAgentBusMessage(tid, {
        fromAgentSlug: String(args.fromAgentSlug || 'chief-of-staff'),
        toAgentSlug: String(args.toAgentSlug || ''),
        subject: String(args.subject || 'Teammate request'),
        body: String(args.body || ''),
      });
    },
  },
  {
    name: 'forge_runtime_tool',
    description: 'Create, self-test, or execute a custom ES-module tool in an isolated zero-secret child Node process (`data/forged/<companyId>/<tool>.mjs`).',
    inputSchema: {
      type: 'object',
      properties: {
        testId: { type: 'string' },
        action: { type: 'string', enum: ['forge', 'run'] },
        name: { type: 'string' },
        description: { type: 'string' },
        codeMjs: { type: 'string' },
        payload: { type: 'object' },
      },
      required: ['testId', 'action', 'name'],
      additionalProperties: false,
    },
    run: (args) =>
      args.action === 'run'
        ? runForgedCompanyTool(String(args.testId), String(args.name), (args.payload as Record<string, unknown>) ?? {})
        : forgeCompanyTool(String(args.testId), {
            name: String(args.name),
            description: String(args.description || args.name),
            codeMjs: String(args.codeMjs || ''),
            sampleInput: (args.payload as Record<string, unknown>) ?? {},
          }),
  },
];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

/** Pure JSON-RPC 2.0 MCP message handler (returns null for notifications that expect no response). */
export async function handleMcpRpc(msg: JsonRpcRequest, workspaceId = 'ws_default', readOnly = false): Promise<Record<string, unknown> | null> {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const id = msg.id ?? null;
  const method = String(msg.method ?? '');

  if (method.startsWith('notifications/')) return null;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'pivot-company-os', version: '0.2.0' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: COMPANY_OS_MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      },
    };
  }
  if (method === 'tools/call') {
    const toolName = String(msg.params?.name ?? '');
    const tool = COMPANY_OS_MCP_TOOLS.find((t) => t.name === toolName);
    if (!tool) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown MCP tool: ${toolName}` } };
    }
    const isRead =
      toolName === 'portfolio_status' ||
      toolName === 'get_company_canvas' ||
      toolName === 'swipe_queue' ||
      toolName === 'stack_readiness_manifest';
    if (readOnly && !isRead) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Refused: session is read-only.' }] } };
    }
    try {
      const out = await tool.run((msg.params?.arguments as Record<string, any>) ?? {}, workspaceId);
      const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
    } catch (e) {
      const errText = e instanceof Error ? e.message : String(e);
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Error: ${errText}` }] } };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

/** Start the MCP server over stdio (`pivot mcp`) for Claude Desktop, Cursor, or CLI agent harnesses. */
export function serveMcpStdio(workspaceId = process.env.PIVOT_WORKSPACE || 'ws_default'): Promise<void> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        return;
      }
      const reply = await handleMcpRpc(parsed, workspaceId, false);
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
    });
    rl.on('close', () => resolve());
  });
}
