// Forkable "Open-Source Company" Protocol (`company.yaml` + Markdown Agents + Turnkey Docker).
//
// Just as Git made software open-source and forkable, `CompanyGenome` makes an entire autonomous
// Mini-Company open-source and forkable:
//   - `company.yaml`: declarative manifest (name, tagline, model runner, build mode, connectors, canvas graph)
//   - `NORTH_STAR.md` & `STYLE.md`: mission, red lines, and brand voice
//   - `agents/<slug>.md`: every employee in the org chart (reporting lines, budget, signals, instructions)
//   - `product/` & `site/` + `Dockerfile` & `docker-compose.yml`: runs standalone on ANY server via Docker!
//   - `benchmarks.json`: anonymized conversion telemetry (zero PII, zero prospect addresses, zero API keys!)

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { config } from '../core/config';
import { all, getTest, insert, insertIfAbsent, newId, now, one, tx, update } from '../core/db';
import { createTest } from '../core/engine';
import { testMetrics } from '../market/metrics';
import { generateStandaloneProductServerMjs } from './builder';
import {
  CONNECTOR_CATALOG,
  ensureMiniCompany,
  getMiniCompanyGraph,
  isSecretConfigured,
  type Department,
  type EdgeKind,
  type NodeKind,
} from './catalog';
import { generateMiniCompanyDockerFiles } from './docker-sandbox';

export const genomeAgentSchema = z.object({
  slug: z.string().min(2).max(48),
  name: z.string().min(2).max(80),
  title: z.string().min(2).max(100),
  department: z.enum(['executive', 'research', 'sales', 'marketing', 'product', 'operations']),
  reportsTo: z.string().nullable(),
  budgetUsd: z.number().min(0.1).max(500),
  autonomy: z.enum(['approval_required', 'earned_auto', 'auto_internal']),
  roleSummary: z.string().min(3).max(400),
  instructions: z.string().min(5).max(8000),
  subscribeSignals: z.array(z.string()),
  produceActions: z.array(z.string()),
  connectors: z.array(z.string()),
  posX: z.number().int(),
  posY: z.number().int(),
});

export const companyGenomeSchema = z.object({
  schemaVersion: z.literal(1),
  slug: z.string().min(2).max(80),
  displayName: z.string().min(2).max(80),
  tagline: z.string().min(3).max(220),
  idea: z.string().min(10).max(4000),
  northStar: z.string().min(10).max(10_000),
  styleGuide: z.string().min(10).max(8000),
  modelProvider: z.enum(['anthropic', 'openai', 'gemini', 'openai_compatible']),
  buildMode: z.enum(['sell_first', 'interactive_demo', 'full_mvp']),
  requiredConnectors: z.array(z.string()),
  agents: z.array(genomeAgentSchema).min(1).max(20),
  canvas: z.object({
    nodes: z.array(
      z.object({
        key: z.string().min(1),
        kind: z.enum(['sense', 'signal_filter', 'agent', 'gate', 'hand', 'product', 'mcp']),
        subtype: z.string().min(1),
        label: z.string().min(1),
        agentSlug: z.string().nullable(),
        posX: z.number().int(),
        posY: z.number().int(),
      }),
    ),
    edges: z.array(
      z.object({
        from: z.string().min(1),
        to: z.string().min(1),
        kind: z.enum(['flow', 'signal', 'action', 'approval', 'reports_to']),
        label: z.string().nullable(),
      }),
    ),
  }),
});

export type CompanyGenome = z.infer<typeof companyGenomeSchema>;

const yamlScalar = (v: string | number | boolean | null): string =>
  v === null ? 'null' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);

/** Render a clean, human-readable YAML manifest (`company.yaml`) with an embedded canonical spec comment/JSON-compatible block. */
export function renderCompanyYaml(g: CompanyGenome): string {
  return [
    `# Open-Source Mini-Company Manifest (Company in a Box v1)`,
    `# Fork & run inside Company in a Box:  pivot company fork <this-folder-or-file>`,
    `# Run standalone via Docker:    docker compose up -d --build`,
    `schemaVersion: 1`,
    `slug: ${yamlScalar(g.slug)}`,
    `displayName: ${yamlScalar(g.displayName)}`,
    `tagline: ${yamlScalar(g.tagline)}`,
    `idea: ${yamlScalar(g.idea)}`,
    `modelProvider: ${yamlScalar(g.modelProvider)}`,
    `buildMode: ${yamlScalar(g.buildMode)}`,
    `requiredConnectors: ${JSON.stringify(g.requiredConnectors)}`,
    `agents:`,
    ...g.agents.flatMap((a) => [
      `  - slug: ${yamlScalar(a.slug)}`,
      `    name: ${yamlScalar(a.name)}`,
      `    title: ${yamlScalar(a.title)}`,
      `    department: ${yamlScalar(a.department)}`,
      `    reportsTo: ${yamlScalar(a.reportsTo)}`,
      `    budgetUsd: ${a.budgetUsd}`,
      `    autonomy: ${yamlScalar(a.autonomy)}`,
      `    roleSummary: ${yamlScalar(a.roleSummary)}`,
    ]),
    ``,
    `# Canonical machine-readable genome payload (zero PII, zero secrets):`,
    `# __GENOME_JSON__: ${JSON.stringify(g)}`,
    ``,
  ].join('\n');
}

/** Emit a standalone `gtm-client.yaml` manifest for downstream multi-channel GTM engines. */
export function renderGtmClientYaml(g: CompanyGenome): string {
  return YAML.stringify({
    slug: g.slug,
    name: g.displayName,
    mode: 'agency',
    tagline: g.tagline,
    offer: g.idea,
    booking_url: `${config.publicBaseUrl}/book/${g.slug}`,
    free_work_enabled: true,
    breadcrumb_max_words: 60,
    channels: ['work_email', 'personal_form', 'free_work_brief'],
    north_star: g.northStar.trim(),
    voice_rules: g.styleGuide.trim(),
  });
}
/** Parse either a `company.yaml` file (with `__GENOME_JSON__`, standard YAML, or pure JSON) or a `CompanyGenome` object. */
export function parseCompanyGenome(input: string | unknown): CompanyGenome {
  if (typeof input === 'object' && input !== null) {
    return companyGenomeSchema.parse(input);
  }
  const text = String(input ?? '').trim();
  const marker = text.match(/^#\s*__GENOME_JSON__:\s*(\{.+\})\s*$/m);
  if (marker?.[1]) {
    return companyGenomeSchema.parse(JSON.parse(marker[1]));
  }
  try {
    return companyGenomeSchema.parse(JSON.parse(text));
  } catch {
    return companyGenomeSchema.parse(YAML.parse(text));
  }
}

/** Build the portable, PII-free `CompanyGenome` object from any live Mini-Company. */
export async function buildGenomeFromCompany(testId: string): Promise<CompanyGenome> {
  const snap = await getMiniCompanyGraph(testId);
  const test = snap.test;
  if (!test) throw new Error(`No test ${testId}`);

  const idToAgentSlug = new Map(snap.agents.map((a) => [a.id, a.slug]));
  const enabledAgents = snap.agents.filter((a) => a.enabled);

  const nodeIdToKey = new Map<string, string>();
  snap.canvas.nodes.forEach((n, idx) => {
    nodeIdToKey.set(n.id, `n${idx + 1}_${n.subtype.replace(/[^a-z0-9]/gi, '_')}`);
  });

  return {
    schemaVersion: 1,
    slug: test.slug,
    displayName: snap.blueprint.display_name,
    tagline: snap.blueprint.tagline || test.idea.slice(0, 140),
    idea: test.idea,
    northStar: snap.blueprint.north_star,
    styleGuide: snap.blueprint.style_guide,
    modelProvider: snap.blueprint.model_provider,
    buildMode: snap.blueprint.build_mode,
    requiredConnectors: [...new Set(snap.connectors.map((c) => c.provider))],
    agents: enabledAgents.map((a) => ({
      slug: a.slug,
      name: a.name,
      title: a.title || a.name,
      department: a.department,
      reportsTo: a.reports_to_id ? (idToAgentSlug.get(a.reports_to_id) ?? null) : null,
      budgetUsd: a.budget_usd,
      autonomy: a.autonomy,
      roleSummary: a.role_summary,
      instructions: a.instructions,
      subscribeSignals: JSON.parse(a.subscribe_signals_json || '[]'),
      produceActions: JSON.parse(a.produce_actions_json || '[]'),
      connectors: JSON.parse(a.connectors_json || '[]'),
      posX: a.pos_x,
      posY: a.pos_y,
    })),
    canvas: {
      nodes: snap.canvas.nodes.map((n) => ({
        key: nodeIdToKey.get(n.id)!,
        kind: n.kind as NodeKind,
        subtype: n.subtype,
        label: n.label,
        agentSlug: n.kind === 'agent' && n.ref_id ? (idToAgentSlug.get(n.ref_id) ?? null) : null,
        posX: n.pos_x,
        posY: n.pos_y,
      })),
      edges: snap.canvas.edges
        .filter((e) => nodeIdToKey.has(e.from_node_id) && nodeIdToKey.has(e.to_node_id))
        .map((e) => ({
          from: nodeIdToKey.get(e.from_node_id)!,
          to: nodeIdToKey.get(e.to_node_id)!,
          kind: e.edge_kind as EdgeKind,
          label: e.label,
        })),
    },
  };
}

/**
 * Export a Mini-Company to disk as a complete, git-ready, Dockerized Open-Source Company repository!
 * Quarantines zero PII in the public repo (`benchmarks.json` has aggregate counts only).
 */
export async function exportOpenSourceCompanyRepo(
  testId: string,
  opts: { outDir?: string; overwrite?: boolean } = {},
): Promise<{ dir: string; files: string[]; genome: CompanyGenome }> {
  const genome = await buildGenomeFromCompany(testId);
  const dir = opts.outDir ?? join(config.root, 'companies', `${genome.slug}-open-company`);
  if (!opts.overwrite && existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`${dir} already exists and is not empty.`);
  }

  const [metrics, page, artifact, invoices] = await Promise.all([
    testMetrics(testId),
    one<{ html: string }>("SELECT html FROM pages WHERE test_id = ? AND status != 'retired' ORDER BY created_at DESC LIMIT 1", testId),
    one<{ html_bundle: string }>("SELECT html_bundle FROM product_artifacts WHERE test_id = ? AND status = 'live' ORDER BY created_at DESC LIMIT 1", testId),
    all<{ amount_cents: number }>("SELECT amount_cents FROM payments_received WHERE test_id = ? AND currency = 'usd'", testId),
  ]);

  const files: string[] = [];
  const write = (rel: string, content: string) => {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    files.push(rel);
  };

  write('company.yaml', renderCompanyYaml(genome));
  write('company.genome.json', JSON.stringify(genome, null, 2) + '\n');
  write('gtm-client.yaml', renderGtmClientYaml(genome));
  write('NORTH_STAR.md', genome.northStar.trim() + '\n');
  write('STYLE.md', genome.styleGuide.trim() + '\n');

  for (const ag of genome.agents) {
    write(
      `agents/${ag.slug}.md`,
      [
        '---',
        `slug: ${ag.slug}`,
        `name: ${JSON.stringify(ag.name)}`,
        `title: ${JSON.stringify(ag.title)}`,
        `department: ${ag.department}`,
        `reportsTo: ${ag.reportsTo ?? 'null'}`,
        `budgetUsd: ${ag.budgetUsd}`,
        `autonomy: ${ag.autonomy}`,
        `connectors: ${JSON.stringify(ag.connectors)}`,
        '---',
        '',
        `# ${ag.name} (${ag.title})`,
        '',
        ag.roleSummary,
        '',
        '## Instructions',
        '',
        ag.instructions,
        '',
      ].join('\n'),
    );
  }

  const fallbackHtml = `<!doctype html><html><head><meta charset="utf-8"><title>${genome.displayName}</title></head><body style="font-family:system-ui;max-width:680px;margin:48px auto;padding:0 20px"><h1>${genome.displayName}</h1><p>${genome.tagline}</p><p>${genome.idea}</p></body></html>`;
  write('site/index.html', page?.html ?? fallbackHtml);
  write('product/index.html', artifact?.html_bundle ?? page?.html ?? fallbackHtml);
  write('product/server.mjs', generateStandaloneProductServerMjs(genome.displayName));
  write(
    'package.json',
    JSON.stringify(
      {
        name: `open-company-${genome.slug}`,
        version: '0.1.0',
        type: 'module',
        license: 'MIT',
        description: genome.tagline,
        scripts: { start: 'node product/server.mjs' },
      },
      null,
      2,
    ) + '\n',
  );

  const docker = generateMiniCompanyDockerFiles({
    slug: genome.slug,
    displayName: genome.displayName,
    modelProvider: genome.modelProvider,
  });
  for (const [name, content] of Object.entries(docker)) write(name, content);

  const paidUsd = invoices.reduce((s, r) => s + Number(r.amount_cents), 0) / 100;
  write(
    'benchmarks.json',
    JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        piiIncluded: false,
        emailsSent: metrics.sent,
        positiveReplies: metrics.positive,
        signups: metrics.signups,
        bookedCalls: metrics.calls,
        revenueCollectedUsd: paidUsd,
      },
      null,
      2,
    ) + '\n',
  );

  write('.gitignore', 'private/\ndata/\n.env\n.env.*\n!.env.example\nnode_modules/\n');
  write(
    'README.md',
    [
      `# ${genome.displayName} — Open-Source Company in a Box`,
      '',
      `> ${genome.tagline}`,
      '',
      'This repository is a **forkable Open-Source Mini-Company** built on Company in a Box. It contains the full declarative company genome (`company.yaml`), mission (`NORTH_STAR.md`), voice (`STYLE.md`), agent org chart (`agents/*.md`), live site & interactive product (`site/`, `product/`), anonymized conversion benchmarks (`benchmarks.json`), and a standalone Docker stack. **Zero customer PII or credentials are stored in Git.**',
      '',
      '## 1. Run Standalone on Any Server (Docker)',
      '',
      '```sh',
      'cp .env.example .env',
      'docker compose up -d --build',
      '# Live on http://127.0.0.1:3000 (/healthz ready)',
      '```',
      '',
      '## 2. Fork & Run Inside Company in a Box (Full Multi-Agent GTM, Calendar, Stripe & Swipe Loop)',
      '',
      '```sh',
      'npm run pivot -- company fork ./company.yaml --localize "Your City or Niche"',
      '```',
      '',
      '## Agent Org Chart',
      '',
      ...genome.agents.map((a) => `- **${a.name}** (*${a.title}*, \`${a.department}\`, reports to \`${a.reportsTo ?? 'Founder'}\`, budget \`$${a.budgetUsd.toFixed(2)}\`): ${a.roleSummary}`),
      '',
    ].join('\n'),
  );

  return { dir, files, genome };
}

/**
 * Fork an Open-Source Company from a `CompanyGenome` object, `company.yaml` text, or directory path!
 * Starts with fresh zero-evidence execution state, optional localization (e.g. "Austin, TX"),
 * local workspace permissions, and restores the entire custom Org Chart & Drag-and-Drop Canvas!
 */
export async function forkOpenSourceCompany(
  workspaceId: string,
  source: string | CompanyGenome,
  opts: {
    localize?: string;
    displayName?: string;
    budgetUsd?: number;
    deskOnly?: boolean;
    forkedFrom?: string;
  } = {},
) {
  let raw: string | unknown = source;
  let provenance = opts.forkedFrom ?? null;
  if (typeof source === 'string' && !source.includes('\n') && !source.trim().startsWith('{') && !source.includes('__GENOME_JSON__')) {
    const candidatePath = existsSync(join(source, 'company.yaml'))
      ? join(source, 'company.yaml')
      : existsSync(join(source, 'company.genome.json'))
        ? join(source, 'company.genome.json')
        : existsSync(source)
          ? source
          : join(config.root, 'examples', source, 'company.yaml');
    if (!existsSync(candidatePath)) throw new Error(`Could not find company.yaml or genome at ${source}`);
    raw = readFileSync(candidatePath, 'utf8');
    provenance ||= source;
  }

  const g = parseCompanyGenome(raw);
  const loc = opts.localize?.trim();
  const displayName = (opts.displayName?.trim() || (loc ? `${g.displayName} (${loc})` : g.displayName)).slice(0, 80);
  const idea = loc ? `${g.idea} Localized focus: ${loc}.` : g.idea;
  const northStar = loc ? `${g.northStar}\n\n## Fork Localization\nFocused specifically on: **${loc}**.` : g.northStar;

  const test = await createTest(idea, {
    workspaceId,
    budgetUsd: opts.budgetUsd,
    deskOnly: opts.deskOnly ?? true,
  });

  const endsAt = new Date(Date.parse(test.created_at) + 7 * 86_400_000).toISOString();
  await insertIfAbsent('company_runs', {
    test_id: test.id,
    plan_json: JSON.stringify({
      version: 1,
      name: displayName,
      idea: idea.slice(0, 12_000),
      days: 7,
      targetCalls: 3,
      prototype: g.buildMode === 'sell_first' ? 'none' : 'time-estimator',
    }),
    ends_at: endsAt,
  });

  const t = now();
  await tx(async () => {
    await insert('company_blueprints', {
      test_id: test.id,
      workspace_id: workspaceId,
      display_name: displayName,
      tagline: loc ? `${g.tagline} (${loc})`.slice(0, 200) : g.tagline,
      north_star: northStar,
      style_guide: g.styleGuide,
      model_provider: g.modelProvider,
      model_smart: null,
      model_fast: null,
      model_base_url: null,
      build_mode: g.buildMode,
      autonomy_mode: 'review', // Never import live auto-send authority from an external fork!
      heartbeat_enabled: 1,
      heartbeat_minutes: 60,
      public_agent_facts: 1,
      timezone: 'America/Chicago',
      digest_hour: 8,
      booking_config_json: '{}',
      forked_from: provenance || g.slug,
      created_at: t,
      updated_at: t,
    });

    const connectorByProvider = new Map<string, string>();
    for (const prov of g.requiredConnectors) {
      const cat = CONNECTOR_CATALOG.find((c) => c.provider === prov);
      const cid = newId('con');
      connectorByProvider.set(prov, cid);
      await insert('company_connectors', {
        id: cid,
        workspace_id: workspaceId,
        test_id: test.id,
        provider: prov,
        kind: prov === 'mcp_server' ? 'mcp' : (cat?.kind ?? 'both'),
        label: cat?.label ?? prov,
        status: isSecretConfigured(cat?.defaultSecretRef) ? 'connected' : 'disconnected',
        auth_mode: cat?.authMode ?? 'api_key',
        account_handle: null,
        config_json: JSON.stringify({ setupGuide: cat?.setupGuide ?? '' }),
        secret_ref: cat?.defaultSecretRef ?? null,
        last_checked_at: t,
        last_error: null,
        created_at: t,
        updated_at: t,
      });
    }

    const slugToAgentId = new Map<string, string>();
    for (const ag of g.agents) {
      const aid = newId('agt');
      slugToAgentId.set(ag.slug, aid);
      await insert('company_agents', {
        id: aid,
        test_id: test.id,
        workspace_id: workspaceId,
        slug: ag.slug,
        name: ag.name,
        title: ag.title,
        department: ag.department as Department,
        reports_to_id: null,
        adapter_kind: 'builtin_llm',
        adapter_config_json: '{}',
        role_summary: ag.roleSummary,
        instructions: ag.instructions,
        subscribe_signals_json: JSON.stringify(ag.subscribeSignals),
        produce_actions_json: JSON.stringify(ag.produceActions),
        connectors_json: JSON.stringify(ag.connectors),
        schedule_cron: null,
        heartbeat_minutes: 60,
        model_tier: 'smart',
        budget_usd: Math.min(ag.budgetUsd, 10),
        spent_usd: 0,
        autonomy: 'approval_required', // Fork always starts in safe human-review mode!
        enabled: 1,
        clean_approvals: 0,
        skipped_drafts: 0,
        pos_x: ag.posX,
        pos_y: ag.posY,
        created_at: t,
        updated_at: t,
      });
    }

    // Wire reporting lines in second pass once all agent IDs exist.
    for (const ag of g.agents) {
      if (ag.reportsTo && slugToAgentId.has(ag.reportsTo)) {
        const aid = slugToAgentId.get(ag.slug)!;
        const pid = slugToAgentId.get(ag.reportsTo)!;
        if (aid !== pid) await update('company_agents', aid, { reports_to_id: pid });
      }
    }

    const keyToNodeId = new Map<string, string>();
    for (const n of g.canvas.nodes) {
      const nid = newId('nd');
      keyToNodeId.set(n.key, nid);
      const refId =
        n.agentSlug && slugToAgentId.has(n.agentSlug)
          ? slugToAgentId.get(n.agentSlug)!
          : connectorByProvider.get(n.subtype) ?? null;
      await insert('company_canvas_nodes', {
        id: nid,
        test_id: test.id,
        workspace_id: workspaceId,
        kind: n.kind,
        subtype: n.subtype,
        label: n.label,
        ref_id: refId,
        pos_x: n.posX,
        pos_y: n.posY,
        config_json: '{}',
        status: 'ready',
        created_at: t,
        updated_at: t,
      });
    }

    for (const e of g.canvas.edges) {
      const fromId = keyToNodeId.get(e.from);
      const toId = keyToNodeId.get(e.to);
      if (fromId && toId && fromId !== toId) {
        await insertIfAbsent('company_canvas_edges', {
          id: newId('edg'),
          test_id: test.id,
          workspace_id: workspaceId,
          from_node_id: fromId,
          to_node_id: toId,
          edge_kind: e.kind,
          label: e.label,
          created_at: t,
        });
      }
    }
  });

  await ensureMiniCompany(test.id);
  return { testId: test.id, slug: test.slug, displayName, forkedFrom: provenance || g.slug };
}

/** List built-in open-source company templates shipped under `examples/<dir>/company.yaml`. */
export function listExampleCompanyTemplates(): { id: string; displayName: string; tagline: string; buildMode: string; agentsCount: number }[] {
  const examplesDir = join(config.root, 'examples');
  if (!existsSync(examplesDir)) return [];
  const out: { id: string; displayName: string; tagline: string; buildMode: string; agentsCount: number }[] = [];
  for (const entry of readdirSync(examplesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const yamlPath = join(examplesDir, entry.name, 'company.yaml');
    if (!existsSync(yamlPath)) continue;
    try {
      const g = parseCompanyGenome(readFileSync(yamlPath, 'utf8'));
      out.push({
        id: entry.name,
        displayName: g.displayName,
        tagline: g.tagline,
        buildMode: g.buildMode,
        agentsCount: g.agents.length,
      });
    } catch {}
  }
  return out;
}
