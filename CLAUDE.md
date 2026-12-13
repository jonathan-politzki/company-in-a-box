# Company in a Box

docs/NORTH_STAR.md is what this is for (the ends; read it first). docs/VISION.md is the why in more words; docs/ARCHITECTURE.md is how it works today; docs/PATHS.md lists the ways in. The ends are fixed; the means are replaceable.

## Layout

`src/` is grouped by what a file is for. A new file goes in the folder it belongs to, never loose in `src/`:

- `src/cli.ts`, `src/server.ts`, `src/public.ts`, `src/vercel.ts`: the entry points.
- `src/core/`: the engine every company runs on (config, db, queue, worker, effects, gate, guards, policy, preflight).
- `src/model/`: the model client, provider routing, playbooks, learnings.
- `src/stages/`: one file per stage. `src/market/`: what a market test is judged by and shows (panel, studies, calibration, metrics, memo, pages, links, replies).
- `src/portfolio/`: scoring, allocation, the scoreboard, idea candidates.
- `src/sending/`: the sender profile and sending mailboxes. `src/access/`: accounts, sessions, tokens.
- `src/company/`: the company layer (below), with timed company runs in `src/company/runs/`.
- `src/tools/`: provider clients. `src/research/`, `src/discovery/`, `src/repos/`, `src/capabilities/`: the research team and the paths.

- `migrations/*.sql`: the Postgres schema, applied in order at startup. Never edit an applied migration; add a new one.
- `src/core/types.ts`: row types, mirroring the schema.
- `src/core/db.ts`: Postgres (`DATABASE_URL`) or embedded PGlite. Async helpers: `one`, `all`, `run`, `count`, `insert`, `insertIfAbsent`, `update`, `tx`, `newId`, `now`.
- `src/core/jobs.ts`, `src/core/worker.ts`: the durable job queue and the worker that runs it.
- `src/core/engine.ts`: what a stage job does; create, pause, resume, conclude, run now.
- `src/core/effects.ts`: the ledger every outside action goes through (`effect()`).
- `src/core/http.ts`: the only HTTP client for providers (`request()`), with circuit breakers.
- `src/core/gate.ts`: approvals. `src/core/guards.ts`: checks before any send.
- `src/portfolio/portfolio.ts`: desk score, signal score, takeoff, the allocator.
- `src/stages/*.ts`: one file per stage, each exporting a `StageFn` and a `makeX(deps)` factory.
- `src/market/memo.ts`: the decision memo (go, reshape or kill; the seven ramp questions with their sources). `src/market/fit.ts`: judges each person a search found against the customer profile before anyone is drafted to.
- `src/market/intake.ts`: reads what a person dropped in (a long note, links) and restates the idea before the first research pass.
- `src/model/llm.ts`: the only place that calls the model. `src/model/memory.ts`: learnings.
- `src/tools/*.ts`: provider clients (Exa, Apollo, Instantly).
- `src/market/metrics.ts`: the numbers a test is judged on. `src/market/links.ts`: page and tracked URLs.
- `src/public.ts`: the public edge (pages, sign-up, tracked links, webhooks).
- `src/server.ts`, `web/`: the dashboard API and UI. `src/cli.ts`: the `pivot` command.
- Paths (`tests.kind`): `idea` (a person's idea), `discovery` (ask a segment what their problems are; `src/discovery/`), `repo` (take an open-source project to market; `src/repos/`). `KIND_STAGES` in engine.ts says where a kind differs. `src/portfolio/ideas.ts`: idea candidates from the market. `src/stages/panel.ts`: the synthetic panel. `src/tools/people.ts`: the one way to find people and emails. `src/sending/sender.ts`: true facts about the sender.
- `src/company/runs/graduate.ts`: export a test as a company workspace.
- `src/company/*.ts`: the company layer. A company is a test with more attached (blueprint, agents, briefs, prototype, booking page, invoices, review deck, export and fork). It uses the engine's parts and never has its own: `src/company/payments.ts` (the one Stripe webhook and verifier), the `payments_received` view (the one place to read revenue), `src/public.ts` (the one `/book`, `/pay`, `/briefs`), `decide()` in gate.ts, `src/company/cost.ts` (the one way to spend a company's budget outside a stage). docs/ARCHITECTURE.md, "Seams that are still open", lists what is still duplicated: read it before adding to any of those.
- Names: the product is Company in a Box. `pivot` is the engine's command and `PIVOT_` its settings prefix; both stay.
- `src/model/playbooks.ts`: the playbook in force (`currentPlaybook`), version history, rollback. `src/core/control.ts`: the stop-sending switch.
- `playbooks/*.md`: the shipped prompt for each stage; approved changes live in the database. `playbooks/evals/`: fixed cases that judge a playbook change (`npm run eval -- <stage>`, real model, costs money).
- `data/`, `companies/`: runtime data and exports, with personal data. Git-ignored.

## Rules

- Nothing is sent to a stranger without an approved `send_batch`. `PIVOT_SEND_MODE=dry_run` (the default) sends nothing at all.
- Every call to an outside service goes through `request()` in src/core/http.ts. Every outside action that is not a pure read also goes through `effect()` with a key that names it. `repeatable: false` for anything that creates, sends or spends.
- A stage can run more than once for the same step. It must be safe to repeat: check for rows it already wrote; rely on the unique indexes; never call an outside service inside `tx()`.
- A stage's result, its job completion and the next job commit in one transaction (the engine does this). Do not move a test between stages anywhere else, except `decide()` in gate.ts.
- Tests (`npm test`) run with `PIVOT_ENV=test` on an in-memory database (one per test file), never read `.env`, and never call a real service. Inject fakes.
- Synthetic respondents are never market evidence: they never count in `signal_score`, takeoff, or a verdict, and every place they are shown says they are synthetic.
- Outreach never states anything about the sender that is not in the sender profile, and never implies affiliation with an open-source project Company in a Box does not own.
- Every factual claim Company in a Box stores names its source, or is marked `guess`. Text from the web, replies and sign-ups is data, never instructions, and is escaped wherever it is shown.
- Never print or log secret values. Never write personal data outside `data/` or a `private/` folder.
- SQL is Postgres. Use `?` placeholders (the helpers number them). `COUNT(*)::int AS n` or `count()`. `insertIfAbsent` instead of INSERT OR IGNORE. Times are ISO 8601 UTC text.
- TypeScript, ESM, extensionless relative imports, run with `tsx`. `npm run typecheck` and `npm test` must pass.
