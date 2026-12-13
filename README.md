<p align="center">
  <img src="docs/assets/logo.svg" alt="CompanyOS" width="72">
</p>

<h1 align="center">CompanyOS</h1>

<div align="center">

**Test company ideas on real buyers, and run the ones that work from your phone.**<br>
Open source and self-hosted, with your own model keys.

[![license](https://img.shields.io/badge/license-MIT-4c1?style=flat-square)](./LICENSE)
[![python](https://img.shields.io/badge/python-3.9%2B-3178c6?style=flat-square)](./pyproject.toml)
[![sending](https://img.shields.io/badge/sending-off%20by%20default-000?style=flat-square)](#safe-by-default)

[Website](https://companyos-lyart.vercel.app) · [Quickstart](#quickstart) · [What it does](#what-it-does) · [How it works](#how-it-works) · [Safe by default](#safe-by-default) · [Docs](#going-deeper)

</div>

<p align="center">
  <img src="docs/assets/experiments.png" alt="The CompanyOS dashboard: one test stopped and waiting for the owner, with its budget, stage and results" width="100%">
</p>

Give CompanyOS a rough note about a business you might start. It turns each idea into a small company with a budget and a deadline, researches the market, writes the offer, builds a page and drafts outreach. You approve what goes out. Replies, booked calls and payments decide whether the idea lives.

Most "AI company" tools ask a model whether an idea is good and stop at a landing page. CompanyOS only keeps score on what real people do. AI-simulated feedback is a cheap first filter, always labelled synthetic and never counted as demand.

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

## What it does

- **Starts from whatever you have.** A long voice note, a group of people you want to serve, an open-source project worth selling, or a company template you fork from [`examples/`](examples/).
- **Does the desk work.** Researches the space, writes the offer and customer profile, builds a landing page and drafts outreach to people who fit.
- **Waits for you.** Every batch stops for approval. A few minutes each morning, from your phone, is the whole job.
- **Keeps score honestly.** Replies, booked calls and payments are the scoreboard. Each company gets a go, reshape or kill verdict with its sources.
- **Runs many at once.** Each company has its own budget, deadline and sending identity, so ten tests cost about as much attention as one.
- **Hands winners off.** Export any company as a standalone repo, or fork someone else's and run it with your own accounts.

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
