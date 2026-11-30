// Where the index looks for projects: established, growing, maintained ones.
//
// Trending lists surface new, small, unproven projects. What Pivot wants looks
// like yc-software/qm: thousands of stars, still gaining, pushed this month,
// permissively licensed, built by a team. So each run asks GitHub for
//
//   - category slices: a product topic within a star range, pushed in the last
//     30 days (stars 2,000 to 100,000, in two bands so the bigger projects do
//     not crowd out the rest);
//   - rising slices: anything created in the last year that already has
//     thousands of stars and was pushed this month, in star bands, two pages
//     deep (this is where a qm is found);
//   - organisation siblings: other maintained, adopted projects of the
//     organisations the first two found.
//
// GitHub's search has no licence-set or owner-type filter worth using, so the
// licence, the owner and the rest are judged by the gate (src/capabilities/
// gate.ts). Forks are excluded by GitHub's search by default; archived ones
// are excluded in the query.

const DAY_MS = 86_400_000;

/** Product categories as GitHub topics. Each one is something an organisation runs or builds on. */
export const CATEGORY_TOPICS = [
  'ai-agents', 'llm', 'agents', 'rag', 'mlops', 'llmops', 'ai',
  'developer-tools', 'devops', 'ci-cd', 'infrastructure', 'kubernetes', 'observability', 'monitoring',
  'database', 'data-engineering', 'analytics', 'search-engine', 'vector-database', 'etl',
  'workflow-automation', 'automation', 'low-code', 'self-hosted', 'api-gateway', 'authentication',
  'security', 'crm', 'erp', 'cms', 'collaboration', 'project-management', 'chatbot', 'customer-support',
  'e-commerce', 'payments', 'email', 'scheduling',
] as const;

export interface DiscoverySearch {
  /** Names the source in the index (repos.discovered_via). */
  name: string;
  q: string;
  sort: 'stars' | 'updated';
  /** Pages of 100 to read. */
  pages: number;
}

/** The searches of one run. Dates move with the day. */
export function discoverySearches(at: number, opts: { topics?: readonly string[] } = {}): DiscoverySearch[] {
  const day = (daysAgo: number) => new Date(at - daysAgo * DAY_MS).toISOString().slice(0, 10);
  const pushed = `pushed:>${day(30)}`;
  const out: DiscoverySearch[] = [];
  // Rising first: they are few, and they are the shape most worth finding.
  for (const band of ['2000..5000', '5000..12000', '12000..30000', '30000..100000']) {
    out.push({ name: `rising ${band}`, q: `created:>${day(365)} stars:${band} ${pushed} archived:false`, sort: 'stars', pages: 2 });
  }
  for (const topic of opts.topics ?? CATEGORY_TOPICS) {
    out.push({ name: `topic ${topic} 2k-10k`, q: `topic:${topic} stars:2000..10000 ${pushed} archived:false`, sort: 'stars', pages: 1 });
    out.push({ name: `topic ${topic} 10k-100k`, q: `topic:${topic} stars:10000..100000 ${pushed} archived:false`, sort: 'stars', pages: 1 });
  }
  return out;
}

/** GitHub ORs several org: qualifiers; a query stays under its 256-character limit. */
export function orgSiblingSearches(orgs: string[], at: number, perQuery = 6): DiscoverySearch[] {
  const day = new Date(at - 30 * DAY_MS).toISOString().slice(0, 10);
  const clean = [...new Set(orgs.map((o) => o.trim().toLowerCase()).filter((o) => /^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(o)))];
  const out: DiscoverySearch[] = [];
  for (let i = 0; i < clean.length; i += perQuery) {
    const group = clean.slice(i, i + perQuery);
    const q = `${group.map((o) => `org:${o}`).join(' ')} stars:>=1000 pushed:>${day} archived:false`;
    if (q.length > 250) continue;
    out.push({ name: `organisations ${group.join(',')}`.slice(0, 120), q, sort: 'stars', pages: 1 });
  }
  return out;
}
