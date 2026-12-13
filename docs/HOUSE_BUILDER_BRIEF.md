# Brief: Rebuild the Core of Company in a Box (Bitter-Lesson Architecture)

Written for a coding agent with no prior conversation context. You are one of three independent builders. Each builder builds their own version on their own branch so the owner can review all three and merge the best parts. Build your own view of what is best — do not copy another branch.

## What Company in a Box Is

An open-source, self-hosted **"company-in-a-box"** runtime (`https://github.com/jonathan-politzki/company-in-a-box`). One founder drops in a rough idea (or forks a `company.yaml`, or spawns 10–100 throwaway companies in parallel), and autonomous agents run the company end-to-end: research the market, build a real product artifact, find buyers, reach out, handle replies, book calls (`/book/:slug`), and collect Stripe payments (`/pay/:token`).

## What the Owner Wants (Bitter Lesson)

1. **Stage 1 — Maximize information inflow:** Every event a company sees goes into **one store, whole, with real identities** (all sent/received mail, call transcripts, calendar bookings, CRM, product events, payments, buying signals, web research, and every agent action + outcome). No rationed 8-excerpt slices.
2. **Stage 2 — Intelligence without breaking the bank:** A cheap/fast model reads **every new item** (nothing sampled) and writes concise factual notes when warranted. Instructions live in markdown files that a model reads and can rewrite when it measures what is actually working.
3. **Stage 3 — Agents with goals, tools, and resources:** Give agents **goals + open tools** (search/SQL over everything, full person/company timelines, web search, subagents, product building, outward actions) instead of hamstringing them into rigid multi-stage pipelines.
4. **Uproot what is ossified:** Do not build around legacy layers just because they exist. Currently the repo has three overlapping concepts (`tests` stage machine, `company_runs`, and `company_blueprints`/`company_agents`). Unify ownership around one authoritative company record.

## What Is Settled (Hard Rules)

- **Work on your own branch** (do not push directly to `main`). Commit by named paths after `git status`; never `git add -A`.
- **Keep the send gate & guardrails intact:** Outward emails/posts must pass through the existing suppression list, daily send caps, idempotent effects ledger, atomic company budget enforcement, and per-company `autonomy_mode` (`review` vs `earned` vs `auto`). Never invent a second email sender.
- **No secrets or real PII in git.** All tests must run offline with `PIVOT_ENV=test` and fake models (`npm run typecheck`, `npm test`, `npm run web:build`, `python3 -m unittest discover -s companyos/tests`).
- **Real evidence vs synthetic:** Synthetic panel scores are a cheap filter, always labelled synthetic, never counted as real demand. Any verified payment must protect a company from being killed as `no_pull`.
- **Prompt injection boundary:** Agents read untrusted text from strangers while holding tools. The send gate, read-only SQL scoping, and first-period approvals are what stand between stranger text and outward actions.
- **Keep it runnable on one server (`companyos up` / Docker / Cloud VM with Computer-Use):** Embedded PGlite locally, Postgres in production, zero required external SaaS beyond one model key, PLUS a cloud VM container setup (`Playwright` / Chromium seat worker + Caddy HTTPS) so agents can execute browser/computer-use tasks in the cloud when no API exists — while stopping cleanly at CAPTCHA or human-auth gates and logging every browser outcome back into the unified log.

## What to Hand Back

1. A pushed branch with passing tests (`npm run typecheck`, `npm test`, `npm run web:build`, Python tests) and real command output.
2. A one-page design doc stating: what is code vs what is instruction, and what it costs to add a new source or a new goal.
3. What you replaced, what you kept, and what legacy modules can be deleted once proven on live data.
4. What was verified on invented test data vs live model/provider calls.
