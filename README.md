<p align="center">
  <img src="docs/assets/logo.svg" alt="CompanyOS" width="72">
</p>

<h1 align="center">CompanyOS</h1>

<div align="center">

**The company is already running. Drop in an idea.**<br>
Research, buyers, outreach and a scoreboard, set up once. Open source and self-hosted.

[![license](https://img.shields.io/badge/license-MIT-4c1?style=flat-square)](./LICENSE)
[![python](https://img.shields.io/badge/python-3.9%2B-3178c6?style=flat-square)](./pyproject.toml)
[![sending](https://img.shields.io/badge/sending-off%20by%20default-000?style=flat-square)](#safe-by-default)

[Website](https://companyos-lyart.vercel.app) · [Quickstart](#quickstart) · [What's in the box](#whats-in-the-box) · [How it works](#how-it-works) · [Safe by default](#safe-by-default) · [Docs](#going-deeper)

</div>

<p align="center">
  <img src="docs/assets/experiments.png" alt="The CompanyOS dashboard: one company stopped and waiting for the owner, with its budget, stage and results" width="100%">
</p>

Every new idea means the same exhausting ramp. Work out who the customer is, find them, write the pitch, set up outbound, then wait to learn whether anyone cares. Then do all of it again for the next idea, never knowing which one will work.

CompanyOS does the ramp once. Everything a new company needs to get in front of buyers is already set up and running: the research, the customer profile, the page, the people search, the outreach, the booking link, the checkout and the scoreboard. You drop an idea in. It builds and sells for that idea, you approve what goes out, and replies, booked calls and payments tell you whether it has legs.

That changes what one person can do. Instead of betting months on one idea, run ten small companies side by side, and in time a thousand, and put your attention on the ones that sell. More ideas get a fair test, and more people get to build a company.

## Quickstart

You need Python 3.9 or newer and one model key (Anthropic, OpenAI or Gemini), or a local [Ollama](https://ollama.com). Node is installed for you if it is missing.

```sh
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY / GEMINI_API_KEY; skip this if Ollama is running
pip install git+https://github.com/jonathan-politzki/company-in-a-box.git
companyos up
```

`companyos up` saves your key to a local `.env`, sets up a local database, builds the dashboard and opens it at `http://127.0.0.1:4747`. Then give it something to work on:

```sh
companyos dump "After-hours emergency intake for commercial HVAC contractors in Chicago"
```

Or let your coding agent do it. Paste this into Claude Code, Codex or Cursor:

```text
Set up https://github.com/jonathan-politzki/company-in-a-box on this computer
```

<details>
<summary>Docker instead</summary>

```sh
git clone https://github.com/jonathan-politzki/company-in-a-box.git
cd company-in-a-box
cp .env.example .env   # add your model key
docker compose up -d --build
```

</details>

## What's in the box

- **A research desk.** Reads the market, names the customer and writes the offer, with a source for every claim.
- **A builder.** Makes the landing page and a first clickable prototype for each idea.
- **A sales team.** Finds people who fit, and drafts outreach to them. Each company sends from its own identity.
- **A front office.** A booking page for calls and a checkout for payments, so interest can turn into something real.
- **A scoreboard.** Replies, booked calls and payments per company, and a go, reshape or kill verdict with its evidence.
- **A five-minute morning.** Everything that needs you waits in one review queue you can clear from your phone.
- **Many companies at once.** Each has its own budget and deadline. Fork one from [`examples/`](examples/), or export yours as a standalone repo.

Start from whatever you have: a long voice note, a group of people you want to serve, an open-source project worth selling, or a company someone else already wrote down.

## How it works

```mermaid
flowchart LR
  A["A rough note,<br/>a group of people,<br/>a repo or a template"] --> B["Research, offer,<br/>page, drafted outreach"]
  B --> C{"You approve<br/>each batch"}
  C --> D["Replies, booked calls,<br/>payments"]
  D --> E["Go, reshape<br/>or kill"]
  D -. what worked .-> B
```

One server, one Postgres database (embedded locally, your own Postgres in production) and a job queue. Each company moves through the same stages, and anything that touches the outside world is recorded first so a crash never sends or charges twice.

## Safe by default

- **Nothing is sent to a stranger without your approval.** A fresh install runs in `dry_run` and sends nothing at all.
- **Hard limits.** Each test has a spend cap (5 USD unless you change it) and a daily send cap, enforced in code.
- **No guessing after a crash.** If the outcome of a send or a charge is unknown, that company halts and asks you to check.
- **Real evidence only.** AI-simulated feedback is a cheap first filter, always labelled synthetic and never counted as demand.
- **Honest outreach.** It only says things about you that you told it are true, and it honors opt-outs across every company.
- **Your data stays with you.** It runs on your machine or your cloud, with your keys.

This is early software. Start in dry run and read the drafts before you turn sending on.

## Going deeper

| Guide | Covers |
| --- | --- |
| [`NORTH_STAR.md`](NORTH_STAR.md) | What this exists to do, and what must stay true |
| [`VISION.md`](VISION.md) | The why, in more words |
| [`docs/PATHS.md`](docs/PATHS.md) | The ways to start a company |
| [`docs/REFERENCE.md`](docs/REFERENCE.md) | Every command, the Python SDK, model providers, phone and MCP setup |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | How it works inside |
| [`docs/DEPLOY.md`](docs/DEPLOY.md) | Running it in production |
| [`docs/RUNBOOK.md`](docs/RUNBOOK.md) | Operating it day to day |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Working on the code |

## License

[MIT](LICENSE)
