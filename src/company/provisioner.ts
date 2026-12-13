// Domain/DNS planning, connector configuration, external MCP tool discovery, and supervised browser login tasks.

import { config } from '../core/config';
import { all, getTest, insert, insertIfAbsent, newId, now, one, run, update } from '../core/db';
import { request } from '../core/http';
import { CONNECTOR_CATALOG, ensureMiniCompany, isSecretConfigured, type CompanyConnector } from './catalog';

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

/**
 * SSRF guard for user-supplied webhook & external MCP URLs.
 * Always blocks cloud metadata / link-local addresses; in token-protected remote server mode,
 * enforces HTTPS and refuses loopback / RFC1918 private addresses.
 */
export function assertSafeOutboundUrl(rawUrl: string): string {
  let u: URL;
  try {
    u = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error('Enter a valid HTTP(S) URL.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isMetadataOrWildcard =
    host === '0.0.0.0' ||
    host === '::' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:');
  if (isMetadataOrWildcard) {
    throw new Error('Refused restricted link-local or cloud metadata URL.');
  }

  const remoteProtected = Boolean(process.env.PIVOT_DASHBOARD_TOKEN?.trim());
  if (remoteProtected) {
    if (u.protocol !== 'https:') throw new Error('Remote deployments require https:// endpoints.');
    const isPrivate =
      host === 'localhost' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (isPrivate) throw new Error('Refused private/loopback address on a remote server.');
  }
  return u.toString();
}

/** Validate a `fork` source arriving over HTTP or MCP so remote callers cannot read arbitrary filesystem paths. */
export function sanitizeRemoteForkSource(source: unknown): string | Record<string, unknown> {
  if (typeof source === 'object' && source !== null) return source as Record<string, unknown>;
  const s = String(source ?? '').trim();
  if (!s) throw new Error('Fork source is required (template slug or inline company.yaml).');
  if (s.startsWith('{') || s.includes('__GENOME_JSON__') || s.includes('\n')) return s;
  if (!TEMPLATE_SLUG_RE.test(s)) {
    throw new Error('Over HTTP/MCP, fork source must be an examples/ template slug (e.g. "chicago-smb-automation") or inline company.yaml content.');
  }
  return s;
}

export interface DnsRecordPlan {
  type: 'A' | 'CNAME' | 'TXT' | 'MX';
  name: string;
  value: string;
  purpose: string;
}

/** Build the complete DNS + Email Deliverability record set for a Mini-Company's custom domain. */
export function buildCompanyDnsPlan(domain: string, publicEdgeHost?: string): DnsRecordPlan[] {
  const d = domain.trim().toLowerCase();
  if (!DOMAIN_RE.test(d)) throw new Error('Enter a valid domain name (e.g. acmeops.ai).');
  let edgeHost = publicEdgeHost?.trim() || '';
  if (!edgeHost) {
    try {
      edgeHost = new URL(config.publicBaseUrl).hostname;
    } catch {
      edgeHost = 'edge.yourdomain.com';
    }
  }
  return [
    { type: 'CNAME', name: '@', value: edgeHost, purpose: 'Routes landing page (/), booking (/book), briefs (/briefs) & checkout (/pay) to Company in a Box Public Edge.' },
    { type: 'CNAME', name: 'www', value: d, purpose: 'Redirects www traffic to apex.' },
    { type: 'TXT', name: '@', value: 'v=spf1 include:_spf.google.com include:spf.efwd.registrar-servers.com ~all', purpose: 'SPF sender authorization for dedicated company mailbox.' },
    { type: 'TXT', name: `_dmarc.${d}`, value: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${d}; pct=100`, purpose: 'DMARC protection so cold outreach protects sender reputation.' },
  ];
}

/** Suggest clean brandable domain candidates and optionally probe public RDAP availability when live. */
export async function searchCompanyDomains(
  companyNameOrSlug: string,
  opts: { liveLookup?: boolean; checker?: (domain: string) => Promise<'available' | 'registered' | 'unknown'> } = {},
) {
  const stem = companyNameOrSlug.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 22) || 'company';
  const candidates = [`${stem}.ai`, `${stem}hq.com`, `get${stem}.com`, `${stem}ops.com`, `try${stem}.io`];

  const check =
    opts.checker ??
    (async (domain: string): Promise<'available' | 'registered' | 'unknown'> => {
      if (!opts.liveLookup || config.isTest) return 'unknown';
      try {
        await request('rdap', `https://rdap.org/domain/${encodeURIComponent(domain)}`, { method: 'GET', timeoutMs: 5_000, retries: 0, label: 'rdap lookup' });
        return 'registered';
      } catch (e: any) {
        if (e?.status === 404) return 'available';
        return 'unknown';
      }
    });

  const results = [];
  for (const domain of candidates) {
    const availability = await check(domain);
    results.push({ domain, availability, dnsPlan: buildCompanyDnsPlan(domain) });
  }
  return results;
}

/** Configure or update a connector (OAuth handle, env secret_ref, or external MCP endpoint) for a Mini-Company. */
export async function configureCompanyConnector(
  testId: string,
  input: {
    connectorId?: string;
    provider: string;
    label?: string;
    accountHandle?: string | null;
    secretRef?: string | null;
    authMode?: CompanyConnector['auth_mode'];
    mcpUrl?: string | null;
    status?: CompanyConnector['status'];
  },
) {
  const bp = await ensureMiniCompany(testId);
  const cat = CONNECTOR_CATALOG.find((c) => c.provider === input.provider);
  const rawSecretRef = input.secretRef !== undefined ? (input.secretRef?.trim() || null) : (cat?.defaultSecretRef ?? null);
  const secretRef =
    input.provider === 'mcp_server'
      ? rawSecretRef && /^MCP_BEARER_[A-Z0-9_]{1,48}$/.test(rawSecretRef)
        ? rawSecretRef
        : null
      : rawSecretRef;
  const hasSecret = isSecretConfigured(secretRef);
  const computedStatus: CompanyConnector['status'] =
    input.status ??
    (input.mcpUrl?.trim()
      ? 'connected'
      : hasSecret || Boolean(input.accountHandle?.trim())
        ? 'connected'
        : cat?.authMode === 'computer_use'
          ? 'needs_browser_login'
          : 'disconnected');

  if (input.connectorId) {
    const existing = await one<CompanyConnector>('SELECT * FROM company_connectors WHERE id = ? AND test_id = ?', input.connectorId, testId);
    if (!existing) throw new Error(`No connector ${input.connectorId}`);
    const cfg = { ...JSON.parse(existing.config_json || '{}'), ...(input.mcpUrl !== undefined ? { mcpUrl: input.mcpUrl } : {}) };
    await update('company_connectors', existing.id, {
      label: (input.label?.trim() || existing.label).slice(0, 80),
      account_handle: input.accountHandle !== undefined ? (input.accountHandle?.trim() || null) : existing.account_handle,
      secret_ref: secretRef,
      status: computedStatus,
      config_json: JSON.stringify(cfg),
      last_checked_at: now(),
      updated_at: now(),
    });
    return (await one<CompanyConnector>('SELECT * FROM company_connectors WHERE id = ?', existing.id))!;
  }

  const id = newId('con');
  await insert('company_connectors', {
    id,
    workspace_id: bp.workspace_id,
    test_id: testId,
    provider: input.provider.trim().slice(0, 60),
    kind: input.provider === 'mcp_server' ? 'mcp' : (cat?.kind ?? 'both'),
    label: (input.label?.trim() || cat?.label || input.provider).slice(0, 80),
    status: computedStatus,
    auth_mode: input.authMode ?? (input.provider === 'mcp_server' ? 'mcp_http' : (cat?.authMode ?? 'api_key')),
    account_handle: input.mcpUrl?.trim() || input.accountHandle?.trim() || null,
    config_json: JSON.stringify({ mcpUrl: input.mcpUrl?.trim() || null, setupGuide: cat?.setupGuide ?? '' }),
    secret_ref: secretRef,
    last_checked_at: now(),
    last_error: null,
    created_at: now(),
    updated_at: now(),
  });
  return (await one<CompanyConnector>('SELECT * FROM company_connectors WHERE id = ?', id))!;
}

/** Discover tools from an external HTTP JSON-RPC MCP server attached to a Mini-Company. */
export async function probeExternalMcpConnector(
  testId: string,
  connectorId: string,
  transport?: (url: string, body: unknown) => Promise<any>,
) {
  const con = await one<CompanyConnector>('SELECT * FROM company_connectors WHERE id = ? AND test_id = ?', connectorId, testId);
  if (!con) throw new Error(`No connector ${connectorId}`);
  const cfg = JSON.parse(con.config_json || '{}') as { mcpUrl?: string };
  const rawUrl = cfg.mcpUrl || con.account_handle;
  if (!rawUrl) throw new Error('Set an HTTP(S) MCP endpoint URL on this connector first.');
  const url = assertSafeOutboundUrl(rawUrl);

  const sendRpc =
    transport ??
    (async (endpoint: string, rpcBody: unknown) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      // Only explicitly scoped MCP_BEARER_* environment variables may be sent to external MCP hosts;
      // server provider credentials (ANTHROPIC_API_KEY, OPENAI_API_KEY, STRIPE_SECRET_KEY, etc.) are never forwarded.
      if (con.secret_ref && /^MCP_BEARER_[A-Z0-9_]{1,48}$/.test(con.secret_ref) && process.env[con.secret_ref]?.trim()) {
        headers.authorization = `Bearer ${process.env[con.secret_ref]!.trim()}`;
      }
      return request('external_mcp', endpoint, { method: 'POST', headers, body: rpcBody, timeoutMs: 12_000, label: 'mcp tools/list' });
    });

  const res = await sendRpc(url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const tools = Array.isArray(res?.result?.tools)
    ? res.result.tools.map((t: any) => ({ name: String(t.name), description: String(t.description ?? '') }))
    : [];

  await update('company_connectors', con.id, {
    status: 'connected',
    config_json: JSON.stringify({ ...cfg, mcpUrl: url, discoveredTools: tools }),
    last_checked_at: now(),
    last_error: null,
    updated_at: now(),
  });
  return { connectorId: con.id, tools };
}

/**
 * Queue a supervised browser sign-in handoff (`operator_tasks`) restricted to the connector's target domain.
 */
export async function requestBrowserLoginHandoff(
  testId: string,
  connectorId: string,
  extraInstructions?: string,
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const con = await one<CompanyConnector>('SELECT * FROM company_connectors WHERE id = ? AND test_id = ?', connectorId, testId);
  if (!con) throw new Error(`No connector ${connectorId}`);
  const cat = CONNECTOR_CATALOG.find((c) => c.provider === con.provider);
  const loginUrl = cat?.loginUrl || con.account_handle || 'https://accounts.google.com';
  let host: string;
  try {
    host = new URL(loginUrl).hostname;
  } catch {
    throw new Error(`Connector login URL is not valid: ${loginUrl}`);
  }

  const taskId = newId('opt');
  await insert('operator_tasks', {
    id: taskId,
    workspace_id: test.workspace_id,
    test_id: testId,
    connector_id: con.id,
    kind: 'login_handoff',
    title: `Sign in to ${con.label} for ${test.slug}`,
    target_url: loginUrl,
    instructions:
      extraInstructions?.trim() ||
      `Open ${loginUrl} in the supervised browser profile for ${test.slug}, let the operator complete sign-in (never bypass CAPTCHAs or 2FA), and confirm the session is active.`,
    allowed_domains_json: JSON.stringify([host]),
    status: 'awaiting_login',
    live_view_note: `Waiting for operator sign-in on ${host}. Click "Mark Signed In" once authenticated.`,
    result_json: null,
    created_at: now(),
    updated_at: now(),
  });
  await update('company_connectors', con.id, { status: 'needs_browser_login', updated_at: now() });
  return (await one<any>('SELECT * FROM operator_tasks WHERE id = ?', taskId))!;
}

export async function completeBrowserLoginHandoff(testId: string, taskId: string, accountHandle?: string) {
  const task = await one<any>('SELECT * FROM operator_tasks WHERE id = ? AND test_id = ?', taskId, testId);
  if (!task) throw new Error(`No operator task ${taskId}`);
  await update('operator_tasks', taskId, {
    status: 'completed',
    live_view_note: `Signed in${accountHandle ? ` as ${accountHandle}` : ''}. Session ready.`,
    updated_at: now(),
  });
  if (task.connector_id) {
    await run(
      "UPDATE company_connectors SET status = 'connected', account_handle = COALESCE(?, account_handle), last_checked_at = ?, updated_at = ? WHERE id = ?",
      accountHandle?.trim() || null,
      now(),
      now(),
      task.connector_id,
    );
  }
  return (await one<any>('SELECT * FROM operator_tasks WHERE id = ?', taskId))!;
}

export async function listOperatorTasks(testId: string) {
  return all<any>('SELECT * FROM operator_tasks WHERE test_id = ? ORDER BY created_at DESC LIMIT 30', testId);
}
