<p align="center">
  <img src="docs/assets/logo.svg" alt="Company in a Box" width="72">
</p>

<h1 align="center">Company in a Box</h1>

<div align="center">

**Spawn 100 companies. Keep the ones that sell.**<br>
Research, outreach, booking and checkout, run for you.

[![license](https://img.shields.io/badge/license-MIT-4c1?style=flat-square)](./LICENSE)
[![python](https://img.shields.io/badge/python-3.9%2B-3178c6?style=flat-square)](./pyproject.toml)
[![docker](https://img.shields.io/badge/docker-ready-2496ed?style=flat-square)](./docker-compose.yml)
[![mcp](https://img.shields.io/badge/MCP-native-6b46c1?style=flat-square)](./docs/REFERENCE.md)

[Website](https://companyos-lyart.vercel.app) · [Quickstart](#quickstart) · [What's in the box](#whats-in-the-box) · [How it works](#how-it-works) · [Fork a company](#fork-an-open-source-company) · [Docs](#going-deeper)

</div>

<p align="center">
  <img src="docs/assets/experiments.png" alt="Company in a Box dashboard running autonomous mini-companies in parallel" width="100%">
</p>

Every new company idea requires the same slow ramp: figure out who buys, find them, build a page and prototype, write outreach, set up a calendar link and Stripe checkout, and wait weeks to see if anyone cares. Because the ramp is expensive, founders test one idea a year instead of a hundred a week.

**Company in a Box turns a company into a disposable, forkable runtime.** Drop in a messy 5,000-word brain dump, a file of 100 ideas, a target population to work backwards from, or an under-sold open-source repo. Company in a Box spins up an autonomous mini-company for each one—with its own agent org chart, product prototype, booking link, checkout, and outbound engine—runs them in parallel, kills the 98 that don't get real pull, and wakes you up when calls land on your calendar or Stripe payments clear.

## Quickstart

Needs Python 3.9+ and any model key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`)—or a local [Ollama](https://ollama.com) instance for \$0 local inference. Portable Node 22 is auto-installed if missing.

```sh
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY / GEMINI_API_KEY; omit for local Ollama
pip install git+https://github.com/jonathan-politzki/company-in-a-box.git
companyos up --auto
```

`companyos up --auto` writes `.env`, initializes embedded Postgres, builds the Studio UI, and opens `http://127.0.0.1:4747`. Now let it rip:

```sh
# Decompose a long sloppy brain dump into multiple autonomous mini-companies
companyos dump "1) AI back-office rebuild for 50-seat freight brokerages; 2) After-hours emergency dispatch for Chicago commercial HVAC contractors"

# Or spawn 100 throwaway companies from a list (one idea per line)
companyos spawn ideas.txt --budget 5

# Or work backwards from a population to find verified public bottlenecks
companyos hunt "Multi-location commercial HVAC & property managers" --geo "Chicago, IL"
```

Or paste this into **Claude Code**, **Codex**, or **Cursor**:

```text
Set up https://github.com/jonathan-politzki/company-in-a-box on this computer and wire its MCP server
```

<details>
<summary>Run with Docker instead (any VPS, Mac mini, or cloud VM)</summary>

```sh
git clone https://github.com/jonathan-politzki/company-in-a-box.git
cd company-in-a-box
cp .env.example .env   # add your model key
docker compose up -d --build

# 100% local AI (Ollama):     docker compose --profile local-ai up -d --build
# Automatic HTTPS (Caddy):    PUBLIC_DOMAIN=box.yourdomain.com docker compose --profile tls up -d --build
```

</details>

## What's in the box

- **Drag-and-Drop Mini-Company Studio (`#/`):** Wire `Senses -> Signal Grader -> Custom Agent Org Chart -> Hands` visually or reshape the whole company by talking in plain English.
- **Autonomous Execution (`--auto` or optional Swipe mode):** Run throwaway companies completely hands-off within a per-company USD budget, or switch any company to `review` mode to steer drafts from your phone in 5 minutes a morning (`/os/review` PWA + signed Twilio SMS/Voice line).
- **Preemptive Free Work & Interactive Prototypes:** Generates cited 4-slide executive teardowns (`/briefs/:token`) and clickable product prototypes (`/app/:slug`) + standalone Dockerized app servers before ever asking for a call.
- **Calendar & Revenue First:** Self-hosted timezone-exact booking (`/book/:slug` + Google Meet), programmatic **Stripe Connect** sub-accounts & hosted Payment Links (`/pay/:token`), and pre-filled **Delaware C-Corp / LLC** formation packets (Stripe Atlas / Firstbase Computer-Use handoff) once a company hits real pull.
- **Train-by-Doing Apprentices, `@agent` Bus & Tool Forge:** Paste a coaching/Computer-Use session transcript to spin up a specialist role (`daily -> weekly -> monthly` cadence), let channel specialists (`@linkedin`, `@x`, `@instagram`, `@outbound`) message each other peer-to-peer without colliding on accounts, and let agents forge and self-test new ES-module tools in isolated zero-secret subprocesses.
- **Built-in MCP Server & Python SDK:** Run `companyos mcp-install` so Claude Desktop, Claude Mobile, or Cursor can launch, steer, and scale your entire portfolio—or script it directly with `from companyos import CompanyOS`.

## How it works

<p align="center">
  <img src="docs/assets/company-in-a-box.svg" alt="The company in a box: an idea, a list of ideas, a population or an open-source repo goes in with a goal and a budget; one company that is already running (a swappable brain, memory, a nervous system and hands) works on it; replies, booked calls, payments and a verdict come back, and what converted goes back into memory" width="100%">
</p>

<p align="center">
  <img src="docs/assets/idea-funnel.svg" alt="From 1,000 ideas to the few with real pull: a synthetic panel in minutes, then real interviews in about a day, then a full market test over days to weeks; what real people did grades the synthetic panel" width="100%">
</p>

```mermaid
flowchart LR
  A["1 idea, 100 ideas,<br/>a population, or a repo"] --> B["Research, offer,<br/>prototype & 4-slide brief"]
  B --> C["Outreach &<br/>safe web forms"]
  C --> D["Replies, booked calls<br/>& Stripe payments"]
  D --> E["Kill losers /<br/>scale winners"]
  D -. what converted .-> B
```

One runtime, one Postgres database (embedded PGlite locally; Postgres 16+ with `pgvector` in production), and a lease-fenced job queue. Every external side effect is recorded in an idempotent `effects` ledger before execution so crashes never double-send or double-charge, synthetic panels are strictly separated from real market pull, and each company stays isolated on its own budget cap and sending domain.

## Fork an open-source company

Every mini-company exports as a portable, zero-PII `company.yaml` + `Dockerfile` + `agents/*.md` repository. Three starter companies ship in [`examples/`](examples/):

- [`examples/ai-native-rebuild`](examples/ai-native-rebuild/company.yaml) — **AI-Native Enterprise Rebuild Studio**
- [`examples/chicago-smb-automation`](examples/chicago-smb-automation/company.yaml) — **Chicago SMB Dispatch & Intake Automation**
- [`examples/oss-cloud-commercializer`](examples/oss-cloud-commercializer/company.yaml) — **Open-Source -> Managed Cloud Commercializer**

```sh
companyos fork chicago-smb-automation --localize "Austin, TX Commercial HVAC"
```

## Going deeper

| Guide | Covers |
| --- | --- |
| [The Architecture of an Automated Company](https://companyos-lyart.vercel.app/architecture.html) | The technical write-up: why to build a company around agents, and the system this project is the open version of ([source](site/writeup/architecture.md)) |
| [`docs/NORTH_STAR.md`](docs/NORTH_STAR.md) | Core thesis and system invariants |
| [`docs/VISION.md`](docs/VISION.md) | Why disposable, forkable mini-companies matter |
| [`docs/PATHS.md`](docs/PATHS.md) | Every entry path (brain dump, population funnel, OSS repo, fork) |
| [`docs/REFERENCE.md`](docs/REFERENCE.md) | Full CLI, Python SDK, model providers, phone & MCP reference |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Database, queue, effects ledger & public edge internals |
| [`docs/DEPLOY.md`](docs/DEPLOY.md) | Single-VM Docker + Caddy, Railway, and Postgres deployment |
| [`CONTRIBUTING.md`](.github/CONTRIBUTING.md) | Contributing to Company in a Box or publishing `company.yaml` templates |

## License

[MIT](LICENSE)

---

## Star History

<a href="https://www.star-history.com/#jonathan-politzki/company-in-a-box&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=jonathan-politzki/company-in-a-box&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=jonathan-politzki/company-in-a-box&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=jonathan-politzki/company-in-a-box&type=Date" />
 </picture>
</a>
