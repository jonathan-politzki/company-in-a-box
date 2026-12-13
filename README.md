# CompanyOS (`Pivot`) — An Open-Source Company-in-a-Box

[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)

CompanyOS is a self-hosted runtime for designing, testing, forking, and operating autonomous **Mini-Companies**.

Give it an unstructured founder brain dump, a target population to work backwards from, an under-sold permissive open-source repository, or a `company.yaml` manifest. It stands up an isolated Mini-Company with its own `NORTH_STAR.md`, voice rules (`STYLE.md`), budgeted agent org chart, interactive product prototype (`/app/:slug`), cited 4-slide executive brief (`/briefs/:token`), timezone-exact calendar booking engine (`/book/:slug`), Stripe checkout (`/pay/:token`), and human-gated outreach.

The design goal is operational leverage without losing taste or control: **running 10 companies in parallel should take 5 minutes each morning from a phone.**

---

## Install in Two Commands (`pip` or Docker)

The Python package (`company-in-a-box`, pure Python 3.9+ stdlib, zero Python dependencies) bootstraps the entire stack automatically—installing a SHA-256-verified portable Node 22 LTS runtime into `~/.companyos/runtime` if your machine does not have Node >= 22.5, configuring `.env` (or detecting local **Ollama** for \$0 local inference), running SQL migrations on embedded Postgres, building the web UI, and starting the server:

```sh
pip install git+https://github.com/jonathan-politzki/company-in-a-box.git
companyos up
```

Or from a local clone:

```sh
git clone https://github.com/jonathan-politzki/company-in-a-box.git
cd company-in-a-box
pip install . && companyos up
```

Or run anywhere as a container stack:

```sh
cp .env.example .env
docker compose up -d --build
# With local air-gapped Ollama:  docker compose --profile local-ai up -d --build
# With automatic Caddy HTTPS:    PUBLIC_DOMAIN=box.example.com docker compose --profile tls up -d --build
```

Open **`http://127.0.0.1:4747/#/studio`**.

---

## Architecture: `0 -> 1` Venture Search + `1 -> N` Autonomous Company Runtime

Most "AI company" demos fail for predictable systems reasons: they confuse LLM sycophancy with buyer demand, blast static job-title lists from a shared domain, retry non-idempotent API calls after a crash, and stop at generating a landing page.

CompanyOS combines two tightly coupled engines over a single PostgreSQL database (embedded PGlite locally; standard Postgres 16+ with `pgvector` in production):

```text
  [ENTRY PATHS: 0 -> 1 SEARCH]                 [MINI-COMPANY RUNTIME: 1 -> N EXECUTION]
  1. Unstructured Brain-Dump Decomposer ─┐
  2. Population-Backwards Needle Funnel ─┼──► Mini-Company (NORTH_STAR.md + STYLE.md + Budgets)
  3. Permissive OSS Repo Commercializer ─┤        │
  4. Public Buy-Signal / RFP Inbox      ─┤        ├─► Senses (Exa, GitHub, Jean Panels, Custom MCPs)
  5. Forkable `company.yaml` Templates  ─┘        ├─► Intent Grader ("Fit != Intent", URL-verified A/B/C)
                                                  ├─► Agent Org Chart (`reports_to`, USD caps, BYO webhooks)
                                                  ├─► Morning Swipe Gate (left-swipe trains taste memory)
                                                  └─► Hands & Public Surfaces:
                                                        ├─ /briefs/:token  (4-slide cited "Free Work")
                                                        ├─ /app/:slug      (interactive MVP prototype)
                                                        ├─ /book/:slug     (native Calendar / Meet slots)
                                                        ├─ /pay/:token     (HMAC Stripe Checkout & Connect)
                                                        └─ Outbound Email / Safe Contact Forms / Social
```

### Core Systems Invariants

1. **Idempotent Effects Ledger (`src/effects.ts`).** Every state-changing call to the outside world (sending an email, creating a calendar event, provisioning a Stripe Connect sub-account or Payment Link, creating a GitHub repo, writing Cloudflare DNS records) is recorded in `effects` under a deterministic idempotency key *before* execution. If a worker crashes mid-flight on a non-repeatable call (`repeatable: false`), CompanyOS marks the effect **`uncertain`**, halts that company, and surfaces what to verify—never guessing and never double-sending or double-charging.
2. **Strict Fence Around Synthetic Evidence (`src/studies.ts`).** You can pressure-test offers against synthetic personas and **Jean** digital twins (`JEAN_API_KEY`) for cents before going live, or run recruited human studies. Synthetic responses are labeled synthetic everywhere in the schema and UI and are **mathematically excluded** from `signal_score`, Wilson lower-bound pull metrics, and takeoff verdicts.
3. **"Fit Is Not Intent" & Preemptive Free Work (`src/os/population.ts`, `src/os/free-work.ts`, `src/os/gtm.ts`).**
   - In the Population-Backwards funnel, Stage 1 triages candidate bottlenecks cheaply; Stage 2 fetches live public pages via Exa; code strips any model-claimed needle whose URL was not actually fetched.
   - Cold openers are linted to <= 65 words with zero filler hedges, chosen across opening styles via Beta-Bernoulli Thompson sampling, and paired with a cited 4-slide executive teardown (`/briefs/:token`) whose human view promotes the contact in the CRM Warm Graph (`cold -> gifted -> warm -> call_booked -> customer`).
   - Contact-form discovery parses `robots.txt` and page Terms first, and immediately marks any reCAPTCHA / hCaptcha / Turnstile page `captcha_blocked`—never attempting to solve or bypass anti-bot challenges.
4. **Domain Isolation & Cross-Repo Relationship Shield (`src/senders.ts`, `src/os/gtm.ts`).** `PIVOT_SEND_MODE=dry_run` is the default. In live mode, each active company sends from its own warmed mailbox on an isolated domain so one experiment cannot burn another's reputation, while `isGloballySuppressed` checks workspace suppressions, CRM `do_not_contact` flags, and local relationship shields.
5. **Two-Stage Company Formation (`src/os/stack-apis.ts`).**
   - **Day 0–7 (Validation, \$0 legal overhead):** Programmatically spin up an isolated **Stripe Connect Express** merchant sub-account (`POST /v1/accounts` + `account_links`) and hosted Payment Link (`POST /v1/products` -> `/v1/prices` -> `/v1/payment_links`) via API.
   - **Post-Pull (Graduation):** Once booked calls or paid pilots clear the bar, generate a Delaware C-Corp or LLC Formation Packet (cleared legal name options, NAICS, IRS Form SS-4 preview, 83(b) checklist) and queue a structured **Computer-Use browser trajectory** for **Stripe Atlas**, **Firstbase**, or **Clerky** that pre-fills the application and hard-stops at the officer KYC and signature screen, alongside programmatic GitHub repo creation, Porkbun registrar checks, Cloudflare DNS automation, and a standalone Dockerized export.
6. **Train-by-Doing Apprentices, Peer `@agent` Bus & Zero-Secret Tool Forge (`src/os/runtime-primitives.ts`).**
   - **Apprentice Onboarding (`daily -> weekly -> monthly`):** Paste a raw Claude Computer-Use or chat session where you coached a workflow; CompanyOS distills `Objective`, `Groove Steps`, `Do Rules`, and `Never-Do Rules` into a specialist agent starting on daily check-in (`approval_required`). Clean runs graduate it to `weekly` (5 clean runs) and `monthly` (20 clean runs); repeated errors or blocks auto-demote it one rung.
   - **Peer-to-Peer `@agent` Mailbox:** Specialist seats own a single account surface (`@linkedin`, `@x`, `@instagram`, `@outbound`) so browser/API sessions never collide; teammates coordinate via `company_agent_messages` injected into each agent's prompt.
   - **Zero-Secret Runtime Tool Forge:** Agents can create, self-test, and execute new ES-module tools (`data/forged/<companyId>/<tool>.mjs`) inside an isolated child Node process with a scrubbed environment (zero API keys, database URLs, or dashboard tokens).
   - **Signed Phone / SMS Operator Line:** Optional Twilio webhooks (`POST /webhooks/twilio/sms` and `/webhooks/twilio/voice`) with constant-time `X-Twilio-Signature` HMAC-SHA1, caller allowlist, and mandatory `PHONE_PIN` DTMF check let you call or text your portfolio to hear booked calls or approve the top swipe card.

---

## Run From Your Phone + Claude MCP & Computer Use

CompanyOS is built to be operated in 5 minutes from a phone or driven by an external agent over MCP:

```sh
# Bind for LAN / Tailscale with token auth & print your phone links
companyos up --remote --daemon
companyos mobile

# Auto-register `companyos mcp` in Claude Desktop & Cursor
companyos mcp-install
```

- **Installable Mobile PWA (`/#/studio` & `/#/review`) + Signed 2-Step Swipe Link (`/os/review`):** Swipe right to approve; swipe left with a 3-word skip reason (e.g., *"frame around SLA, not headcount"*) that writes directly into `company_memories` so future drafts obey your correction. `GET /os/review` only previews (safe against email/Slack link scanners); `POST` commits the decision.
- **Above-the-Line Notification Discipline:** Instant alerts fire *only* when a call lands on your calendar, a real prospect replies positively, a Stripe payment settles, or an uncertain effect trips. Everything else rolls into one **08:45 America/Chicago** daily digest (`companyos digest`).
- **Built-in JSON-RPC 2.0 MCP Server (`companyos mcp` stdio & `POST /api/os/mcp`) + MIT NANDA Discovery (`/.well-known/agent-facts.json`):** Connect Claude Desktop, Claude Mobile, Cursor, or a Computer-Use agent to create companies, hunt populations, run custom agents, provision Stripe/DNS/GitHub APIs, and execute supervised browser handoffs.

---

## Forkable Open-Source Companies (`company.yaml`)

Just as Git made code forkable, `company.yaml` captures an entire Mini-Company's operational genome (`NORTH_STAR.md`, `STYLE.md`, agent org chart with reporting lines and budgets, required connectors, and visual canvas topology) with **zero PII and zero secrets**.

Three starter templates ship in [`examples/`](examples/):

- [`examples/ai-native-rebuild`](examples/ai-native-rebuild/company.yaml) — **AI-Native Enterprise Rebuild Studio** (audits human-heavy mid-market coordination bottlenecks into 4-slide rebuild briefs and books COO architecture calls).
- [`examples/chicago-smb-automation`](examples/chicago-smb-automation/company.yaml) — **Chicago SMB Dispatch & Intake Automation** (works backwards from local multi-location operators losing jobs to slow quote/dispatch turnaround).
- [`examples/oss-cloud-commercializer`](examples/oss-cloud-commercializer/company.yaml) — **Open-Source -> Managed Cloud Commercializer** (turns fast-growing permissive `MIT`/`Apache-2.0` repos with self-hosting friction into managed cloud + SLA offerings, with strict upstream attribution).

```sh
# Fork and localize for any city or vertical (always resets autonomy to human-review mode)
companyos fork chicago-smb-automation --localize "Austin, TX Commercial HVAC"

# Export any company you build as a standalone, git-ready, Dockerized repo (zero PII)
companyos pivot company export <company-slug>
```

Every exported company includes `company.yaml`, `NORTH_STAR.md`, `STYLE.md`, `agents/*.md`, `gtm-client.yaml`, `product/server.mjs`, `Dockerfile`, and `docker-compose.yml` so it runs standalone on any VPS, Fly.io, or Railway node.

---

## Python SDK

Installing the package (`pip install .`) also exposes a zero-dependency Python client:

```python
from companyos import CompanyOS

client = CompanyOS()  # defaults to http://127.0.0.1:4747

# 1. Decompose an unstructured founder note into distinct Mini-Companies
spawned = client.brain_dump("""
We should build an automated carrier check-call & POD reconciliation back-office
for 50-seat freight brokerages, and separately test after-hours emergency intake
for commercial HVAC contractors in Chicago.
""", max_companies=2)

company_id = spawned["companies"][0]["testId"]

# 2. Reshape the company's org chart or voice in plain English
client.architect(company_id, "Add a LinkedIn teardown agent under Chief of Staff with a $2 budget")

# 3. Generate a cited 4-slide Free-Work brief & interactive MVP prototype
brief = client.free_work(company_id, "Midwest Freight Group", target_person="VP Operations")
mvp = client.build_product(company_id, tier="interactive_demo")

# 4. Read the 08:45 executive scoreboard
print(client.digest()["markdown"])
```

---

## Multi-Model & Local Air-Gapped Inference

Each Mini-Company chooses its own model provider (`company_blueprints.model_provider`):

| Provider | Environment Variable | Example Models |
| --- | --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-opus-5-5`, `claude-haiku-5-5` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4.1`, `o3` |
| Google Gemini | `GEMINI_API_KEY` | `gemini-2.5-pro`, `gemini-2.5-flash` |
| Local / OpenAI-Compatible | `OPENAI_COMPATIBLE_BASE_URL` / `OLLAMA_BASE_URL` | `ollama:qwen2.5-coder:32b`, `ollama:llama3.3`, vLLM |

Custom per-company base URLs are isolated from cloud credentials (`OPENAI_API_KEY` is never forwarded to custom `openai_compatible` hosts) and guarded against link-local/metadata SSRF.

---

## Process Architecture & CLI Reference

For production deployments against PostgreSQL (`DATABASE_URL=postgres://...`), the runtime splits into three stateless process roles (`pivot serve` / `companyos up` runs all three in one process for single-node use):

| Process | Role | Default Port |
| --- | --- | --- |
| `pivot api` | Private dashboard (`#/studio`, `#/companies`, `#/tests`), `/api/*`, `/api/os/*`, `/metrics`. | `PORT` (`4747`) |
| `pivot public` | Public edge: landing pages, `/app/:slug`, `/briefs/:token`, `/book/:slug`, `/pay/:token`, `/os/review`, `/.well-known/agent-facts.json`, and signed webhooks. Exposes no `/api` or dashboard. | `PUBLIC_PORT` (`4748`) |
| `pivot worker` | Lease-fenced Postgres `FOR UPDATE SKIP LOCKED` queue worker for research, panels, sourcing, outreach, and signal grading. Scale horizontally. | none |

### `companyos` Commands

```sh
companyos setup [--yes] [--local-ai] [--remote] [--install-mcp]
companyos up [--docker] [--local-ai] [--daemon] [--remote] [--port 4747]
companyos down [--docker]
companyos doctor                           # Verify runtime, keys, UI build & LAN/Tailscale IPs
companyos mobile                           # Print phone PWA, signed /os/review & remote MCP URLs
companyos mcp                              # Start JSON-RPC 2.0 MCP server over stdio
companyos mcp-install                      # Register MCP server in Claude Desktop & Cursor
companyos templates                        # List forkable open-source companies in examples/
companyos fork <template> [--localize ..]  # Fork an open-source company in safe review mode
companyos dump "<text|@file>" [--max N]    # Decompose a messy brain dump into 1..N companies
companyos hunt "<population>" [--geo ..]   # Run the 2-stage Population-Backwards needle funnel
companyos digest                           # Print the 08:45 multi-company executive digest
companyos pivot <command...>               # Pass through to any underlying `pivot` command
```

### `pivot` Subcommands (`companyos pivot ...` or `npm run pivot -- ...`)

| Command | Description |
| --- | --- |
| `company create "<idea>" [--name ..] [--model ..]` | Create a Mini-Company with org chart, connectors, and visual canvas. |
| `company architect <id> "<instruction>"` | Modify agents, reporting lines, North Star, or voice in plain English. |
| `company build <id> [--tier ..]` | Build the interactive `/app/:slug` prototype and standalone Docker bundle. |
| `company free-work <id> "<Target Org>"` | Generate a cited 4-slide `/briefs/:token` executive brief. |
| `company export <id> [--out dir]` | Export a zero-PII Dockerized open-source company repository. |
| `new "<idea>"` / `check "<idea>"` / `report <id>` | Run a full market test or a cents-only desk check (research + hypothesis + fenced synthetic panel). |
| `discover "<who>"` / `repos` / `repo start <owner/name>` | Run discovery outreach or commercialize a permissive GitHub repository. |
| `approvals` / `approve <id>` / `reject <id>` | Inspect full outbound batches and approve or reject with feedback. |
| `effects [--uncertain]` / `resolve <key> done\|failed` | Audit external side effects and settle any uncertain network outcomes. |
| `stop "<reason>"` / `start` | Global emergency kill switch across all workers and active campaigns. |
| `suppress <email>` / `forget <email>` | Cross-company suppression and GDPR erasure. |

---

## Development & Verification

The test suite runs completely offline (`PIVOT_ENV=test`) against isolated in-memory PGlite instances per test file, never reads `.env`, and refuses live network or LLM calls:

```sh
npm run typecheck            # Strict TypeScript check (server & CompanyOS)
npm run web:build            # Strict TypeScript check + Vite production bundle (web/dist)
npm test                     # Offline deterministic integration & unit test suite
python3 -m unittest discover -s tests_python   # Python bootstrap, wheel & SDK tests
```

- Engineering invariants & contributor rules: [CLAUDE.md](CLAUDE.md) & [CONTRIBUTING.md](CONTRIBUTING.md)
- Deeper design & operations docs: [VISION.md](VISION.md), [NORTH_STAR.md](NORTH_STAR.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/PATHS.md](docs/PATHS.md), [docs/RUNBOOK.md](docs/RUNBOOK.md)
- License: [MIT](LICENSE)

---

## Star History

<a href="https://www.star-history.com/#jonathan-politzki/company-in-a-box&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=jonathan-politzki/company-in-a-box&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=jonathan-politzki/company-in-a-box&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=jonathan-politzki/company-in-a-box&type=Date" />
 </picture>
</a>
