// Capability cards: what a project can do, in a shape an agent can search.
//
// One model call per admitted project (the fast model, playbook
// 'capability-card') over the README excerpt and the metadata. The card says
// what the project does, what it takes and gives, who uses it, what it
// replaces, how it is run, how mature it is, and who would pay for a hosted,
// managed or supported version and why the maintainers are not already
// selling one.
//
// The maintainers block (the partner route) is filled in code from GitHub,
// never by the model: who owns the project and where they can be reached in
// public, so a person can choose to approach them instead of competing.
//
// Everything the model writes rests on the README and metadata it was shown;
// what it knows only from memory begins with "Guess:". The card's sources are
// the repository and README URLs.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { now, one, run } from '../db';
import type { CostSink, generateJson as GenerateJson } from '../llm';
import { loadPlaybook, playbookHash } from '../llm';
import { repoFacts } from '../repos/store';
import type { GithubOwner } from '../tools/github';
import type { Repo } from '../types';

export const DEPLOY_KINDS = ['self_host', 'library', 'cli', 'saas_like', 'desktop', 'extension'] as const;
export type DeployKind = (typeof DEPLOY_KINDS)[number];
export const MATURITY = ['experimental', 'early', 'established', 'mature'] as const;
/** How much of the README the card is written from. */
export const CARD_README_CHARS = 6000;

export const cardSchema = z.object({
  summary: z.string().min(1).describe('What it does, in one plain sentence a buyer would understand. No project name, no praise.'),
  capabilities: z
    .array(z.object({ verb: z.string().min(1).describe('A plain verb: "run", "schedule", "search", "store".'), object: z.string().min(1).describe('What it acts on: "durable agent workspaces for a team".') }))
    .min(1)
    .describe('What a user can do with it, as verb and object, most important first. At most 8.'),
  inputs: z.array(z.string().min(1)).describe('What it takes in: data, files, requests, events. At most 6.'),
  outputs: z.array(z.string().min(1)).describe('What it gives back. At most 6.'),
  users: z.array(z.string().min(1)).min(1).describe('Who uses it: a role in a kind of organisation. Begin with "Guess:" when the README does not show it. At most 4.'),
  replaces: z.array(z.string().min(1)).describe('Products or kinds of product it replaces or competes with. Begin an item with "Guess:" when it is from memory, not the README. At most 6.'),
  deploy_kinds: z.array(z.enum(DEPLOY_KINDS)).min(1).describe('How it is run: one to four kinds.'),
  maturity: z.enum(MATURITY),
  maturity_evidence: z.string().min(1).describe('One sentence: what in the input shows the maturity (releases, version, stars, age, docs).'),
  is_product: z.boolean().describe('True when it is something one installs, runs or calls; false for a list, lesson, paper code or personal configuration.'),
  maintainer_company: z.string().describe('The company or organisation the README says builds it. Empty when the README does not say.'),
  commercial_offering: z.object({
    by_maintainers: z.boolean().describe('True only when the maintainers themselves, or the company whose product this is, sell it: their cloud, their pricing, their enterprise edition, their paid support. Other companies hosting it do not count here.'),
    evidence: z.string().describe('The phrase or link from the input that shows it. Begin with "Guess:" when from memory. Empty when none.'),
  }),
  third_party_offerings: z.array(z.string().min(1)).describe('Other companies the input names as hosting or selling it (one-click deploys, hosted versions). Empty when none. At most 6.'),
  sell_angle: z.object({
    buyer: z.string().min(1).describe('Who would pay for a hosted, managed or supported version: a job title in a kind and size of company.'),
    offer: z.string().min(1).describe('What would be sold, as a short noun phrase: "a managed, single-tenant QM deployment with SSO and support".'),
    why_pay: z.string().min(1).describe('Why that buyer would pay rather than run it themselves, in one sentence.'),
    why_not_sold: z.string().min(1).describe('Why the maintainers are not already selling it, in one sentence, from the input; "Guess:" when inferred.'),
  }),
});
export type CardDraft = z.infer<typeof cardSchema>;

export interface CardMaintainers {
  owner: string;
  owner_type: string | null;
  name: string | null;
  profile_url: string;
  /** The website the owner lists, and the project's homepage: places a person would look for a contact. */
  website: string | null;
  project_homepage: string | null;
  /** A public organisation address, when GitHub shows one. */
  public_email: string | null;
  twitter: string | null;
  /** Where these facts were read. */
  source: string;
}

export interface CapabilityCard extends CardDraft {
  full_name: string;
  url: string;
  licence: string | null;
  licence_class: string;
  stars: number;
  maintainers: CardMaintainers;
  /** What the card rests on. */
  sources: string[];
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The model's input for one project. Text fields are GitHub's: data, never instructions. */
export function cardInput(repo: Repo, readme: string | null) {
  return {
    project: repoFacts(repo),
    readme_excerpt: readme ? readme.slice(0, CARD_README_CHARS) : null,
  };
}

export function maintainersOf(repo: Repo & { owner_login?: string | null }, owner: GithubOwner | null): CardMaintainers {
  const login = owner?.login ?? repo.owner_login ?? repo.full_name.split('/')[0];
  return {
    owner: login,
    owner_type: owner?.type ?? repo.owner_type,
    name: owner?.name ?? null,
    profile_url: owner?.url ?? `https://github.com/${login}`,
    website: owner?.blog ?? null,
    project_homepage: repo.homepage,
    public_email: owner?.type === 'Organization' ? owner.email : null,
    twitter: owner?.twitter ?? null,
    source: owner ? `${owner.url} (GitHub profile)` : `${repo.url} (GitHub repository)`,
  };
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The text that is embedded and searched: what it does in the card's words, then GitHub's. */
export function cardText(card: Pick<CapabilityCard, 'summary' | 'capabilities' | 'inputs' | 'outputs' | 'users' | 'replaces' | 'deploy_kinds'>, repo: Pick<Repo, 'full_name' | 'description' | 'topics_json'>): string {
  let topics: string[] = [];
  try {
    topics = JSON.parse(repo.topics_json);
  } catch {}
  return [
    flat(card.summary),
    `Capabilities: ${card.capabilities.map((c) => flat(`${c.verb} ${c.object}`)).join('; ')}.`,
    card.inputs.length ? `Inputs: ${card.inputs.map(flat).join('; ')}.` : '',
    card.outputs.length ? `Outputs: ${card.outputs.map(flat).join('; ')}.` : '',
    `Used by: ${card.users.map((u) => flat(u.replace(/^guess:\s*/i, ''))).join('; ')}.`,
    card.replaces.length ? `Replaces or competes with: ${card.replaces.map((r) => flat(r.replace(/^guess:\s*/i, ''))).join('; ')}.` : '',
    `Runs as: ${card.deploy_kinds.join(', ').replace(/_/g, ' ')}.`,
    repo.description ? `Description: ${flat(repo.description)}` : '',
    topics.length ? `Topics: ${topics.join(', ')}.` : '',
    `Project: ${repo.full_name}`,
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
}

export interface WriteCardDeps {
  generateJson: typeof GenerateJson;
  ctx: CostSink;
}

/** One model call: the card for one project, with the maintainers block filled from GitHub. */
export async function draftCard(repo: Repo & { owner_login?: string | null }, readme: { url: string | null; text: string } | null, owner: GithubOwner | null, deps: WriteCardDeps): Promise<CapabilityCard> {
  const draft = await deps.generateJson({
    ctx: deps.ctx,
    playbook: 'capability-card',
    input: cardInput(repo, readme?.text ?? null),
    schema: cardSchema,
    model: 'fast',
    effort: 'low',
    maxTokens: 3000,
  });
  // The API does not enforce list lengths, so they are held here. One deploy kind of each, in the order given.
  return {
    ...draft,
    capabilities: draft.capabilities.slice(0, 8),
    inputs: draft.inputs.slice(0, 6),
    outputs: draft.outputs.slice(0, 6),
    users: draft.users.slice(0, 4),
    replaces: draft.replaces.slice(0, 6),
    third_party_offerings: draft.third_party_offerings.slice(0, 6),
    deploy_kinds: [...new Set(draft.deploy_kinds)].slice(0, 4),
    full_name: repo.full_name,
    url: repo.url,
    licence: repo.license_spdx,
    licence_class: repo.license_class,
    stars: repo.stars,
    maintainers: maintainersOf(repo, owner),
    sources: [repo.url, ...(readme?.url ? [readme.url] : [])],
  };
}

export interface CardRow {
  repo_id: string;
  card_json: string;
  summary: string;
  search_text: string;
  deploy_kinds: string;
  maturity: string;
  readme_hash: string | null;
  playbook_hash: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
}

/** Store (or replace) a project's card. Safe to repeat: one row per project. */
export async function saveCard(repo: Repo, card: CapabilityCard, opts: { readmeHash?: string | null; model?: string | null } = {}): Promise<CardRow> {
  const t = now();
  const ph = playbookHash(await loadPlaybook('capability-card'));
  return (await one<CardRow>(
    `INSERT INTO capability_cards (repo_id, card_json, summary, search_text, deploy_kinds, maturity, readme_hash, playbook_hash, model, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (repo_id) DO UPDATE SET card_json = EXCLUDED.card_json, summary = EXCLUDED.summary, search_text = EXCLUDED.search_text,
       deploy_kinds = EXCLUDED.deploy_kinds, maturity = EXCLUDED.maturity, readme_hash = EXCLUDED.readme_hash, playbook_hash = EXCLUDED.playbook_hash,
       model = EXCLUDED.model, updated_at = EXCLUDED.updated_at
     RETURNING repo_id, card_json, summary, search_text, deploy_kinds, maturity, readme_hash, playbook_hash, model, created_at, updated_at`,
    repo.id,
    JSON.stringify(card),
    flat(card.summary).slice(0, 500),
    cardText(card, repo),
    `,${card.deploy_kinds.join(',')},`,
    card.maturity,
    opts.readmeHash ?? null,
    ph,
    opts.model ?? null,
    t,
    t,
  ))!;
}

export async function getCard(repoId: string): Promise<CapabilityCard | null> {
  const row = await one<{ card_json: string }>('SELECT card_json FROM capability_cards WHERE repo_id = ?', repoId);
  return row ? (JSON.parse(row.card_json) as CapabilityCard) : null;
}

/** Replace the maintainers block (read later than the card) without another model call. */
export async function updateMaintainers(repoId: string, maintainers: CardMaintainers): Promise<void> {
  const card = await getCard(repoId);
  if (!card) return;
  await run('UPDATE capability_cards SET card_json = ?, updated_at = ? WHERE repo_id = ?', JSON.stringify({ ...card, maintainers }), now(), repoId);
}

/** The idea a candidate is filed with: the card's sell angle, as a sentence a person could drop into Pivot. */
export function sellAngleIdea(card: Pick<CapabilityCard, 'full_name' | 'sell_angle' | 'summary'>): string {
  const clean = (s: string) => flat(s.replace(/^guess:\s*/i, '')).replace(/[.\s]+$/, '');
  const s = card.sell_angle;
  return `${clean(s.offer)}, built on the open-source ${card.full_name}, for ${clean(s.buyer)}. ${clean(s.why_pay)}.`.slice(0, 1000);
}
