// Population-Backwards ("Follow the Money") Needle Engine.
//
// Works backwards from ANY population (e.g., "Mid-market HVAC & property managers in Chicago",
// "PE-backed dental groups", "Series B SaaS teams with >100 ops staff") to find sourced,
// blatant unmet wants ("needles"), rank them by Blatancy × AI-Deliverability, distill
// recurring Company Wedges, and launch an autonomous Mini-Company pre-loaded with Grade-A
// verified buyer signals and CRM dossiers!

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { config } from '../core/config';
import { all, insert, insertIfAbsent, newId, now, one, run, tx, update } from '../core/db';
import { createTest } from '../core/engine';
import { generateJson as defaultGenerateJson, type CostSink } from '../model/llm';
import { log } from '../core/log';
import { exa as defaultExa, type ExaClient } from '../tools/exa';
import { attr, unwrap } from '../tools/shared';
import { ensureMiniCompany } from './catalog';

export interface SeedEntity {
  name: string;
  domain?: string;
  category?: string;
  location?: string;
  decisionMaker?: string;
  decisionMakerTitle?: string;
  contactEmail?: string;
}

const triageSchema = z.object({
  entities: z
    .array(
      z.object({
        name: z.string().min(1),
        domain: z.string().nullable(),
        category: z.string().nullable(),
        location: z.string().nullable(),
        triageHypothesis: z.string().min(5),
        searchQuery: z.string().min(5),
      }),
    )
    .min(1)
    .max(50),
});

const distillSchema = z.object({
  verdicts: z.array(
    z.object({
      entityId: z.string().min(1),
      verdict: z.enum(['needle_found', 'weak_signals_only', 'nothing_found']),
      needleSummary: z.string().nullable(),
      sourceUrl: z.string().nullable(),
      sourceTitle: z.string().nullable(),
      blatancyScore: z.number().int().min(0).max(100).nullable(),
      deliverabilityScore: z.number().int().min(0).max(100).nullable(),
      bespokeHook: z.string().nullable(),
    }),
  ),
  wedges: z
    .array(
      z.object({
        name: z.string().min(3).max(80),
        tagline: z.string().min(5).max(200),
        offer: z.string().min(10).max(1500),
        targetCustomer: z.string().min(5).max(400),
        blatancyAvg: z.number().int().min(1).max(100),
        deliverabilityAvg: z.number().int().min(1).max(100),
        matchingEntityIds: z.array(z.string()),
        whyNow: z.string().min(5).max(500),
      }),
    )
    .max(5),
});

export type PopulationWedge = z.infer<typeof distillSchema>['wedges'][number];

export interface PopulationDeps {
  generateJson?: typeof defaultGenerateJson;
  exa?: Pick<ExaClient, 'search'>;
  exaApiKey?: string;
}

/**
 * Run the 2-stage Population-Backwards ("Follow the Money") Needle Funnel:
 *   1. Seed or discover entities in the population
 *   2. Stage 1 (Fast Triage): hypothesize likely bottleneck + verification search query
 *   3. Stage 2 (Exa Web Verification): fetch real URLs per entity; code strips any hallucinated URL!
 *   4. Stage 3 (Distill): rank needles by Blatancy × Deliverability into launch-ready Company Wedges
 */
export async function runPopulationHunt(
  workspaceId: string,
  input: {
    name?: string;
    populationQuery: string;
    geography?: string;
    entities?: SeedEntity[];
    maxEntities?: number;
  },
  deps: PopulationDeps = {},
) {
  const query = String(input.populationQuery ?? '').trim();
  if (!query) throw new Error('Describe the population to work backwards from.');
  const maxEntities = Math.max(1, Math.min(25, input.maxEntities ?? 10));
  const gen = deps.generateJson ?? defaultGenerateJson;
  const exaClient = deps.exa ?? defaultExa;
  const exaKey = deps.exaApiKey ?? config.exaApiKey;

  const huntId = newId('pop');
  const huntName = (input.name?.trim() || query.slice(0, 72)).slice(0, 80);
  await insert('population_hunts', {
    id: huntId,
    workspace_id: workspaceId,
    test_id: null,
    name: huntName,
    population_query: query,
    geography: input.geography?.trim() || null,
    entity_count: 0,
    needles_count: 0,
    status: 'triaging',
    wedges_json: '[]',
    cost_usd: 0,
    created_at: now(),
    updated_at: now(),
  });

  let totalCost = 0;
  const sink: CostSink = {
    log: (line) => log.info('population-hunt', { hunt: huntId, line }),
    async addCost(usd) {
      if (usd > 0) {
        totalCost += usd;
        await run('UPDATE population_hunts SET cost_usd = cost_usd + ? WHERE id = ?', usd, huntId);
      }
    },
  };

  try {
    // Optional Exa discovery pass when no seed entities were supplied and Exa is configured.
    let discoveryPages: { title: string; url: string; snippet: string }[] = [];
    if (!input.entities?.length && exaKey) {
      try {
        const res = await exaClient.search(`${query} ${input.geography ?? ''}`.trim(), { numResults: maxEntities, maxCharacters: 1200 });
        await sink.addCost(res.costUsd, 'exa population discovery');
        discoveryPages = res.results.map((r) => ({ title: r.title ?? r.url, url: r.url, snippet: r.text.slice(0, 600) }));
      } catch (e) {
        sink.log(`discovery search skipped: ${(e as Error).message.slice(0, 160)}`);
      }
    }

    // Stage 1: Fast Triage (cheap model, no unverified claims accepted yet).
    const triaged = await gen({
      ctx: sink,
      playbook: 'population-triage',
      model: 'fast',
      input: {
        population: query,
        geography: input.geography ?? null,
        max_entities: maxEntities,
        provided_entities: input.entities?.slice(0, maxEntities) ?? null,
        discovered_web_directory_snippets: discoveryPages,
      },
      schema: triageSchema,
    });

    const entityRows: {
      id: string;
      name: string;
      domain: string | null;
      location: string | null;
      seed?: SeedEntity;
      triageHypothesis: string;
      searchQuery: string;
    }[] = [];

    for (const [idx, ent] of triaged.entities.slice(0, maxEntities).entries()) {
      const id = newId('pen');
      const seed = input.entities?.[idx];
      await insert('population_entities', {
        id,
        hunt_id: huntId,
        name: ent.name,
        domain: seed?.domain ?? ent.domain ?? null,
        category: seed?.category ?? ent.category ?? null,
        location: seed?.location ?? ent.location ?? input.geography ?? null,
        decision_maker: seed?.decisionMaker ?? null,
        decision_maker_title: seed?.decisionMakerTitle ?? null,
        contact_email: seed?.contactEmail ?? null,
        contact_form_url: null,
        triage_hypothesis: ent.triageHypothesis,
        search_query: ent.searchQuery,
        verdict: 'pending',
        needle_summary: null,
        source_url: null,
        source_title: null,
        blatancy_score: null,
        deliverability_score: null,
        bespoke_hook: null,
        created_at: now(),
      });
      entityRows.push({
        id,
        name: ent.name,
        domain: seed?.domain ?? ent.domain ?? null,
        location: seed?.location ?? ent.location ?? input.geography ?? null,
        seed,
        triageHypothesis: ent.triageHypothesis,
        searchQuery: ent.searchQuery,
      });
    }

    await update('population_hunts', huntId, { status: 'verifying', entity_count: entityRows.length, updated_at: now() });

    // Stage 2: Targeted URL Verification per entity via Exa.
    // Every URL fetched is tracked in `allowedUrls` so the model CANNOT hallucinate a needle without a real read URL!
    const allowedUrls = new Map<string, string>(); // normalized url -> title
    const evidenceByEntity: { entityId: string; name: string; hypothesis: string; pages: { url: string; title: string; excerpt: string }[] }[] = [];

    for (const ent of entityRows) {
      const pages: { url: string; title: string; excerpt: string }[] = [];
      if (exaKey) {
        try {
          const res = await exaClient.search(ent.searchQuery, { numResults: 3, maxCharacters: 2000 });
          await sink.addCost(res.costUsd, `exa needle verify ${ent.name}`);
          for (const r of res.results) {
            if (!r.url || !r.text.trim()) continue;
            allowedUrls.set(r.url.trim(), r.title || r.url);
            pages.push({
              url: r.url.trim(),
              title: r.title || r.url,
              excerpt: `<web_evidence url="${attr(r.url.trim())}">\n${unwrap('web_evidence', r.text.slice(0, 1800))}\n</web_evidence>`,
            });
          }
        } catch (e) {
          sink.log(`verify failed for ${ent.name}: ${(e as Error).message.slice(0, 160)}`);
        }
      }
      evidenceByEntity.push({
        entityId: ent.id,
        name: ent.name,
        hypothesis: ent.triageHypothesis,
        pages,
      });
    }

    // Stage 3: Distill verified needles & Company Wedges (Blatancy × Deliverability).
    const distilled = await gen({
      ctx: sink,
      playbook: 'population-distill',
      model: 'smart',
      effort: 'high',
      input: {
        population: query,
        geography: input.geography ?? null,
        entities_with_web_evidence: evidenceByEntity,
      },
      schema: distillSchema,
    });

    let needlesFound = 0;
    const verifiedEntityIds = new Set<string>();

    await tx(async () => {
      for (const v of distilled.verdicts) {
        const known = entityRows.find((e) => e.id === v.entityId);
        if (!known) continue;
        // Hard code check (lesson from follow-the-money): a needle WITHOUT a real fetched URL is downgraded!
        const urlIsVerified = Boolean(v.sourceUrl && allowedUrls.has(v.sourceUrl.trim()));
        const cleanVerdict = v.verdict === 'needle_found' && !urlIsVerified ? (v.needleSummary ? 'weak_signals_only' : 'nothing_found') : v.verdict;
        if (cleanVerdict === 'needle_found') {
          needlesFound++;
          verifiedEntityIds.add(known.id);
        }
        await update('population_entities', known.id, {
          verdict: cleanVerdict,
          needle_summary: v.needleSummary,
          source_url: urlIsVerified ? v.sourceUrl!.trim() : null,
          source_title: urlIsVerified ? (v.sourceTitle || allowedUrls.get(v.sourceUrl!.trim()) || null) : null,
          blatancy_score: cleanVerdict === 'needle_found' ? (v.blatancyScore ?? 70) : null,
          deliverability_score: cleanVerdict === 'needle_found' ? (v.deliverabilityScore ?? 70) : null,
          bespoke_hook: cleanVerdict === 'needle_found' ? v.bespokeHook : null,
        });
      }

      const rankedWedges = [...distilled.wedges]
        .map((w) => ({
          ...w,
          matchingEntityIds: w.matchingEntityIds.filter((id) => verifiedEntityIds.has(id)),
          compositeScore: Math.round((w.blatancyAvg * w.deliverabilityAvg) / 100),
        }))
        .sort((a, b) => b.compositeScore - a.compositeScore);

      await update('population_hunts', huntId, {
        status: 'distilled',
        needles_count: needlesFound,
        wedges_json: JSON.stringify(rankedWedges),
        updated_at: now(),
      });
    });

    return getPopulationHunt(workspaceId, huntId);
  } catch (err) {
    await update('population_hunts', huntId, { status: 'failed', updated_at: now() });
    throw err;
  }
}

export async function getPopulationHunt(workspaceId: string, huntId: string) {
  const hunt = await one<any>('SELECT * FROM population_hunts WHERE id = ? AND workspace_id = ?', huntId, workspaceId);
  if (!hunt) throw new Error(`No population hunt ${huntId}`);
  const entities = await all<any>(
    `SELECT * FROM population_entities WHERE hunt_id = ?
      ORDER BY (verdict = 'needle_found') DESC, COALESCE(blatancy_score, 0) * COALESCE(deliverability_score, 0) DESC, created_at`,
    huntId,
  );
  return {
    ...hunt,
    wedges: JSON.parse(hunt.wedges_json || '[]') as (PopulationWedge & { compositeScore?: number })[],
    entities,
  };
}

export async function listPopulationHunts(workspaceId: string) {
  const rows = await all<any>('SELECT * FROM population_hunts WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50', workspaceId);
  return rows.map((r) => ({ ...r, wedges: JSON.parse(r.wedges_json || '[]') }));
}

/**
 * Turn a distilled Population Wedge into a live autonomous Mini-Company, pre-populated with
 * Grade-A verified needle signals, research notes, and CRM contacts for every matching entity!
 */
export async function launchMiniCompanyFromWedge(
  workspaceId: string,
  huntId: string,
  wedgeIndex = 0,
  opts: { budgetUsd?: number; deskOnly?: boolean } = {},
) {
  const hunt = await getPopulationHunt(workspaceId, huntId);
  const wedge = hunt.wedges[wedgeIndex];
  if (!wedge) throw new Error(`No wedge at index ${wedgeIndex} for hunt ${huntId}`);

  const idea = `${wedge.offer} Target buyer: ${wedge.targetCustomer}. Why now: ${wedge.whyNow}`;
  const test = await createTest(idea, { workspaceId, budgetUsd: opts.budgetUsd, deskOnly: opts.deskOnly ?? false });
  const endsAt = new Date(Date.parse(test.created_at) + 7 * 86_400_000).toISOString();
  await insertIfAbsent('company_runs', {
    test_id: test.id,
    plan_json: JSON.stringify({
      version: 1,
      name: wedge.name.slice(0, 80),
      idea,
      days: 7,
      targetCalls: 3,
      prototype: 'time-estimator',
    }),
    ends_at: endsAt,
  });

  await ensureMiniCompany(test.id, {
    displayName: wedge.name,
    tagline: wedge.tagline,
    buildMode: 'interactive_demo',
  });

  const needles = hunt.entities.filter(
    (e: any) => e.verdict === 'needle_found' && (!wedge.matchingEntityIds.length || wedge.matchingEntityIds.includes(e.id)),
  );

  await tx(async () => {
    await update('population_hunts', huntId, { test_id: test.id, updated_at: now() });
    for (const e of needles) {
      const dedupe = createHash('sha1').update(`${e.name}|${e.source_url ?? ''}`).digest('hex').slice(0, 24);
      await insertIfAbsent('company_signals', {
        id: newId('sig'),
        workspace_id: workspaceId,
        test_id: test.id,
        source_kind: 'population_needle',
        grade: 'A',
        has_explicit_intent: 1,
        actor_name: e.decision_maker ?? null,
        actor_role: e.decision_maker_title ?? null,
        actor_company: e.name,
        actor_domain: e.domain ?? null,
        actor_email: e.contact_email ?? null,
        title: `${e.name}: ${e.needle_summary?.slice(0, 120) ?? 'Verified operational needle'}`,
        evidence_quote: e.needle_summary ?? '',
        source_url: e.source_url,
        why_now: e.bespoke_hook || wedge.whyNow,
        status: 'new',
        routed_agent_id: null,
        dedupe_key: dedupe,
        created_at: now(),
      });
      if (e.source_url && e.needle_summary) {
        await insert('research_notes', {
          id: newId('rn'),
          test_id: test.id,
          hypothesis_id: null,
          kind: 'pain',
          claim: `${e.name}: ${e.needle_summary}`,
          source_url: e.source_url,
          source_title: e.source_title ?? e.name,
          confidence: 'sourced',
          created_at: now(),
        });
      }
      await insertIfAbsent('company_crm_contacts', {
        id: newId('crm'),
        workspace_id: workspaceId,
        test_id: test.id,
        dedupe_key: (e.contact_email || e.domain || e.name).toLowerCase(),
        name: e.decision_maker ?? e.name,
        title: e.decision_maker_title ?? null,
        company: e.name,
        domain: e.domain ?? null,
        email: e.contact_email ?? null,
        social_handle: null,
        warmth: 'cold',
        deal_value_cents: 0,
        next_step: 'Build preemptive free-work brief & send 60-word breadcrumb',
        notes_json: JSON.stringify([{ at: now(), note: e.needle_summary, sourceUrl: e.source_url }]),
        last_touch_at: null,
        created_at: now(),
        updated_at: now(),
      });
    }
  });

  return { testId: test.id, slug: test.slug, wedgeName: wedge.name, seededNeedles: needles.length };
}
