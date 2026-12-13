// Docker bundle generator for exported Mini-Companies and locked-down container command runner
// (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, CPU/memory/PID caps, and zero host secret leakage).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface MiniCompanyDockerBundle {
  'Dockerfile': string;
  'docker-compose.yml': string;
  '.dockerignore': string;
  '.env.example': string;
}

/**
 * Generate a production-grade Docker bundle for a standalone Open-Source Mini-Company repository.
 * Dropping the exported company folder onto any server and running `docker compose up -d` starts
 * its live landing page / interactive app, `/book` scheduling proxy, and healthcheck on port 3000.
 */
export function generateMiniCompanyDockerFiles(opts: {
  slug: string;
  displayName: string;
  modelProvider?: string;
}): MiniCompanyDockerBundle {
  const safeName = opts.slug.replace(/[^a-z0-9-]/g, '-').slice(0, 48) || 'mini-company';

  const dockerfile = `# syntax=docker/dockerfile:1.7
# Standalone Open-Source Mini-Company container for ${opts.displayName} (${safeName}).
# Boot anywhere:
#   docker compose up -d --build
FROM node:22-bookworm-slim
ENV NODE_ENV=production \\
    HOST=0.0.0.0 \\
    PORT=3000
WORKDIR /app

COPY package.json ./
COPY site ./site
COPY product ./product
COPY company.yaml NORTH_STAR.md STYLE.md ./
COPY agents ./agents

RUN chown -R node:node /app
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \\
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "product/server.mjs"]
`;

  const compose = `# Turnkey deployment for ${opts.displayName} — runs on any server with Docker.
#   1. cp .env.example .env
#   2. docker compose up -d --build
#
# To import & run inside the full multi-company CompanyOS / Pivot orchestrator instead:
#   npx pivot company fork .
name: ${safeName}

services:
  company:
    build: .
    init: true
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    env_file:
      - path: .env
        required: false
    environment:
      NODE_ENV: production
      PORT: "3000"
    ports:
      - "\${COMPANY_BIND_HOST:-127.0.0.1}:\${COMPANY_PORT:-3000}:3000"
    volumes:
      - company_data:/data
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512m

  # Optional air-gapped local LLM (docker compose --profile local-ai up -d)
  ollama:
    image: ollama/ollama:latest
    profiles: ["local-ai"]
    restart: unless-stopped
    volumes:
      - ollama_models:/root/.ollama
    deploy:
      resources:
        limits:
          cpus: "4.0"
          memory: 8g

volumes:
  company_data:
  ollama_models:
`;

  const dockerignore = `node_modules
private
data
.env
.env.*
!.env.example
.git
*.log
`;

  const envExample = `# ${opts.displayName} — Standalone & CompanyOS Configuration
COMPANY_PORT=3000
COMPANY_BIND_HOST=127.0.0.1

# Model provider (${opts.modelProvider || 'anthropic'} | openai | gemini | openai_compatible)
PIVOT_LLM_PROVIDER=${opts.modelProvider || 'anthropic'}
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
GEMINI_API_KEY=
# For air-gapped local Ollama (--profile local-ai): PIVOT_LLM_BASE_URL=http://ollama:11434/v1
PIVOT_LLM_BASE_URL=

# Revenue, Calendar & Outbound Connectors
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
GOOGLE_CALENDAR_ACCESS_TOKEN=
PIVOT_CAL_WEBHOOK_SECRET=
INSTANTLY_API_KEY=
RESEND_API_KEY=
JEAN_API_KEY=
JEAN_API_URL=
`;

  return {
    Dockerfile: dockerfile,
    'docker-compose.yml': compose,
    '.dockerignore': dockerignore,
    '.env.example': envExample,
  };
}

/** Check whether a Docker daemon is reachable on this host for isolated container sandboxes. */
export async function isDockerDaemonAvailable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a non-privileged command inside an ephemeral, network-isolated Docker container mounted
 * strictly to `workspaceDir` (zero host environment secrets passed in!).
 */
export async function runInDockerSandbox(opts: {
  workspaceDir: string;
  command: string[];
  image?: string;
  timeoutMs?: number;
  allowNetwork?: boolean;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const image = opts.image ?? 'node:22-bookworm-slim';
  const args = [
    'run',
    '--rm',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--memory=512m',
    '--cpus=1.0',
    '--pids-limit=128',
    ...(opts.allowNetwork ? [] : ['--network=none']),
    '-v',
    `${opts.workspaceDir}:/workspace:rw`,
    '-w',
    '/workspace',
    '--user',
    'node',
    image,
    ...opts.command,
  ];
  try {
    const { stdout, stderr } = await execFileAsync('docker', args, {
      timeout: opts.timeoutMs ?? 60_000,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' }, // scrub all host secrets!
    });
    return { exitCode: 0, stdout: stdout.slice(0, 20_000), stderr: stderr.slice(0, 20_000) };
  } catch (e: any) {
    return {
      exitCode: typeof e?.code === 'number' ? e.code : 1,
      stdout: String(e?.stdout ?? '').slice(0, 20_000),
      stderr: String(e?.stderr ?? e?.message ?? '').slice(0, 20_000),
    };
  }
}
