import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loginWithGoogle, loginWithPassword, registerAccount, resolveSessionToken } from '../access/accounts';
import { createApp } from '../server';
import { publicApp } from '../public';
import { all, closeDb, count, insert, newId, now, one, run } from '../core/db';
import { createTest } from '../core/engine';
import { requestApproval } from '../core/gate';
import { considerAutoApproval } from '../core/policy';
import { testMetrics } from '../market/metrics';
import { enforce } from '../stages/learn';
import { makeScreen } from '../stages/screen';
import { BudgetSpentError, companyCostSink } from './cost';
import { dispatchApprovedSwipeItem, runDueCompanyHeartbeats } from './dispatcher';
import { detectVendor, resolveTarget, toOpenAiMessages } from '../model/model-gateway';
import { architectMiniCompany, decomposeBrainDump, executeCompanyAgent } from './architect';
import { signedByStripe } from './payments';
import { createCompanyInvoice, settleInvoice } from './billing';
import { bookCompanyCall, getAvailableBookingSlots } from './booking-engine';
import { buildCompanyProductArtifact, generateStandaloneProductServerMjs, renderProductArtifactHtml } from './builder';
import {
  addCanvasBlock,
  buildCompanyAgentFacts,
  connectCanvasNodes,
  ensureMiniCompany,
  getMiniCompanyGraph,
  moveCanvasNode,
} from './catalog';
import { buildFreeWorkBrief } from './free-work';
import { exportOpenSourceCompanyRepo, forkOpenSourceCompany, listExampleCompanyTemplates } from './genome';
import {
  classifyContactPage,
  gradeSignalEvidence,
} from './gtm';
import { handleMcpRpc } from './mcp-server';
import { launchMiniCompanyFromWedge, runPopulationHunt } from './population';
import { assertSafeOutboundUrl, buildCompanyDnsPlan, configureCompanyConnector, probeExternalMcpConnector, sanitizeRemoteForkSource } from './provisioner';
import {
  forgeCompanyTool,
  formatTeammateRosterForPrompt,
  handleOwnerPhoneSms,
  handleOwnerPhoneVoice,
  onboardApprenticeFromTranscript,
  recordAgentOutcomeAndAdjustCadence,
  replyAgentBusMessage,
  runForgedCompanyTool,
  sendAgentBusMessage,
  verifyTwilioWebhookSignature,
} from './runtime-primitives';
import {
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
  signMobileSwipeToken,
  verifyMobileSwipeToken,
} from './swipe-and-digest';

after(async () => {
  await closeDb();
});

test('1. Accounts, password/Google sign-in, workspace roles, and HTTP auth work end-to-end', async () => {
  const reg = await registerAccount({
    email: 'Founder@Studio.example',
    password: 'super-secure-password-123',
    name: 'Alex',
    workspaceName: 'Venture Studio',
  });
  assert.ok(reg.token.startsWith('pvs_'));
  assert.equal(reg.session.user.email, 'founder@studio.example');
  assert.equal(reg.session.role, 'owner');

  const relogin = await loginWithPassword({ email: 'founder@studio.example', password: 'super-secure-password-123' });
  assert.equal(relogin.session.workspaceId, reg.session.workspaceId);
  await assert.rejects(() => loginWithPassword({ email: 'founder@studio.example', password: 'wrong-pass' }), /Invalid email or password/);

  const googleLogin = await loginWithGoogle('fake-id-token', async () => ({
    sub: 'google_sub_12345',
    email: 'founder@studio.example',
    name: 'Alex P',
    picture: null,
  }));
  assert.equal(googleLogin.session.user.id, reg.session.user.id);

  const resolved = await resolveSessionToken(reg.token);
  assert.ok(resolved);
  assert.equal(resolved.workspaceId, reg.session.workspaceId);

  const app = createApp();
  const meRes = await app.request('http://127.0.0.1:4747/api/auth/me', {
    headers: { authorization: `Bearer ${reg.token}` },
  });
  assert.equal(meRes.status, 200);
  const meBody = (await meRes.json()) as any;
  assert.equal(meBody.session.user.email, 'founder@studio.example');
});

test('2. Multi-model gateway detects Anthropic, OpenAI, Gemini, and local Ollama cleanly', () => {
  assert.equal(detectVendor('claude-opus-5-5'), 'anthropic');
  assert.equal(detectVendor('gpt-4.1'), 'openai');
  assert.equal(detectVendor('gemini-2.5-pro'), 'gemini');
  assert.equal(detectVendor('ollama:qwen2.5-coder:32b'), 'openai_compatible');
  assert.equal(detectVendor('llama3.3', undefined, 'http://127.0.0.1:11434/v1'), 'openai_compatible');

  const translated = toOpenAiMessages(
    [{ type: 'text', text: 'You are Chief of Staff.' }],
    [
      { role: 'user', content: 'Check pipeline' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking...' },
          { type: 'tool_use', id: 'tu_1', name: 'list_calls', input: { days: 7 } },
        ] as any,
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"calls":3}' }] as any,
      },
    ],
  );
  assert.equal(translated[0]?.role, 'system');
  assert.equal(translated[2]?.role, 'assistant');
  assert.equal(translated[3]?.role, 'tool');
});

test('3. Mini-Company Drag-and-Drop Canvas mutations sync runtime reporting lines & NANDA AgentFacts', async () => {
  const t = await createTest('Autonomous dispatch & quoting coordinator for multi-location HVAC contractors', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'DispatchBox AI', buildMode: 'interactive_demo' });

  const { node: added } = await addCanvasBlock(t.id, { kind: 'agent', subtype: 'content_creator', posX: 480, posY: 440, label: 'Instagram & X Growth Agent' });
  assert.equal(added.kind, 'agent');

  await moveCanvasNode(t.id, added.id, 515, 455);
  const graph1 = await getMiniCompanyGraph(t.id);
  const movedNode = graph1.canvas.nodes.find((n) => n.id === added.id);
  assert.equal(movedNode?.pos_x, 515);
  assert.equal(movedNode?.pos_y, 455);

  const cosAgent = graph1.agents.find((a) => a.department === 'executive')!;
  const cosNode = graph1.canvas.nodes.find((n) => n.ref_id === cosAgent.id)!;
  const senseNode = graph1.canvas.nodes.find((n) => n.kind === 'sense')!;

  await connectCanvasNodes(t.id, cosNode.id, added.id, 'reports_to');
  await connectCanvasNodes(t.id, senseNode.id, added.id, 'signal');

  const graph2 = await getMiniCompanyGraph(t.id);
  const newAgent = graph2.agents.find((a) => a.id === added.ref_id)!;
  assert.equal(newAgent.reports_to_id, cosAgent.id);
  assert.ok(JSON.parse(newAgent.subscribe_signals_json).includes(senseNode.subtype));

  const facts = await buildCompanyAgentFacts(t.id);
  assert.ok(facts);
  assert.equal(facts.protocol, 'nanda-agentfacts/1.0');

  const pubRes = await publicApp.request(`http://127.0.0.1:4748/c/${t.slug}/agent-facts.json`);
  assert.equal(pubRes.status, 200);
  const pubJson = (await pubRes.json()) as any;
  assert.equal(pubJson.name, 'DispatchBox AI');
});

test('4. Sloppy Brain-Dump Decomposer, Talk-to-Architect, and Budget-Enforced Agent Execution', async () => {
  const dump = await decomposeBrainDump(
    'ws_default',
    'Long messy founder brain dump: first I want an AI rebuild studio for legacy logistics companies, second I want an automated speed-to-lead intake concierge for Chicago dental groups.',
    {
      maxCompanies: 2,
      deskOnly: true,
      generateJson: (async () => ({
        summary: 'Extracted 2 focused Mini-Companies.',
        companies: [
          {
            displayName: 'FreightRebuild OS',
            tagline: 'Replace manual carrier check-calls and POD reconciliation with an agent team.',
            idea: 'Autonomous back-office rebuild for 20-to-200 seat freight brokerages drowning in check-calls and invoice matching.',
            northStar: 'Book 5 architecture calls per week with freight brokerage COOs.',
            styleGuide: 'Crisp logistics terminology, <=55 words, zero AI buzzwords.',
            buildMode: 'interactive_demo' as const,
            targetCalls: 5,
            days: 7,
            customAgents: [
              {
                slug: 'pod-auditor',
                name: 'Freight Ops Teardown Agent',
                title: 'Logistics Analyst',
                department: 'research' as const,
                reportsToSlug: 'chief-of-staff',
                roleSummary: 'Audits public carrier portals and TMS job postings.',
                instructions: 'Find brokerages hiring >=2 carrier sales/tracking coordinators.',
                subscribeSignals: ['web_search'],
                produceActions: ['free_work_brief'],
                connectors: ['web_search'],
                budgetUsd: 2.5,
                autonomy: 'approval_required' as const,
              },
            ],
          },
        ],
      })) as any,
    },
  );
  assert.equal(dump.companies.length, 1);
  const cid = dump.companies[0]!.testId;

  await architectMiniCompany(cid, 'Switch model provider to gemini and add a LinkedIn thought-leadership agent', {
    generateJson: (async () => ({
      rationale: 'Updated model runner to Gemini and added LinkedIn agent.',
      displayName: null,
      tagline: null,
      northStar: null,
      styleGuide: null,
      modelProvider: 'gemini',
      modelSmart: 'gemini-2.5-pro',
      buildMode: null,
      autonomyMode: null,
      upsertAgents: [
        {
          slug: 'linkedin-publisher',
          name: 'LinkedIn Freight Publisher',
          title: 'Content Lead',
          department: 'marketing',
          reportsToSlug: 'chief-of-staff',
          roleSummary: 'Drafts data-backed freight margin breakdowns.',
          instructions: 'Publish 3 teardown posts/week.',
          subscribeSignals: ['grade_a_signal'],
          produceActions: ['social_post'],
          connectors: ['linkedin'],
          budgetUsd: 1.5,
          autonomy: 'approval_required',
        },
      ],
      disableAgentSlugs: [],
      addConnectors: [{ provider: 'linkedin', label: 'Company LinkedIn', accountHandle: '@freightrebuild' }],
    })) as any,
  });

  const graph = await getMiniCompanyGraph(cid);
  assert.equal(graph.blueprint.model_provider, 'gemini');
  assert.ok(graph.agents.some((a) => a.slug === 'linkedin-publisher'));

  // Run the new agent and verify it queues a swipe card
  const execRes = await executeCompanyAgent(cid, 'linkedin-publisher', {
    directive: 'Draft one teardown post on carrier check-call automation',
    generateJson: (async () => ({
      summary: 'Drafted 1 LinkedIn post and 1 internal note.',
      memoryLearned: 'Freight COOs care about detention recovery and check-call labor.',
      actions: [
        {
          kind: 'social_post',
          channel: 'linkedin',
          recipient: '@freightrebuild',
          title: 'Why 40% of brokerage headcount still chases check-calls',
          body: 'We audited 30 mid-market brokerages this week. Here is the 3-handoff bottleneck...',
          why: 'Drives inbound COO curiosity.',
          evidenceUrl: 'https://example.com/freight-study',
        },
      ],
    })) as any,
  });
  assert.equal(execRes.queuedSwipeIds.length, 1);

  // Exhaust budget and verify hard budget cap refuses execution
  await run("UPDATE company_agents SET spent_usd = budget_usd WHERE test_id = ? AND slug = 'linkedin-publisher'", cid);
  await assert.rejects(() => executeCompanyAgent(cid, 'linkedin-publisher'), /budget limit/i);
});

test('5. Population-Backwards Needle Funnel strips hallucinated URLs and launches Grade-A Mini-Companies', async () => {
  const hunt = await runPopulationHunt(
    'ws_default',
    {
      populationQuery: 'Chicago multi-location commercial HVAC contractors',
      geography: 'Chicago, IL',
      entities: [
        { name: 'WindyCity Mechanical', domain: 'windycitymech.example.com', contactEmail: 'ops@windycitymech.example.com' },
        { name: 'Lakefront Controls', domain: 'lakefront.example.com' },
      ],
    },
    {
      exaApiKey: 'fake-exa-key',
      exa: {
        search: async (q: string) => ({
          costUsd: 0.005,
          results: q.includes('WindyCity')
            ? [{ url: 'https://windycitymech.example.com/careers/dispatcher', title: 'Dispatcher Opening', text: 'Hiring manual after-hours dispatchers for commercial HVAC queue' }]
            : [{ url: 'https://lakefront.example.com/about', title: 'About Lakefront', text: 'Commercial HVAC contractor serving Chicago since 1998' }],
        }),
      } as any,
      generateJson: (async (opts: any) => {
        if (opts.playbook === 'population-triage') {
          return {
            entities: [
              {
                name: 'WindyCity Mechanical',
                domain: 'windycitymech.example.com',
                category: 'Commercial HVAC',
                location: 'Chicago, IL',
                triageHypothesis: 'Hiring multiple manual phone dispatchers',
                searchQuery: 'WindyCity Mechanical dispatcher careers',
              },
              {
                name: 'Lakefront Controls',
                domain: 'lakefront.example.com',
                category: 'Commercial HVAC',
                location: 'Chicago, IL',
                triageHypothesis: 'Slow service quote form',
                searchQuery: 'Lakefront Controls service quote',
              },
            ],
          };
        }
        // Stage 3 distill: deliberately return a hallucinated URL for entity 2 to verify code downgrades it!
        const ents = opts.input.entities_with_web_evidence as { entityId: string; name: string }[];
        return {
          verdicts: [
            {
              entityId: ents[0]!.entityId,
              verdict: 'needle_found',
              needleSummary: 'Actively hiring manual after-hours phone dispatchers on careers page.',
              sourceUrl: 'https://windycitymech.example.com/careers/dispatcher',
              sourceTitle: 'Dispatcher Opening',
              blatancyScore: 88,
              deliverabilityScore: 92,
              bespokeHook: 'Saw your open after-hours HVAC dispatcher role in Chicago.',
            },
            {
              entityId: ents[1]!.entityId,
              verdict: 'needle_found',
              needleSummary: 'Hallucinated claim with unverified URL',
              sourceUrl: 'https://invented-url-not-in-exa.example.org/fake',
              sourceTitle: 'Fake',
              blatancyScore: 95,
              deliverabilityScore: 95,
              bespokeHook: 'Fake hook',
            },
          ],
          wedges: [
            {
              name: 'Chicago HVAC After-Hours Dispatch AI',
              tagline: 'Turn missed commercial HVAC emergency calls into dispatched jobs in 60 seconds.',
              offer: 'AI emergency intake & dispatch coordinator for commercial HVAC fleets.',
              targetCustomer: 'GMs and Service Directors at Chicago commercial HVAC contractors',
              whyNow: 'Acute dispatcher shortage across Chicagoland mechanical contractors.',
              matchingEntityIds: [ents[0]!.entityId],
              avgBlatancy: 88,
              avgDeliverability: 92,
            },
          ],
        };
      }) as any,
    },
  );

  assert.equal(hunt.needles_count, 1, 'hallucinated URL must be downgraded out of needle_found');
  const windy = hunt.entities.find((e: any) => e.name === 'WindyCity Mechanical');
  const lake = hunt.entities.find((e: any) => e.name === 'Lakefront Controls');
  assert.equal(windy.verdict, 'needle_found');
  assert.equal(lake.verdict, 'weak_signals_only');
  assert.equal(lake.source_url, null);

  const launched = await launchMiniCompanyFromWedge('ws_default', hunt.id, 0, { deskOnly: true });
  const signals = await all<any>('SELECT * FROM company_signals WHERE test_id = ?', launched.testId);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].grade, 'A');
});

test('6. Free-Work 4-Slide Brief (/briefs/:token), Native Calendar Booking (/book/:slug), and Stripe Billing (/pay/:token)', async () => {
  const t = await createTest('Automated lease-renewal & maintenance triage for Chicago property managers', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'PropFlow Chicago' });

  const brief = await buildFreeWorkBrief(
    t.id,
    {
      targetOrg: 'Lakeshore Residential',
      targetPerson: 'Dana Cruz',
      targetEmail: 'dana@lakeshoreres.example.com',
      targetDomain: 'lakeshoreres.example.com',
    },
    {
      generateJson: (async () => ({
        headline: 'Lakeshore Residential: Cutting Maintenance Triage from 14 Hours to 4 Minutes',
        subheadline: 'Prepared for Dana Cruz · 4-Slide Operational Blueprint',
        ctaLabel: 'Book 15-Min Walkthrough',
        slides: [
          { kicker: '01 · Observation', title: 'Public Portal Audit', summary: 'Observed 3 manual intake steps.', bullets: ['PDF form', 'No SLA'], callout: '48h delay' },
          { kicker: '02 · Bottleneck', title: 'Coordinator Load', summary: 'High manual triage volume.', bullets: ['Phone tag', 'Vendor dispatch'], callout: null },
          { kicker: '03 · Architecture', title: 'AI Triage Flow', summary: 'Instant classification & vendor routing.', bullets: ['SMS/Portal intake', 'Auto-schedule'], callout: '7-day pilot' },
          { kicker: '04 · Pilot Plan', title: 'Zero-IT Rollout', summary: 'Live on 1 building in 48 hours.', bullets: ['No PMS migration', 'Human approval gate'], callout: '15-min call' },
        ],
        citedUrls: [],
      })) as any,
    },
  );

  // Viewing the public /briefs/:token route upgrades CRM warmth from 'gifted' -> 'warm'!
  const crmBefore = await one<{ warmth: string }>('SELECT warmth FROM company_crm_contacts WHERE test_id = ?', t.id);
  assert.equal(crmBefore?.warmth, 'gifted');

  const briefRes = await publicApp.request(`http://127.0.0.1:4748/briefs/${brief.token}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15' },
  });
  assert.equal(briefRes.status, 200);
  const html = await briefRes.text();
  assert.match(html, /Lakeshore Residential/);

  const crmAfter = await one<{ warmth: string }>('SELECT warmth FROM company_crm_contacts WHERE test_id = ?', t.id);
  assert.equal(crmAfter?.warmth, 'warm');

  // Native self-hosted booking (/book/:slug)
  const fixedMondayMorning = Date.parse('2027-03-08T14:00:00.000Z');
  const avail = await getAvailableBookingSlots(t.slug, { nowMs: fixedMondayMorning });
  assert.ok(avail && avail.slots.length > 0);
  const chosenSlot = avail.slots[0]!;

  const booked = await bookCompanyCall(t.slug, {
    startIso: chosenSlot.startIso,
    name: 'Dana Cruz',
    email: 'dana@lakeshoreres.example.com',
    company: 'Lakeshore Residential',
    notes: 'Read the 4-slide brief, ready to pilot on 400 units.',
    nowMs: fixedMondayMorning,
  });
  assert.ok(booked.bookingId.startsWith('nbk_'));

  // Verify sync into company_calls, CRM 'call_booked', and Above-the-Line alert!
  const calls = await all<any>('SELECT * FROM company_calls WHERE test_id = ?', t.id);
  assert.equal(calls.length, 1);
  const crmBooked = await one<{ warmth: string }>('SELECT warmth FROM company_crm_contacts WHERE test_id = ?', t.id);
  assert.equal(crmBooked?.warmth, 'call_booked');
  // A booked call does not turn the test into a timed company run (which would block its sends and end on a deadline).
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM company_runs WHERE test_id = ?', t.id), 0);
  // The public booking page is served for the company, and reading one for a plain test creates nothing.
  assert.equal((await publicApp.request(`http://127.0.0.1:4748/book/${t.slug}`)).status, 200);
  const plain = await createTest('A plain test that is not a company', { deskOnly: true });
  assert.equal((await publicApp.request(`http://127.0.0.1:4748/book/${plain.slug}`)).status, 404);
  assert.equal(await count('SELECT COUNT(*)::int AS n FROM company_blueprints WHERE test_id = ?', plain.id), 0);

  // Double-booking the exact same slot is refused!
  await assert.rejects(
    () =>
      bookCompanyCall(t.slug, {
        startIso: chosenSlot.startIso,
        name: 'Another Buyer',
        email: 'other@buyer.example.com',
        nowMs: fixedMondayMorning,
      }),
    /slot was just taken|outside booking hours/i,
  );

  // Product MVP builder (/app/:slug) + DNS plan
  const artifact = await buildCompanyProductArtifact(t.id, {
    tier: 'interactive_demo',
    generateJson: (async () => ({
      productTitle: 'PropFlow Triage Simulator',
      headline: 'Simulate Automated Maintenance Triage',
      subheadline: 'Estimate coordinator hours saved across your portfolio.',
      widgetTitle: 'Portfolio Triage Calculator',
      widgetDescription: 'Enter units and monthly work orders.',
      inputs: [
        { key: 'units', label: 'Managed Units', defaultValue: 500, unit: 'units' },
        { key: 'tickets', label: 'Monthly Work Orders', defaultValue: 180, unit: 'tickets/mo' },
        { key: 'mins', label: 'Minutes per Manual Dispatch', defaultValue: 22, unit: 'min' },
      ],
      outputUnit: 'coordinator hours saved / month',
      steps: [
        { title: 'Tenant Request Arrives', detail: 'Classified by urgency & trade in 4 seconds.' },
        { title: 'Vendor Slot Confirmed', detail: 'Dispatched with owner spend cap.' },
      ],
      sampleChecklist: ['Emergency leak escalation rules', 'Preferred vendor rate cards', 'Morning swipe digest'],
      ctaLabel: 'Book 15-Min Pilot Setup',
    })) as any,
  });
  const appPageRes = await publicApp.request(`http://127.0.0.1:4748/app/${artifact.slug}`);
  assert.equal(appPageRes.status, 200);
  assert.match(await appPageRes.text(), /PropFlow Triage Simulator/);

  const dnsPlan = buildCompanyDnsPlan('PropFlowChicago.com');
  assert.equal(dnsPlan.length >= 4, true);

  // Billing invoice (/pay/:token) + HMAC Stripe webhook settlement
  const inv = await createCompanyInvoice(t.id, {
    title: '7-Day Building Pilot',
    description: 'Turnkey maintenance triage rollout on 400 units',
    amountCents: 75_000,
  });
  const payRes = await publicApp.request(`http://127.0.0.1:4748/pay/${inv.token}`);
  assert.equal(payRes.status, 200);
  assert.match(await payRes.text(), /\$750\.00/);

  const secret = 'whsec_test_secret_company_os';
  const nowSec = Math.floor(Date.now() / 1000);
  const eventPayload = JSON.stringify({
    id: 'evt_1',
    type: 'checkout.session.completed',
    livemode: true,
    data: {
      object: {
        id: 'cs_test_1',
        payment_status: 'paid',
        amount_total: 75_000,
        currency: 'usd',
        metadata: { pivot_invoice_id: inv.id, pivot_test_id: t.id },
        customer_details: { email: 'dana@lakeshoreres.example.com' },
      },
    },
  });
  const sig = createHmac('sha256', secret).update(`${nowSec}.${eventPayload}`, 'utf8').digest('hex');
  // One verifier (src/company/payments.ts) and one secret, under its current name and its older one.
  for (const name of ['STRIPE_WEBHOOK_SECRET', 'PIVOT_STRIPE_WEBHOOK_SECRET']) {
    process.env[name] = secret;
    assert.equal(signedByStripe(eventPayload, `t=${nowSec},v1=${sig}`, nowSec * 1000), true, name);
    assert.equal(signedByStripe(eventPayload, `t=${nowSec},v1=${'0'.repeat(64)}`, nowSec * 1000), false, name);
    delete process.env[name];
  }

  // Only money that arrived settles an invoice: an unpaid checkout, a wrong amount and a wrong currency are all refused.
  const session = JSON.parse(eventPayload).data.object;
  const event = (type: string, over: Record<string, unknown>, livemode = true) => ({ type, livemode, data: { object: { ...session, ...over } } });
  // An invoice with no checkout session yet cannot be paid through Stripe, whatever an event's metadata says.
  assert.equal((await settleInvoice(JSON.parse(eventPayload))).settled, false, 'a pending invoice is not settled');
  await run("UPDATE billing_invoices SET status = 'invoiced', stripe_session_id = 'cs_test_1' WHERE id = ?", inv.id);
  const statusOf = async () => (await one<{ status: string }>('SELECT status FROM billing_invoices WHERE id = ?', inv.id))?.status;
  const other = { metadata: { pivot_invoice_id: inv.id, pivot_test_id: 't_someone_else' } };
  for (const bad of [{ payment_status: 'unpaid' }, { payment_status: undefined }, { amount_total: 100 }, { currency: 'eur' }, { id: 'cs_test_other' }, other]) {
    assert.deepEqual(await settleInvoice(event('checkout.session.completed', bad)), { settled: false, invoiceId: inv.id }, JSON.stringify(bad));
    assert.equal(await statusOf(), 'invoiced');
  }
  // Test-mode money is not revenue, and a voided invoice stays void.
  assert.equal((await settleInvoice(event('checkout.session.completed', {}, false))).settled, false, 'test mode');
  await run("UPDATE billing_invoices SET status = 'void' WHERE id = ?", inv.id);
  assert.equal((await settleInvoice(JSON.parse(eventPayload))).settled, false, 'void');
  await run("UPDATE billing_invoices SET status = 'invoiced' WHERE id = ?", inv.id);
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM above_line_alerts WHERE test_id = ? AND kind = 'payment_paid'", t.id), 0, 'no revenue is announced for an unpaid checkout');

  const settled = await settleInvoice(JSON.parse(eventPayload));
  assert.equal(settled.settled, true);
  assert.equal(await statusOf(), 'paid');
  assert.equal((await settleInvoice(JSON.parse(eventPayload))).settled, false, 'a repeated event settles nothing twice');
  assert.deepEqual(await all('SELECT ref, amount_cents::int AS amount_cents, currency, source FROM payments_received WHERE test_id = ?', t.id), [{ ref: inv.id, amount_cents: 75_000, currency: 'usd', source: 'invoice' }]);

  // A bank debit completes the checkout unpaid; the later async_payment_succeeded event is what settles it.
  const slow = await createCompanyInvoice(t.id, { title: 'ACH pilot', description: 'Paid by bank debit', amountCents: 20_000 });
  await run("UPDATE billing_invoices SET status = 'invoiced', stripe_session_id = 'cs_test_2' WHERE id = ?", slow.id);
  const slowSession = { id: 'cs_test_2', amount_total: 20_000, currency: 'usd', metadata: { pivot_invoice_id: slow.id } };
  assert.equal((await settleInvoice({ type: 'checkout.session.completed', livemode: true, data: { object: { ...slowSession, payment_status: 'unpaid' } } })).settled, false);
  assert.equal((await settleInvoice({ type: 'checkout.session.async_payment_succeeded', livemode: true, data: { object: { ...slowSession, payment_status: 'paid' } } })).settled, true);
  const crmPaid = await one<{ warmth: string; deal_value_cents: number }>('SELECT warmth, deal_value_cents FROM company_crm_contacts WHERE test_id = ?', t.id);
  assert.equal(crmPaid?.warmth, 'customer');
  assert.equal(crmPaid?.deal_value_cents, 75_000);
});

test('7. GTM Guardrails: Intent Grader & Safe CAPTCHA-Refusing Form Classifier', async () => {
  assert.equal(
    gradeSignalEvidence({
      evidenceQuote: 'We are looking for an automated dispatch system to replace manual spreadsheets.',
      sourceUrl: 'https://acme.example.com/rfp',
    }).grade,
    'A',
  );
  assert.equal(
    gradeSignalEvidence({
      evidenceQuote: 'Acme is a 40-person HVAC contractor in Chicago.',
      sourceUrl: null,
      fitsIcp: true,
    }).grade,
    'C',
  );

  // Contact form compliance checks
  assert.equal(
    classifyContactPage({
      pageUrl: 'https://smb.example.com/contact',
      robotsTxt: 'User-agent: *\nDisallow: /contact\n',
      html: '<form><input name="email"></form>',
    }).status,
    'robots_disallowed',
  );
  assert.equal(
    classifyContactPage({
      pageUrl: 'https://smb.example.com/contact',
      robotsTxt: 'User-agent: *\nAllow: /\n',
      html: '<form class="cf-turnstile" data-sitekey="123"><input name="email"></form>',
    }).status,
    'captcha_blocked',
  );
  const cleanForm = classifyContactPage({
    pageUrl: 'https://smb.example.com/contact',
    robotsTxt: 'User-agent: *\nAllow: /\n',
    html: '<a href="mailto:hello@smb.example.com">Email</a><form><input name="name"><textarea name="message"></textarea></form>',
  });
  assert.equal(cleanForm.status, 'usable');
  assert.equal(cleanForm.mailtoEmail, 'hello@smb.example.com');
  assert.deepEqual(cleanForm.fields, ['name', 'message']);
});

test('8. Morning Tinder-Swipe Deck trains taste memory, signed mobile /os/review link is 2-step safe, and MCP JSON-RPC works', async () => {
  const deckBefore = await getUnifiedSwipeDeck('ws_default');
  assert.ok(deckBefore.length >= 1);
  const top = deckBefore[0]!;

  // Swipe left with a skip reason -> writes directly into company_memories!
  const skipped = await decideSwipeCard('ws_default', top.id, 'skip', {
    reason: 'Never mention headcount cuts in cold outreach; frame around faster customer SLA.',
  });
  assert.equal(skipped.status, 'skipped');

  if (top.testId) {
    const mems = await all<any>("SELECT * FROM company_memories WHERE test_id = ? AND kind = 'swipe_feedback'", top.testId);
    assert.ok(mems.some((m) => m.rule_text.includes('faster customer SLA')));
  }

  // Signed mobile link verification
  const exp = Date.now() + 60_000;
  const sig = signMobileSwipeToken('ws_default', exp)!;
  assert.ok(sig);
  assert.equal(verifyMobileSwipeToken('ws_default', exp, sig), true);
  assert.equal(verifyMobileSwipeToken('ws_default', Date.now() - 1000, sig), false);

  const mobilePage = await publicApp.request(`http://127.0.0.1:4748/os/review?ws=ws_default&exp=${exp}&sig=${encodeURIComponent(sig)}`);
  assert.equal(mobilePage.status, 200);
  assert.match(await mobilePage.text(), /Morning Swipe Deck/);

  // Digest & MCP server
  const digest = await buildExecutiveDigest('ws_default');
  assert.ok(digest.totals.bookedCalls >= 1);
  assert.ok(digest.totals.revenueUsd >= 750);

  const toolsList = (await handleMcpRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'ws_default')) as any;
  assert.ok(toolsList.result.tools.length >= 10);

  const statusCall = (await handleMcpRpc(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'portfolio_status', arguments: {} } },
    'ws_default',
  )) as any;
  assert.equal(Boolean(statusCall.result.isError), false);

  const readOnlyBlocked = (await handleMcpRpc(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_mini_company', arguments: { idea: 'Blocked write' } } },
    'ws_default',
    true,
  )) as any;
  assert.equal(readOnlyBlocked.result.isError, true);
});

test('9. Forkable Open-Source Companies (examples/ + Dockerized zero-PII export + localized fork in review mode)', async () => {
  const templates = listExampleCompanyTemplates();
  assert.ok(templates.length >= 3, 'all 3 flagship examples/ templates parse cleanly');
  const ids = templates.map((t) => t.id);
  assert.ok(ids.includes('ai-native-rebuild'));
  assert.ok(ids.includes('chicago-smb-automation'));
  assert.ok(ids.includes('oss-cloud-commercializer'));

  // Fork chicago-smb-automation localized for Austin, TX
  const forked = await forkOpenSourceCompany('ws_default', 'chicago-smb-automation', {
    localize: 'Austin, TX Commercial Plumbing',
    deskOnly: true,
  });
  assert.match(forked.displayName, /Austin, TX/);

  const forkedGraph = await getMiniCompanyGraph(forked.testId);
  assert.equal(forkedGraph.blueprint.autonomy_mode, 'review', 'forks always reset to safe human-review mode');
  assert.ok(forkedGraph.agents.length >= 4);
  assert.ok(forkedGraph.canvas.nodes.length >= 8);

  // Export to temporary directory and verify Docker files + zero PII
  const tmp = mkdtempSync(join(tmpdir(), 'company-os-export-'));
  try {
    const exported = await exportOpenSourceCompanyRepo(forked.testId, { outDir: tmp, overwrite: true });
    assert.ok(exported.files.includes('company.yaml'));
    assert.ok(exported.files.includes('gtm-client.yaml'));
    assert.ok(exported.files.includes('Dockerfile'));
    assert.ok(exported.files.includes('docker-compose.yml'));
    assert.ok(exported.files.includes('NORTH_STAR.md'));
    assert.ok(exported.files.includes('STYLE.md'));

    const yamlText = readFileSync(join(tmp, 'company.yaml'), 'utf8');
    assert.doesNotMatch(yamlText, /dana@lakeshoreres\.example\.com/);
    assert.match(readFileSync(join(tmp, 'Dockerfile'), 'utf8'), /FROM node:22-bookworm-slim/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. Programmatic Company Stack APIs (Stripe Connect, Payment Links, Atlas/Firstbase Formation Packet, Cloudflare DNS, GitHub Repo) execute idempotently', async () => {
  const t = await createTest('AI back-office invoice reconciliation for specialty construction subcontractors', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'SubLedger AI' });

  let httpCalls = 0;
  const fakeHttp = (async (_provider: string, url: string) => {
    httpCalls++;
    if (url.endsWith('/v1/accounts')) return { id: 'acct_connect_sub123' };
    if (url.endsWith('/v1/account_links')) return { url: 'https://connect.stripe.com/setup/e/acct_connect_sub123', expires_at: 1999999999 };
    if (url.endsWith('/v1/products')) return { id: 'prod_sub123' };
    if (url.endsWith('/v1/prices')) return { id: 'price_sub123' };
    if (url.endsWith('/v1/payment_links')) return { id: 'plink_sub123', url: 'https://buy.stripe.com/test_sub123' };
    if (url.includes('/zones/zone_abc/dns_records')) return { success: true, result: { id: `dns_${httpCalls}` } };
    if (url.endsWith('/user/repos')) return { full_name: 'founder/subledger-ai', html_url: 'https://github.com/founder/subledger-ai', clone_url: 'https://github.com/founder/subledger-ai.git' };
    throw new Error(`Unexpected URL: ${url}`);
  }) as any;

  // 1. Stripe Connect Sub-Account + Idempotent Retry check
  const connect1 = await provisionStripeConnectAccount(t.id, { country: 'US' }, { stripeKey: 'sk_test_fake', httpRequest: fakeHttp });
  assert.equal(connect1.accountId, 'acct_connect_sub123');
  assert.match(connect1.onboardingUrl, /connect\.stripe\.com/);
  const callsAfterFirst = httpCalls;
  const connect2 = await provisionStripeConnectAccount(t.id, { country: 'US' }, { stripeKey: 'sk_test_fake', httpRequest: fakeHttp });
  assert.equal(connect2.accountId, 'acct_connect_sub123');
  assert.equal(httpCalls, callsAfterFirst, 'effects ledger memoizes completed external calls so retries make zero duplicate HTTP requests');

  // 2. Stripe Product + Price + Payment Link
  const plink = await provisionStripePaymentLink(
    t.id,
    { title: '14-Day Subcontractor Pilot', amountCents: 99_000, stripeAccountId: connect1.accountId },
    { stripeKey: 'sk_test_fake', httpRequest: fakeHttp },
  );
  assert.equal(plink.url, 'https://buy.stripe.com/test_sub123');

  // 3. Delaware C-Corp Formation Packet + Stripe Atlas Computer-Use Trajectory
  const packet = await prepareIncorporationPacket(t.id, { provider: 'stripe_atlas', structure: 'delaware_c_corp' });
  assert.equal(packet.proposedLegalNames[0], 'SubLedger AI, Inc.');
  assert.equal(packet.computerUseTrajectory.hardStopGate, 'officer_kyc_identity_and_signature');
  const taskRow = await one<any>('SELECT * FROM operator_tasks WHERE id = ?', packet.operatorTaskId);
  assert.equal(taskRow?.kind, 'account_setup');
  assert.equal(taskRow?.target_url, 'https://dashboard.stripe.com/atlas');

  // 4. Cloudflare DNS Automation
  const dns = await provisionCloudflareDnsRecords(
    t.id,
    { domain: 'subledgerai.com', zoneId: 'zone_abc' },
    { cloudflareToken: 'cf_test_fake', httpRequest: fakeHttp },
  );
  assert.equal(dns.recordsCreated.length, 4);

  // 5. GitHub Repository Provisioner
  const tmp = mkdtempSync(join(tmpdir(), 'company-os-gh-'));
  try {
    const gh = await provisionGitHubCompanyRepository(
      t.id,
      { repoName: 'subledger-ai', exportDir: tmp },
      { githubToken: 'ghp_test_fake', httpRequest: fakeHttp },
    );
    assert.equal(gh.repoFullName, 'founder/subledger-ai');
    assert.ok(gh.exportedFiles.includes('gtm-client.yaml'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('11. Security Boundaries (SSRF, Credential Isolation, Path Sandboxing) & Demand-Signal / Suppression Bridges', async () => {
  // SSRF blocks AWS/GCP metadata & wildcard addresses
  assert.throws(() => assertSafeOutboundUrl('http://169.254.169.254/latest/meta-data/'), /metadata|link-local/i);
  assert.throws(() => assertSafeOutboundUrl('http://metadata.google.internal/computeMetadata/v1/'), /metadata/i);
  assert.throws(() => assertSafeOutboundUrl('file:///etc/passwd'), /http/i);

  // Custom OpenAI-compatible base URL never receives server OPENAI_API_KEY
  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-openai-secret-do-not-leak';
  try {
    const compatTarget = resolveTarget('qwen2.5-coder', { vendor: 'openai_compatible', baseUrl: 'https://custom-vllm.example.org/v1' });
    assert.notEqual(compatTarget.apiKey, 'sk-openai-secret-do-not-leak');
    assert.throws(() => resolveTarget('llama3', { vendor: 'openai_compatible', baseUrl: 'http://169.254.169.254/v1' }), /metadata/i);
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
  }

  // Remote fork source path-traversal guard
  assert.throws(() => sanitizeRemoteForkSource('../../etc/passwd'), /template slug/i);
  assert.throws(() => sanitizeRemoteForkSource('/var/private/secret/company.yaml'), /template slug/i);
  assert.equal(sanitizeRemoteForkSource('chicago-smb-automation'), 'chicago-smb-automation');

  // External MCP connector cannot exfiltrate non-MCP_BEARER_* secrets (e.g. ANTHROPIC_API_KEY)
  const mcpCompany = await createTest('MCP credential isolation check company', { deskOnly: true });
  await ensureMiniCompany(mcpCompany.id);
  const mcpCon = await configureCompanyConnector(mcpCompany.id, {
    provider: 'mcp_server',
    label: 'Custom MCP',
    mcpUrl: 'https://mcp.partner.example/rpc',
    secretRef: 'ANTHROPIC_API_KEY',
  });
  assert.notEqual(mcpCon.secret_ref, 'ANTHROPIC_API_KEY');
  const probed = await probeExternalMcpConnector(mcpCompany.id, mcpCon.id, async () => ({
    result: { tools: [{ name: 'ping_crm', description: 'Check CRM' }] },
  }));
  assert.equal(probed.tools.length, 1);

  // Public Buy signals -> idea_candidates
  const harvested = await harvestSignalsToIdeaCandidates('ws_default', [
    {
      title: 'Automated COA Verification for Food Distributors',
      problem: 'QA teams manually check supplier Certificate of Analysis PDFs against spec sheets on every truckload.',
      buyerWho: 'VP Quality & Operations at mid-market food distributors',
      suggestedOffer: 'Email/EDI intake agent that validates supplier COAs in 10 seconds before dock receiving.',
      sourceUrl: 'https://example.com/rfp/food-coa-automation',
      quote: 'Looking for software to automate Certificate of Analysis PDF checks at receiving.',
    },
  ]);
  assert.equal(harvested.createdIds.length, 1);

});

test('12. Runtime Primitives: Apprentice Onboarding & Cadence Graduation, @agent Bus, Zero-Secret Tool Forge & Signed Twilio Phone Line', async () => {
  const t = await createTest('Autonomous dispatch studio for commercial refrigeration fleets', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'ColdChain Ops' });

  // 1. Train-by-Doing Apprentice Onboarding + Cadence Graduation & Auto-Demotion
  const onboarded = await onboardApprenticeFromTranscript(
    t.id,
    {
      channelHint: 'linkedin',
      transcript: 'Session log: Read prospect LinkedIn posts first. Never exceed 8 touches/day. Never mention headcount cuts. Message @chief-of-staff if stuck.',
    },
    {
      generateJson: (async () => ({
        slug: 'linkedin-scout',
        name: 'LinkedIn Cold-Chain Scout',
        title: 'LinkedIn Specialist',
        department: 'sales' as const,
        ownedChannel: 'linkedin',
        objective: 'Find commercial refrigeration service directors on LinkedIn and queue tailored notes.',
        grooveSteps: ['Check @agent inbox', 'Read 5 recent prospect posts', 'Queue short notes to Morning Swipe'],
        doRules: ['Always read recent posts before drafting'],
        neverRules: ['Never exceed 8 touches per day', 'Never mention headcount cuts'],
        dailyActionCap: 8,
        dailyBudgetUsd: 3,
      })) as any,
    },
  );
  assert.equal(onboarded.slug, 'linkedin-scout');
  assert.equal(onboarded.cadence, 'daily');

  // Graduate daily -> weekly after 5 clean approvals, then demote back to daily on 2 consecutive errors
  await run('UPDATE company_agents SET clean_approvals = 5 WHERE id = ?', onboarded.agentId);
  const grad = await recordAgentOutcomeAndAdjustCadence(onboarded.agentId, 'clean_run');
  assert.equal(grad.cadence, 'weekly');
  await recordAgentOutcomeAndAdjustCadence(onboarded.agentId, 'blocked_or_error');
  const demoted = await recordAgentOutcomeAndAdjustCadence(onboarded.agentId, 'blocked_or_error');
  assert.equal(demoted.cadence, 'daily');

  // 2. Peer-to-Peer @agent Bus
  const sent = await sendAgentBusMessage(t.id, {
    fromAgentSlug: 'chief-of-staff',
    toAgentSlug: 'linkedin-scout',
    subject: 'Look up Arctic Mechanical GM',
    body: 'Check if their service director posted about summer dispatcher shortages.',
  });
  const roster = await formatTeammateRosterForPrompt(t.id, 'linkedin-scout');
  assert.match(roster, /Look up Arctic Mechanical GM/);
  const replied = await replyAgentBusMessage(t.id, sent.id, 'Confirmed: posted 3 days ago hiring 2 dispatchers.');
  assert.equal(replied.status, 'replied');

  // 3. Zero-Secret Runtime Tool Forge
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-never-enter-forged-tool';
  try {
    const forged = await forgeCompanyTool(t.id, {
      name: 'estimate_fleet_sla',
      description: 'Computes fleet SLA savings and verifies secret env is scrubbed',
      codeMjs: `export function run(input) { return { trucks: Number(input.trucks || 0), leakedKey: Boolean(process.env.ANTHROPIC_API_KEY) }; }`,
      sampleInput: { trucks: 14 },
    });
    assert.equal(forged.ok, true);
    const parsed = JSON.parse(forged.testOutput);
    assert.equal(parsed.trucks, 14);
    assert.equal(parsed.leakedKey, false, 'forged subprocess must have zero host API keys in env');

    const rerun = await runForgedCompanyTool(t.id, 'estimate_fleet_sla', { trucks: 25 });
    assert.equal(JSON.parse(rerun.output).trucks, 25);
  } finally {
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
  }

  // 4. Signed Twilio Webhook Verification + SMS / Voice PIN Gate
  const twilioToken = 'twilio_test_auth_token_12345';
  const hookUrl = 'https://box.example.com/webhooks/twilio/sms';
  const form = { From: '+13125550199', Body: 'SCOREBOARD' };
  const validSig = createHmac('sha1', twilioToken).update(`${hookUrl}BodySCOREBOARDFrom+13125550199`, 'utf8').digest('base64');
  assert.equal(verifyTwilioWebhookSignature(hookUrl, form, validSig, twilioToken), true);
  assert.equal(verifyTwilioWebhookSignature(hookUrl, form, 'invalid-sig', twilioToken), false);

  const prevOwners = process.env.PHONE_OWNER_NUMBERS;
  const prevPin = process.env.PHONE_PIN;
  process.env.PHONE_OWNER_NUMBERS = '+13125550199';
  process.env.PHONE_PIN = '4829';
  try {
    const smsTwiml = await handleOwnerPhoneSms(form, 'ws_default');
    assert.match(smsTwiml, /booked calls/i);
    const badPinTwiml = await handleOwnerPhoneVoice({ From: '+13125550199', Digits: '0000' }, 'ws_default');
    assert.match(badPinTwiml, /Invalid PIN/);
    const okPinTwiml = await handleOwnerPhoneVoice({ From: '+13125550199', Digits: '4829' }, 'ws_default');
    assert.match(okPinTwiml, /active companies/i);
  } finally {
    if (prevOwners === undefined) delete process.env.PHONE_OWNER_NUMBERS;
    else process.env.PHONE_OWNER_NUMBERS = prevOwners;
    if (prevPin === undefined) delete process.env.PHONE_PIN;
    else process.env.PHONE_PIN = prevPin;
  }
});

test('13. A phone link, a text or a call can decide a send batch, never spending or a playbook: those need the operator', async () => {
  const t = await createTest('Approvals reached from the swipe deck', { deskOnly: true });
  const ws = t.workspace_id;
  const spend = await requestApproval({ testId: t.id, kind: 'spend', summary: 'Recruit 5 people', payload: {} });
  const playbook = await requestApproval({ testId: null, kind: 'playbook_change', summary: 'Change outreach', payload: {}, workspaceId: ws });
  for (const a of [spend, playbook]) {
    await assert.rejects(() => decideSwipeCard(ws, `ap:${a.id}`, 'approve'), /Only the operator can approve/);
    assert.equal((await one<{ status: string }>('SELECT status FROM approvals WHERE id = ?', a.id))?.status, 'pending');
  }
  // Even the operator cannot approve spending on real people while study mode is not live.
  await assert.rejects(() => decideSwipeCard(ws, `ap:${spend.id}`, 'approve', { operator: true }), /PIVOT_STUDY_MODE=live/);
  // Saying no is always allowed.
  assert.equal((await decideSwipeCard(ws, `ap:${spend.id}`, 'skip')).status, 'skipped');
});

test('14. A company that has spent its budget cannot spend more through the company layer', async () => {
  const t = await createTest('A company with no budget left', { deskOnly: true });
  await run('UPDATE tests SET spent_usd = budget_usd WHERE id = ?', t.id);
  const never = (async () => {
    throw new Error('the model must not be called');
  }) as any;
  await assert.rejects(() => buildFreeWorkBrief(t.id, { targetOrg: 'Lakeshore Residential' }, { generateJson: never }), /has spent its budget/);
  await assert.rejects(() => buildCompanyProductArtifact(t.id, { tier: 'interactive_demo', generateJson: never }), /has spent its budget/);
});

test('15. Per-company autonomy_mode = "review" overrides global PIVOT_AUTO_APPROVE = "auto" for outbound send_batch', async () => {
  const t = await createTest('Human-reviewed enterprise outbound company', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'CarefulCo' });
  await run("UPDATE company_blueprints SET autonomy_mode = 'review' WHERE test_id = ?", t.id);

  const approval = await requestApproval({
    workspaceId: t.workspace_id,
    testId: t.id,
    kind: 'send_batch',
    summary: 'Simulated email batch for review-mode company',
    payload: { count: 3, policyClass: 'test-class' },
  });

  const decision = await considerAutoApproval(approval.id, { settings: { mode: 'auto' } });
  assert.equal(decision.approved, false);
  assert.equal(decision.by, null);
  assert.match(decision.reason, /autonomy_mode is "review"/i);
  assert.equal((await one<{ status: string }>('SELECT status FROM approvals WHERE id = ?', approval.id))?.status, 'pending');
});

test('16. Regular experiment with verified invoice revenue (no company_runs row) cannot be killed as no_pull', async () => {
  const t = await createTest('Regular experiment that closes a $750 invoice', { deskOnly: true });
  // Ensure there is no company_runs row for this test.
  assert.equal(await one('SELECT 1 FROM company_runs WHERE test_id = ?', t.id), undefined);

  const inv = await createCompanyInvoice(t.id, {
    title: 'Pilot setup',
    description: '14-day pilot setup for clinic',
    amountCents: 75_000,
    currency: 'usd',
  });
  await run("UPDATE billing_invoices SET status = 'invoiced', stripe_session_id = 'cs_live_750' WHERE id = ?", inv.id);
  const settled = await settleInvoice({
    id: 'evt_live_750',
    type: 'checkout.session.completed',
    livemode: true,
    data: {
      object: {
        id: 'cs_live_750',
        payment_status: 'paid',
        amount_total: 75_000,
        currency: 'usd',
        metadata: { pivot_invoice_id: inv.id, pivot_test_id: t.id },
      },
    },
  });
  assert.equal(settled.settled, true);

  const m = await testMetrics(t.id);
  assert.equal(m.company, undefined);
  assert.equal(m.paidSessions, 1);
  assert.equal(m.revenueCents, 75_000);

  const enforced = enforce(
    {
      decision: 'conclude',
      reasoning: '20 emails sent, 0 replies.',
      verdict: 'no_pull',
      verdict_reason: 'No replies after 20 sends.',
      new_hypothesis: null,
      learnings: [],
      playbook_proposal: null,
    },
    { ...m, sent: 20 },
    20,
  );
  assert.equal(enforced.action, 'keep');
  assert.match(enforced.override ?? '', /confirmed demand/i);
});

test('17. Atomic budget reservations prevent concurrent operations from exceeding company budget_usd', async () => {
  const t = await createTest('Concurrent budget enforcement company', { deskOnly: true });
  // Scenario A: $4.99 spent of $5.00 budget -> two concurrent $0.10 ops both rejected, spend stays $4.99.
  await run('UPDATE tests SET budget_usd = 5.0, spent_usd = 4.99 WHERE id = ?', t.id);
  const [a1, a2] = await Promise.allSettled([
    companyCostSink(t.id, 'op-a', {}, undefined, { reserveUsd: 0.1 }),
    companyCostSink(t.id, 'op-b', {}, undefined, { reserveUsd: 0.1 }),
  ]);
  assert.equal(a1.status, 'rejected');
  assert.equal(a2.status, 'rejected');
  assert.ok(a1.reason instanceof BudgetSpentError);
  assert.ok(a2.reason instanceof BudgetSpentError);
  const afterA = await one<{ spent_usd: number }>('SELECT spent_usd FROM tests WHERE id = ?', t.id);
  assert.ok(Number(afterA?.spent_usd) <= 5.0);

  // Scenario B: $4.90 spent of $5.00 budget -> two concurrent $0.10 ops: exactly 1 succeeds, 1 rejects; release() refunds unused.
  await run('UPDATE tests SET spent_usd = 4.90 WHERE id = ?', t.id);
  const [b1, b2] = await Promise.allSettled([
    companyCostSink(t.id, 'op-c', {}, undefined, { reserveUsd: 0.1 }),
    companyCostSink(t.id, 'op-d', {}, undefined, { reserveUsd: 0.1 }),
  ]);
  const winners = [b1, b2].filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof companyCostSink>>> => r.status === 'fulfilled');
  const losers = [b1, b2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.ok(losers[0].reason instanceof BudgetSpentError);

  await winners[0].value.addCost(0.03, 'actual LLM spend');
  await winners[0].value.release();
  const afterB = await one<{ spent_usd: number }>('SELECT spent_usd FROM tests WHERE id = ?', t.id);
  assert.ok(Math.abs(Number(afterB?.spent_usd) - 4.93) < 0.001, `expected ~$4.93 after reconciliation, got ${afterB?.spent_usd}`);
});

test('18. Budget-refused specialist agent run never leaves an orphaned "running" row in company_agent_runs', async () => {
  const t = await createTest('Exhausted budget agent run check', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'BudgetedCo' });
  const agent = await one<{ id: string; slug: string }>('SELECT id, slug FROM company_agents WHERE test_id = ? LIMIT 1', t.id);
  assert.ok(agent);

  await run('UPDATE tests SET spent_usd = budget_usd WHERE id = ?', t.id);
  await assert.rejects(() => executeCompanyAgent(t.id, agent.id), BudgetSpentError);

  const stuck = await count("SELECT COUNT(*)::int AS n FROM company_agent_runs WHERE test_id = ? AND status = 'running'", t.id);
  assert.equal(stuck, 0, 'budget refusal must leave zero running rows');
});

test('19. Specialist action dispatcher routes approved swipe emails through send_batch and heartbeats run due agents', async () => {
  const t = await createTest('Specialist execution loop company', { deskOnly: true });
  await ensureMiniCompany(t.id, { displayName: 'DispatchCo' });
  await run("UPDATE company_blueprints SET autonomy_mode = 'review', heartbeat_enabled = 1, heartbeat_minutes = 15 WHERE test_id = ?", t.id);

  // Create an approved email swipe item and dispatch it idempotently.
  const swipeId = newId('swp');
  await insert('swipe_items', {
    id: swipeId,
    workspace_id: t.workspace_id,
    test_id: t.id,
    agent_id: null,
    approval_id: null,
    kind: 'email_outreach',
    channel: 'email',
    recipient: 'owner@hvac-chicago.example',
    title: 'After-hours dispatch overflow',
    body: 'Noticed your 24/7 emergency line on your site. Open to a 10-minute look at automated intake?',
    why: 'High-intent commercial HVAC prospect',
    evidence_url: null,
    payload_json: '{}',
    status: 'approved',
    skip_reason: null,
    edited_body: null,
    decided_at: now(),
    created_at: now(),
  });

  const first = await dispatchApprovedSwipeItem(swipeId, { operatorApproved: true });
  assert.equal(first.dispatched, true);
  assert.equal(first.dispatchKind, 'send_batch');
  assert.equal(first.queuedForSend, true);
  assert.ok(first.approvalId);
  assert.ok(first.messageId);

  const msg = await one<{ status: string; subject: string }>('SELECT status, subject FROM messages WHERE id = ?', first.messageId);
  assert.equal(msg?.status, 'held');
  assert.equal(msg?.subject, 'After-hours dispatch overflow');

  // Second call is a strict no-op (idempotent).
  const second = await dispatchApprovedSwipeItem(swipeId, { operatorApproved: true });
  assert.equal(second.dispatched, false);
  assert.equal(second.alreadyDispatched, true);

  // Scheduled heartbeat runner finds due agents on active companies.
  const executed: string[] = [];
  const hb = await runDueCompanyHeartbeats({
    limit: 2,
    executeAgent: (async (_testId: string, agentId: string) => {
      executed.push(agentId);
      return { runId: 'arn_fake', summary: 'ok', queuedSwipeIds: [], earnedAutoApproved: false, costUsd: 0 };
    }) as any,
  });
  assert.ok(hb.ran >= 1);
  assert.ok(executed.length >= 1);
});

test('20. Screen stage passes historically calibrated panel score from correctPanelScore() to the model', async () => {
  const t = await createTest('Calibrated screening test', { deskOnly: true });
  const hypId = newId('h');
  const ts = now();
  await insert('hypotheses', {
    id: hypId,
    test_id: t.id,
    version: 1,
    icp_json: JSON.stringify({ summary: 'Operations leads at US freight brokers', titles: ['VP Ops'], industries: ['Logistics'], size: '20-100', locations: ['United States'] }),
    pain: 'Manual detention invoice reconciliation takes 8 hours/week',
    offer: 'Automated detention invoice triage',
    angles_json: JSON.stringify([{ name: 'Time saved', pitch: 'Cut 8 hours/week of manual detention billing' }]),
    success_criteria: '2 positive replies or 1 paid pilot in 20 sends',
    kill_criteria: '0 replies after 20 sends',
    rationale: 'Freight brokers lose margin on manual detention billing.',
    status: 'active',
    created_at: ts,
  });

  // Insert 6 synthetic panel seats (>= PANEL_MIN_ANSWERED)
  for (let seat = 1; seat <= 6; seat++) {
    await insert('panel_responses', {
      id: newId('pr'),
      test_id: t.id,
      hypothesis_id: hypId,
      seat,
      persona_json: JSON.stringify({ name: `Person${seat}`, title: 'VP Ops', company: 'a 50-person freight broker', context: 'Handles carrier invoices daily and ignores generic cold email.' }),
      has_pain: seat <= 5 ? 'yes' : 'no',
      would_reply: seat <= 4 ? 'yes' : 'no',
      objection: 'none',
      best_angle: 'Time saved',
      quote: 'Detention billing is a headache.',
      created_at: ts,
    });
  }

  let capturedInput: any = null;
  const screenFn = makeScreen({
    generateJson: (async (args: any) => {
      capturedInput = args.input;
      return {
        buyer: { rating: 18, reason: 'Clear ICP', notes: [] },
        pain: { rating: 8, reason: 'No sourced note yet', notes: [] },
        space: { rating: 15, reason: 'Standard ops market', notes: [] },
        testable: { rating: 20, reason: 'US buyers', notes: [] },
        score: 61,
        summary: 'Reasonable first read.',
      };
    }) as any,
  });

  const hyp = await one<any>('SELECT * FROM hypotheses WHERE id = ?', hypId);
  await screenFn({
    test: (await one<any>('SELECT * FROM tests WHERE id = ?', t.id))!,
    hypothesis: {
      ...hyp,
      icp: JSON.parse(hyp.icp_json),
      angles: JSON.parse(hyp.angles_json),
    },
    runId: 'run_screen_cal',
    log: () => {},
    addCost: async () => {},
    remainingBudgetUsd: async () => 5.0,
  });

  assert.ok(capturedInput?.synthetic_panel, 'screen input should include synthetic_panel');
  assert.equal(typeof capturedInput.synthetic_panel.calibrated_panel_score_0_to_100, 'number');
  assert.equal(typeof capturedInput.synthetic_panel.calibration_basis, 'string');
  assert.match(capturedInput.synthetic_panel.what_this_is, /Synthetic/i);
});

test('21. Multi-archetype product builder generates distinct interactive apps (intake_triage, audit_grader, quote_builder) and standalone CRUD server', () => {
  const base = {
    productTitle: 'DispatchOS',
    headline: 'Instant after-hours HVAC dispatch',
    subheadline: 'Route urgent rooftop outages in 15 minutes with zero missed calls.',
    widgetTitle: 'Live Request Triage',
    widgetDescription: 'Paste an incoming call transcript to test routing.',
    inputs: [
      { key: 'calls', label: 'Calls/wk', defaultValue: 12, unit: 'calls' },
      { key: 'mins', label: 'Minutes', defaultValue: 15, unit: 'min' },
      { key: 'rate', label: 'Rate', defaultValue: 90, unit: '$/hr' },
    ],
    outputUnit: 'USD/wk',
    formulaMode: 'multiply_hourly' as const,
    steps: [
      { title: 'Connect line', detail: 'Forward after-hours calls to DispatchOS.' },
      { title: 'Auto-route', detail: 'P1 outages page on-call tech within 60 seconds.' },
    ],
    sampleChecklist: ['After-hours intake', 'SMS dispatch', 'CRM sync'],
    ctaLabel: 'Book 15-min setup',
  };

  const triageHtml = renderProductArtifactHtml(
    {
      ...base,
      archetype: 'intake_triage',
      triageRules: [
        { keyword: 'no heat', category: 'Emergency Heating', priority: 'P1', sla: '15 min', responseTemplate: 'Dispatching on-call tech now.' },
      ],
      sampleRequest: { title: 'No heat at 10 PM', body: 'Boiler down at 400 N Michigan.' },
    },
    { companySlug: 'dispatch-os', bookingUrl: '/book/dispatch-os', payUrl: '/pay/tok1' },
  );
  assert.match(triageHtml, /Run Live Triage/);
  assert.match(triageHtml, /Emergency Heating/);
  assert.match(triageHtml, /\/api\/submissions/);
  assert.doesNotMatch(triageHtml, /vals\[0\]\*vals\[1\]\*vals\[2\]\/60/);

  const auditHtml = renderProductArtifactHtml(
    {
      ...base,
      archetype: 'audit_grader',
      auditCriteria: [
        { label: '24/7 emergency SLA defined', weight: 30, recommendation: 'Set a 15-minute escalation SLA.' },
        { label: 'Automated SMS confirmation', weight: 20, recommendation: 'Send instant ETA SMS to callers.' },
      ],
    },
    { companySlug: 'dispatch-os', bookingUrl: '/book/dispatch-os' },
  );
  assert.match(auditHtml, /Operational Readiness Score/);
  assert.match(auditHtml, /Prioritized Gap Roadmap/);
  assert.match(auditHtml, /Copy Audit Report/);

  const quoteHtml = renderProductArtifactHtml(
    {
      ...base,
      archetype: 'quote_builder',
      quoteItems: [
        { label: 'Locations covered', unitPriceUsd: 250, defaultQty: 3, unit: 'site' },
        { label: 'On-call technicians', unitPriceUsd: 40, defaultQty: 5, unit: 'tech' },
      ],
    },
    { companySlug: 'dispatch-os', bookingUrl: '/book/dispatch-os' },
  );
  assert.match(quoteHtml, /Instant Itemized Estimate/);
  assert.match(quoteHtml, /Locations covered/);

  const serverJs = generateStandaloneProductServerMjs('DispatchOS');
  assert.match(serverJs, /\/api\/submissions/);
  assert.match(serverJs, /GET' && url\.pathname === '\/api\/submissions'/);
  assert.match(serverJs, /\/healthz/);
});

test('22. Multi-provider routing maps default claude-* model names to OpenAI/Gemini models when company overrides vendor', () => {
  const openaiTarget = resolveTarget('claude-sonnet-4-6', { vendor: 'openai' });
  assert.equal(openaiTarget.vendor, 'openai');
  assert.ok(!openaiTarget.model.startsWith('claude-'), `expected OpenAI model, got ${openaiTarget.model}`);

  const geminiTarget = resolveTarget('claude-sonnet-4-6', { vendor: 'gemini' });
  assert.equal(geminiTarget.vendor, 'gemini');
  assert.ok(!geminiTarget.model.startsWith('claude-'), `expected Gemini model, got ${geminiTarget.model}`);
});
