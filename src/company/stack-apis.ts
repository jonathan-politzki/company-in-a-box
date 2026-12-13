// Programmatic company infrastructure APIs (Stripe Connect, Payment Links, Delaware formation packets,
// Cloudflare DNS, Porkbun registrar checks, GitHub repository creation) and public demand-signal intake.
//
// Principle: Every step of standing up and operating a company that exposes an HTTP API is wrapped
// here as an idempotent `effect()` over `request()`. The few steps where Delaware corporate law or
// bank KYC requires a human officer's wet/e-signature (e.g., Stripe Atlas / Firstbase C-Corp or LLC
// filing) produce a structured Formation Packet + Computer-Use browser trajectory (`operator_tasks`)
// so an MCP + Computer-Use agent (Claude) can pre-fill every form up to the final signature gate.
//
// Two-stage company formation discipline:
//   - Day 0..7 (Validation): Spin up an isolated Stripe Connect merchant sub-account + Payment Link
//     via API (`provisionStripeConnectAccount`, `provisionStripePaymentLink`) — $0 legal filing cost.
//   - Post-Pull (Graduation): Generate the Delaware C-Corp / LLC Formation Packet + Stripe Atlas /
//     Firstbase Computer-Use handoff (`prepareIncorporationPacket`), provision the GitHub repo,
//     register/route the domain via Porkbun + Cloudflare DNS APIs, and run standalone Docker.

import { createHash } from 'node:crypto';
import { config } from '../core/config';
import { getActiveHypothesis, getTest, insert, newId, now } from '../core/db';
import { effect } from '../core/effects';
import { request } from '../core/http';
import { fileCandidate } from '../portfolio/ideas';
import { availableModelProviders } from '../model/model-gateway';
import { CONNECTOR_CATALOG, ensureMiniCompany, isSecretConfigured } from './catalog';
import { exportOpenSourceCompanyRepo } from './genome';
import { buildCompanyDnsPlan } from './provisioner';
import { mobileSwipeDeckUrl } from './swipe-and-digest';

export type EntityStructure = 'delaware_c_corp' | 'delaware_llc';
export type IncorporationProvider = 'stripe_atlas' | 'firstbase' | 'clerky';

export interface IncorporationPacket {
  companyId: string;
  slug: string;
  provider: IncorporationProvider;
  structure: EntityStructure;
  proposedLegalNames: [string, string, string];
  jurisdiction: 'Delaware, US';
  naicsCode: string;
  businessSummary: string;
  irsSs4Preview: {
    responsiblePartyRequired: true;
    principalActivity: string;
    productsOrServices: string;
  };
  equityAndTaxChecklist: string[];
  computerUseTrajectory: {
    targetUrl: string;
    steps: string[];
    preFilledFields: Record<string, string>;
    hardStopGate: 'officer_kyc_identity_and_signature';
  };
  operatorTaskId: string;
}

const PROVIDER_URLS: Record<IncorporationProvider, string> = {
  stripe_atlas: 'https://dashboard.stripe.com/atlas',
  firstbase: 'https://app.firstbase.io/start',
  clerky: 'https://app.clerky.com/formations/new',
};

/**
 * Stage 1 (API-native, $0 legal overhead): Programmatically create an isolated Stripe Connect
 * Express merchant sub-account + mobile-friendly KYC Account Link for a Mini-Company.
 */
export async function provisionStripeConnectAccount(
  testId: string,
  input: {
    country?: string;
    founderEmail?: string;
    businessType?: 'company' | 'individual';
  } = {},
  deps: { stripeKey?: string; httpRequest?: typeof request } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const stripeKey = (deps.stripeKey ?? process.env.STRIPE_SECRET_KEY ?? '').trim();
  if (!stripeKey) throw new Error('STRIPE_SECRET_KEY is required to create a Stripe Connect sub-account.');
  const httpReq = deps.httpRequest ?? request;

  const country = (input.country?.trim().toUpperCase() || 'US').slice(0, 2);
  const acctKey = `stripe.connect.account.create:${test.id}`;
  const acctForm = new URLSearchParams({
    type: 'express',
    country,
    business_type: input.businessType ?? 'company',
    'capabilities[card_payments][requested]': 'true',
    'capabilities[transfers][requested]': 'true',
    'business_profile[name]': bp.display_name.slice(0, 100),
    'business_profile[product_description]': (bp.tagline || test.idea).slice(0, 250),
    'metadata[pivot_test_id]': test.id,
    'metadata[pivot_slug]': test.slug,
  });
  if (input.founderEmail?.trim()) acctForm.set('email', input.founderEmail.trim());

  const account = await effect(
    {
      key: acctKey,
      kind: 'stripe.connect.account.create',
      provider: 'stripe',
      testId: test.id,
      request: { country, displayName: bp.display_name },
      repeatable: false,
    },
    () =>
      httpReq<any>('stripe', 'https://api.stripe.com/v1/accounts', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stripeKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': acctKey,
        },
        body: acctForm.toString(),
        timeoutMs: 20_000,
        label: 'stripe accounts.create',
      }),
  );

  const accountId = String(account?.id ?? '');
  if (!accountId) throw new Error('Stripe did not return a connected account id.');

  const linkKey = `stripe.connect.account_link:${test.id}:${accountId}`;
  const linkForm = new URLSearchParams({
    account: accountId,
    type: 'account_onboarding',
    refresh_url: `${config.publicBaseUrl}/#/studio`,
    return_url: `${config.publicBaseUrl}/#/studio`,
  });

  const link = await effect(
    {
      key: linkKey,
      kind: 'stripe.connect.account_link',
      provider: 'stripe',
      testId: test.id,
      request: { accountId },
      repeatable: true,
    },
    () =>
      httpReq<any>('stripe', 'https://api.stripe.com/v1/account_links', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stripeKey}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: linkForm.toString(),
        timeoutMs: 20_000,
        label: 'stripe account_links.create',
      }),
  );

  return {
    accountId,
    onboardingUrl: String(link?.url ?? ''),
    expiresAt: link?.expires_at ?? null,
  };
}

/**
 * Programmatically create a Stripe Product + Price + Hosted Payment Link via REST API.
 */
export async function provisionStripePaymentLink(
  testId: string,
  input: {
    title: string;
    amountCents: number;
    currency?: string;
    recurringInterval?: 'month' | 'year' | null;
    stripeAccountId?: string;
  },
  deps: { stripeKey?: string; httpRequest?: typeof request } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const stripeKey = (deps.stripeKey ?? process.env.STRIPE_SECRET_KEY ?? '').trim();
  if (!stripeKey) throw new Error('STRIPE_SECRET_KEY is required to create a Stripe Payment Link.');
  const httpReq = deps.httpRequest ?? request;

  const amountCents = Math.round(Number(input.amountCents));
  if (!Number.isFinite(amountCents) || amountCents < 100) throw new Error('Amount must be at least $1.00 (100 cents).');
  const currency = (input.currency?.trim().toLowerCase() || 'usd').slice(0, 4);
  const slugTag = createHash('sha1').update(`${test.id}:${input.title}:${amountCents}:${input.recurringInterval ?? 'once'}`).digest('hex').slice(0, 14);
  const acctHeaders: Record<string, string> = input.stripeAccountId ? { 'stripe-account': input.stripeAccountId } : {};

  const prodKey = `stripe.product:${slugTag}`;
  const product = await effect(
    { key: prodKey, kind: 'stripe.product.create', provider: 'stripe', testId: test.id, request: { title: input.title }, repeatable: false },
    () =>
      httpReq<any>('stripe', 'https://api.stripe.com/v1/products', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stripeKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': prodKey,
          ...acctHeaders,
        },
        body: new URLSearchParams({
          name: `${bp.display_name} — ${input.title}`.slice(0, 120),
          'metadata[pivot_test_id]': test.id,
        }).toString(),
        timeoutMs: 15_000,
        label: 'stripe products.create',
      }),
  );

  const priceParams = new URLSearchParams({
    product: String(product.id),
    unit_amount: String(amountCents),
    currency,
  });
  if (input.recurringInterval) priceParams.set('recurring[interval]', input.recurringInterval);

  const priceKey = `stripe.price:${slugTag}`;
  const price = await effect(
    { key: priceKey, kind: 'stripe.price.create', provider: 'stripe', testId: test.id, request: { amountCents, currency }, repeatable: false },
    () =>
      httpReq<any>('stripe', 'https://api.stripe.com/v1/prices', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stripeKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': priceKey,
          ...acctHeaders,
        },
        body: priceParams.toString(),
        timeoutMs: 15_000,
        label: 'stripe prices.create',
      }),
  );

  const plKey = `stripe.payment_link:${slugTag}`;
  const paymentLink = await effect(
    { key: plKey, kind: 'stripe.payment_link.create', provider: 'stripe', testId: test.id, request: { priceId: price.id }, repeatable: false },
    () =>
      httpReq<any>('stripe', 'https://api.stripe.com/v1/payment_links', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${stripeKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          'idempotency-key': plKey,
          ...acctHeaders,
        },
        body: new URLSearchParams({
          'line_items[0][price]': String(price.id),
          'line_items[0][quantity]': '1',
          'metadata[pivot_test_id]': test.id,
        }).toString(),
        timeoutMs: 15_000,
        label: 'stripe payment_links.create',
      }),
  );

  return {
    productId: String(product.id),
    priceId: String(price.id),
    paymentLinkId: String(paymentLink.id),
    url: String(paymentLink.url),
  };
}

/**
 * Stage 2 (Graduation): Prepare the Delaware C-Corp / LLC Formation Packet + Computer-Use
 * browser trajectory for Stripe Atlas, Firstbase, or Clerky. Stops cleanly before officer KYC & signature.
 */
export async function prepareIncorporationPacket(
  testId: string,
  input: {
    provider?: IncorporationProvider;
    structure?: EntityStructure;
    legalStem?: string;
    naicsCode?: string;
  } = {},
): Promise<IncorporationPacket> {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const hyp = await getActiveHypothesis(testId);

  const provider: IncorporationProvider = input.provider ?? 'stripe_atlas';
  const structure: EntityStructure = input.structure ?? 'delaware_c_corp';
  const stem = (input.legalStem?.trim() || bp.display_name).replace(/\b(inc\.?|llc|corp\.?|ltd\.?)\b/gi, '').trim() || 'NewCo';
  const suffix = structure === 'delaware_c_corp' ? 'Inc.' : 'LLC';
  const proposedLegalNames: [string, string, string] = [
    `${stem}, ${suffix}`,
    `${stem} Technologies, ${suffix}`,
    `${stem} Labs, ${suffix}`,
  ];
  const summary = (hyp?.offer || bp.tagline || test.idea).slice(0, 360);
  const naicsCode = input.naicsCode?.trim() || '541511'; // Custom Computer Programming & Software Services
  const targetUrl = PROVIDER_URLS[provider];

  const preFilledFields: Record<string, string> = {
    company_legal_name_primary: proposedLegalNames[0],
    company_legal_name_fallback_1: proposedLegalNames[1],
    company_legal_name_fallback_2: proposedLegalNames[2],
    entity_type: structure === 'delaware_c_corp' ? 'Delaware C Corporation' : 'Delaware Limited Liability Company',
    state_of_incorporation: 'DE',
    naics_industry_code: naicsCode,
    product_description: summary,
    company_website: `${config.publicBaseUrl}/book/${test.slug}`,
  };

  const trajectorySteps = [
    `1. Open ${targetUrl} in an authenticated browser session.`,
    `2. Select entity structure: ${preFilledFields.entity_type}.`,
    `3. Populate corporate name choice #1 ("${proposedLegalNames[0]}") and fallbacks.`,
    `4. Populate industry code (${naicsCode}), business summary, and public product URL (${preFilledFields.company_website}).`,
    `5. HARD STOP at Officer KYC / SSN-ITIN / Wet-or-E-Signature screen — notify founder on mobile for personal review & signature.`,
  ];

  const taskId = newId('opt');
  const host = new URL(targetUrl).hostname;
  const ts = now();
  await insert('operator_tasks', {
    id: taskId,
    workspace_id: bp.workspace_id,
    test_id: test.id,
    connector_id: null,
    kind: 'account_setup',
    title: `Incorporate ${proposedLegalNames[0]} via ${provider.replace('_', ' ')}`,
    target_url: targetUrl,
    instructions: [
      `Computer-Use / Founder Handoff for ${proposedLegalNames[0]}:`,
      ...trajectorySteps,
    ].join('\n'),
    allowed_domains_json: JSON.stringify([host]),
    status: 'queued',
    live_view_note: `Pre-filled ${preFilledFields.entity_type} packet ready on ${host}. Hard-stops at officer KYC & signature.`,
    result_json: JSON.stringify(preFilledFields),
    created_at: ts,
    updated_at: ts,
  });

  return {
    companyId: test.id,
    slug: test.slug,
    provider,
    structure,
    proposedLegalNames,
    jurisdiction: 'Delaware, US',
    naicsCode,
    businessSummary: summary,
    irsSs4Preview: {
      responsiblePartyRequired: true,
      principalActivity: 'Software & Autonomous Operations Services',
      productsOrServices: summary,
    },
    equityAndTaxChecklist:
      structure === 'delaware_c_corp'
        ? [
            '10,000,000 authorized common shares ($0.00001 par value)',
            '4-year founder vesting with 1-year cliff (standard YC / Atlas template)',
            'CRITICAL: File IRS Section 83(b) election within 30 calendar days of stock issuance',
            'Delaware Annual Franchise Tax: use Assumed Par Value Capital Method',
            'Open dedicated business checking (Mercury / Stripe Treasury) once EIN letter CP-575 arrives',
          ]
        : [
            'Single-member or multi-member Delaware LLC Operating Agreement',
            'Delaware flat annual LLC franchise tax ($300/yr due June 1)',
            'Obtain IRS EIN (Form SS-4) and open dedicated LLC bank account to preserve liability shield',
          ],
    computerUseTrajectory: {
      targetUrl,
      steps: trajectorySteps,
      preFilledFields,
      hardStopGate: 'officer_kyc_identity_and_signature',
    },
    operatorTaskId: taskId,
  };
}

/**
 * Programmatically push a Mini-Company's DNS records (A/CNAME + SPF + DMARC) to Cloudflare Zones API.
 */
export async function provisionCloudflareDnsRecords(
  testId: string,
  input: { domain: string; zoneId: string; publicEdgeHost?: string; proxied?: boolean },
  deps: { cloudflareToken?: string; httpRequest?: typeof request } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const cfToken = (deps.cloudflareToken ?? process.env.CLOUDFLARE_API_TOKEN ?? '').trim();
  if (!cfToken) throw new Error('CLOUDFLARE_API_TOKEN is required to write Cloudflare DNS records.');
  const zoneId = input.zoneId.trim();
  if (!zoneId) throw new Error('Cloudflare zoneId is required.');
  const httpReq = deps.httpRequest ?? request;

  const records = buildCompanyDnsPlan(input.domain, input.publicEdgeHost);
  const created: { type: string; name: string; id: string }[] = [];

  for (const rec of records) {
    const fqdn = rec.name === '@' ? input.domain.trim().toLowerCase() : rec.name;
    const effKey = `cloudflare.dns:${test.id}:${zoneId}:${rec.type}:${fqdn}`;
    const res = await effect(
      {
        key: effKey,
        kind: 'cloudflare.dns.create',
        provider: 'cloudflare',
        testId: test.id,
        request: { zoneId, type: rec.type, name: fqdn, content: rec.value },
        repeatable: false,
      },
      () =>
        httpReq<any>('cloudflare', `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`, {
          method: 'POST',
          headers: { authorization: `Bearer ${cfToken}` },
          body: {
            type: rec.type,
            name: fqdn,
            content: rec.value,
            ttl: 1,
            proxied: rec.type === 'CNAME' ? Boolean(input.proxied ?? false) : false,
          },
          timeoutMs: 15_000,
          label: `cloudflare dns ${rec.type} ${fqdn}`,
        }),
    );
    created.push({ type: rec.type, name: fqdn, id: String(res?.result?.id ?? 'ok') });
  }

  return { domain: input.domain.trim().toLowerCase(), zoneId, recordsCreated: created };
}

/**
 * Programmatically check domain availability & pricing via Porkbun v3 API (and optionally register within a price cap).
 */
export async function checkDomainViaPorkbunApi(
  domain: string,
  deps: { apiKey?: string; secretKey?: string; httpRequest?: typeof request } = {},
) {
  const clean = domain.trim().toLowerCase();
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,24}$/.test(clean)) throw new Error('Enter a valid domain name.');
  const apiKey = (deps.apiKey ?? process.env.PORKBUN_API_KEY ?? '').trim();
  const secretKey = (deps.secretKey ?? process.env.PORKBUN_SECRET_API_KEY ?? '').trim();
  if (!apiKey || !secretKey) throw new Error('PORKBUN_API_KEY and PORKBUN_SECRET_API_KEY are required for live registrar pricing.');
  const httpReq = deps.httpRequest ?? request;

  const res = await httpReq<any>('porkbun', `https://api.porkbun.com/api/json/v3/domain/checkDomain/${encodeURIComponent(clean)}`, {
    method: 'POST',
    body: { apikey: apiKey, secretapikey: secretKey },
    timeoutMs: 15_000,
    label: `porkbun checkDomain ${clean}`,
  });

  const resp = res?.response ?? {};
  return {
    domain: clean,
    available: String(resp.avail ?? '').toLowerCase() === 'yes',
    priceUsd: resp.price ? Number(resp.price) : null,
    renewalUsd: resp.additional?.renewal?.price ? Number(resp.additional.renewal.price) : null,
  };
}

/**
 * Programmatically create a GitHub repository for a Mini-Company via GitHub REST API and export its Dockerized files.
 */
export async function provisionGitHubCompanyRepository(
  testId: string,
  input: { repoName?: string; org?: string; isPrivate?: boolean; exportDir?: string } = {},
  deps: { githubToken?: string; httpRequest?: typeof request } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No company ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const ghToken = (deps.githubToken ?? process.env.GITHUB_TOKEN ?? '').trim();
  if (!ghToken) throw new Error('GITHUB_TOKEN is required to create a GitHub repository.');
  const httpReq = deps.httpRequest ?? request;

  const repoName = (input.repoName?.trim() || `${test.slug}-company`).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 90);
  const endpoint = input.org?.trim()
    ? `https://api.github.com/orgs/${encodeURIComponent(input.org.trim())}/repos`
    : 'https://api.github.com/user/repos';
  const effKey = `github.repo.create:${test.id}:${input.org?.trim() || 'user'}:${repoName}`;

  const created = await effect(
    {
      key: effKey,
      kind: 'github.repo.create',
      provider: 'github',
      testId: test.id,
      request: { repoName, private: input.isPrivate ?? false },
      repeatable: false,
    },
    () =>
      httpReq<any>('github', endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ghToken}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
        body: {
          name: repoName,
          description: `${bp.display_name}: ${bp.tagline}`.slice(0, 300),
          private: Boolean(input.isPrivate ?? false),
          auto_init: false,
        },
        timeoutMs: 15_000,
        label: `github create repo ${repoName}`,
      }),
  );

  const exported = await exportOpenSourceCompanyRepo(test.id, {
    outDir: input.exportDir,
    overwrite: true,
  });

  return {
    repoFullName: String(created?.full_name ?? repoName),
    htmlUrl: String(created?.html_url ?? ''),
    cloneUrl: String(created?.clone_url ?? ''),
    exportedDir: exported.dir,
    exportedFiles: exported.files,
  };
}

/**
 * File recurring unanswered Buy mandates, RFPs, or public complaint signals directly
 * into `idea_candidates` so new Mini-Companies start from observed market pull.
 */
export async function harvestSignalsToIdeaCandidates(
  workspaceId: string,
  signals: {
    title: string;
    problem: string;
    buyerWho: string;
    suggestedOffer: string;
    sourceUrl: string;
    quote: string;
  }[],
): Promise<{ createdIds: string[] }> {
  if (!Array.isArray(signals) || signals.length === 0) {
    throw new Error('Provide at least one sourced demand signal to file as an idea candidate.');
  }
  const createdIds: string[] = [];

  for (const s of signals.slice(0, 50)) {
    if (!s.sourceUrl || !/^https?:\/\//i.test(s.sourceUrl.trim())) {
      throw new Error(`Signal "${s.title}" must include a verified http(s) sourceUrl.`);
    }
    const title = s.title.trim().slice(0, 160);
    const dedupeKey = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'signal';
    const candidate = await fileCandidate({
      workspaceId,
      source: 'discovery',
      dedupeKey,
      title,
      idea: `${s.suggestedOffer.trim()} — Buyer: ${s.buyerWho.trim()}. Problem: ${s.problem.trim()}`.slice(0, 3800),
      evidence: [
        {
          kind: 'reply',
          text: `${s.quote.trim().slice(0, 360)} (${s.buyerWho.trim().slice(0, 80)})`,
          url: s.sourceUrl.trim(),
        },
      ],
      score: 78,
    });
    createdIds.push(candidate.id);
  }

  return { createdIds };
}

/**
 * Stack & Mobile Readiness Manifest (`GET /api/os/setup/manifest`):
 * Gives the UI, CLI, and Claude MCP a single truthful snapshot of every configured API,
 * mobile PWA/Swipe links, and Computer-Use MCP connection snippets.
 */
export function buildSetupAndStackManifest(workspaceId: string) {
  const models = availableModelProviders();
  const connectors = CONNECTOR_CATALOG.map((c) => ({
    provider: c.provider,
    label: c.label,
    kind: c.kind,
    authMode: c.authMode,
    configured: isSecretConfigured(c.defaultSecretRef),
    secretRef: c.defaultSecretRef ?? null,
  }));

  const stackApis = [
    { id: 'stripe_connect', label: 'Stripe Connect Sub-Accounts & Payment Links API', ready: Boolean(process.env.STRIPE_SECRET_KEY?.trim()), endpoint: '/api/os/companies/:id/stack/stripe-connect' },
    { id: 'incorporation_packet', label: 'Delaware C-Corp / LLC Packet + Atlas/Firstbase Computer-Use', ready: true, endpoint: '/api/os/companies/:id/stack/incorporate' },
    { id: 'cloudflare_dns', label: 'Cloudflare Zones DNS Automation API', ready: Boolean(process.env.CLOUDFLARE_API_TOKEN?.trim()), endpoint: '/api/os/companies/:id/stack/dns' },
    { id: 'porkbun_registrar', label: 'Porkbun Domain Availability & Registrar API', ready: Boolean(process.env.PORKBUN_API_KEY?.trim() && process.env.PORKBUN_SECRET_API_KEY?.trim()), endpoint: '/api/os/companies/:id/stack/domain' },
    { id: 'github_repos', label: 'GitHub Repository Provisioner API', ready: Boolean(process.env.GITHUB_TOKEN?.trim()), endpoint: '/api/os/companies/:id/stack/github' },
  ];

  return {
    pipInstallCommand: 'pip install company-in-a-box && companyos up',
    dockerCommand: 'docker compose up -d --build',
    studioUrl: `${config.publicBaseUrl}/#/studio`,
    mobilePwaUrl: `${config.publicBaseUrl}/#/review`,
    mobileSignedSwipeUrl: mobileSwipeDeckUrl(workspaceId),
    mcpHttpEndpoint: `${config.publicBaseUrl}/api/os/mcp`,
    mcpDesktopConfig: {
      mcpServers: {
        companyos: {
          command: 'companyos',
          args: ['mcp'],
        },
      },
    },
    modelProviders: models,
    stackApis,
    connectors,
  };
}
