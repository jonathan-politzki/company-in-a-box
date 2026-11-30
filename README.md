# Pivot

Pivot is an autonomous market tester. You drop in business ideas, one or a thousand. For each one it researches the space, writes a hypothesis with a kill criterion, and scores it from the desk. The best-scoring ideas are taken to market: a landing page, real prospects, several outreach pitches. Nothing is emailed until a person approves the batch. Pivot then reads replies, clicks and sign-ups, and keeps, sharpens, pivots or kills the hypothesis. A test whose real responses cross the bar has **taken off**, and that is what you are told about.

An idea of your own is one of four ways in. A **desk check** stops after research, a hypothesis, a synthetic panel and a score: it costs cents, sends nothing, and gives you a report to read. A **discovery** test starts with no idea: it asks a kind of person what their problems are, and what they name comes back as ideas. And an **open-source project** people already use can be taken to market as its own company. All four are in [docs/PATHS.md](docs/PATHS.md).

Why it exists is in [VISION.md](VISION.md). How it is built is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Running it in production is in [docs/RUNBOOK.md](docs/RUNBOOK.md).

## Quick start (one machine, nothing to install but Node)

Needs Node 22.5 or newer.

```sh
npm install
npm --prefix web install   # the dashboard's own dependencies
npm run keys               # fills the API keys in .env from your other repos (or copy .env.example to .env)
npm run web:build          # builds the dashboard into web/dist
npm run serve              # everything in one process
```

Open http://127.0.0.1:4747.

With no `DATABASE_URL`, Pivot uses an embedded Postgres stored under `data/`. It is the same SQL as a real server, but only one process can open it. So while `npm run serve` is running, use the dashboard; a second `pivot` command will tell you the database is held rather than open it. To run commands and processes side by side, use Postgres (next section).

`serve` refuses to start if its configuration is wrong (a worker needs `ANTHROPIC_API_KEY`, for example) and says which variable to fix.

## The processes

Pivot is three kinds of process sharing one Postgres database. Nothing else is shared, so you can run as many of each as you need.

| Command | What it is | Listens on |
| --- | --- | --- |
| `pivot api` | The dashboard and its API. Never reachable by strangers. | `PORT` (4747) |
| `pivot public` | The public edge: landing pages, sign-up, tracked links, provider webhooks. The only part strangers reach. No `/api`, no dashboard. | `PUBLIC_PORT` (4748) |
| `pivot worker` | Runs the stages of every test from the job queue. Add workers to go faster. | nothing |
| `pivot serve` | All three in one process, for local use. | `PORT` |
| `pivot migrate` | Connects, applies migrations, exits. | nothing |

Against Postgres:

```sh
export DATABASE_URL=postgres://user:password@host:5432/pivot
npm run migrate          # safe to run from several processes at once
npm run api              # in one terminal
npm run public           # in another
npm run worker           # and as many of these as you like
```

Each process connects to the database first, then checks its configuration, and exits with a plain message if either is wrong. Each handles `SIGTERM` and `SIGINT` the same way: stop taking new work, let the worker finish or release what it holds, close the server, close the database, exit 0. A second signal exits at once. `HOST` sets the address to listen on (default `127.0.0.1`; `PUBLIC_HOST` overrides it for the public edge).

For containers, see the [Dockerfile](Dockerfile) and [docker-compose.yml](docker-compose.yml). Deploying, scaling, backups and what to do when something breaks are in [docs/RUNBOOK.md](docs/RUNBOOK.md).

### Health and metrics

- `GET /healthz`: the process is up. No database. On the API and on the public edge.
- `GET /readyz`: the database is reachable and fully migrated; `503` otherwise.
- `GET /metrics` (API only): Prometheus text. Queue depth, due, running, dead, age of the oldest due job; tests by status and stage; open circuit breakers; outside actions by status, with unknown outcomes called out; sends today against the cap; whether sending is stopped; spend today and in total; model calls and cost. It follows the same access rule as `/api`.

## Commands

Run as `npm run pivot -- <command>` or `./bin/pivot <command>`. `<test>` is a test's id or slug.

| Command | What it does |
| --- | --- |
| `new "<idea>" [--budget N]` | Start a test. Its first stage is queued. |
| `check "<idea>" [--budget N]` | A desk check only: research, hypothesis, synthetic panel, score. Costs cents and sends nothing. It queues the work: **a worker must be running**. |
| `report <test>` | The desk report in plain text: the desk verdict and reasons, competitors with sources, the buyer, the synthetic panel (fenced off and marked synthetic), and what a real test would have to show. |
| `promote <test>` | Send a finished desk check on to the market. Nothing is sent until you approve a batch. |
| `discover "<who to ask>" [--budget N]` | A discovery test: ask a kind of person what their problems are. |
| `ideas [--source discovery\|repo] [--status ..]`, `idea start <id> [--desk]`, `idea dismiss <id>` | Ideas that came from the market, with the evidence; start a test from one (`--desk` for a desk check), or dismiss it. |
| `repos [--sort growth\|gap\|stars] [--license ..] [--min-stars N]`, `repos index` | The index of open-source projects with growth, licence class and go-to-market gap; queue a refresh of it. |
| `repo add <owner/name\|url>`, `repo start <owner/name> [--desk] [--license-reviewed]`, `repo dismiss <owner/name>` | Add one project (reads GitHub); take a project to market as a test; take one out of the index. A project with no licence cannot be started; a restricted one needs `--license-reviewed`. |
| `sender show`, `sender set --name .. --role .. [--company ..] --fact ".." [--fact ..]` | Who outreach is written as. Facts are your own true statements; outreach repeats them as written and adds nothing. |
| `import <file> [--budget N] [--desk]` | Start a test for every line of a file (one idea per line; blank lines, `#` comments and repeats are skipped). `--desk` makes each a desk check. |
| `list [--needs] [--takeoff] [--status S] [--stage S] [--kind K] [--q text] [--sort S] [--page N]` | The scoreboard: takeoffs first, then what waits on you (including finished desk checks), then by signal and desk score. |
| `status <test>` | One test: scores, the signal in words, what it is waiting for, hypothesis, numbers per variant, recent runs. |
| `run <test>` | Queue the test's next stage to run now. It does not run the stage itself: **a worker must be running**. |
| `pause <test> [reason]`, `resume <test> [--add-budget N]` | Stop a test, and start it again. |
| `conclude <test> <pull\|no_pull\|inconclusive> "<reason>"` | End a test with your verdict. Anything waiting to be sent is cancelled. |
| `approvals`, `approve <id> [--note ..]`, `reject <id> [--note ..]` | What waits for your decision, with every email in full, and your decision. |
| `learnings` | What Pivot has learned across tests, with the evidence. |
| `effects [--uncertain] [--test <test>]` | The ledger of everything Pivot did outside. |
| `resolve <key> done\|failed [--response <json>]` | Settle an action whose outcome was unknown, after checking the provider. Then resume the test. |
| `queue` | Waiting, running and dead jobs. |
| `breakers`, `breaker reset <provider>` | Circuit breakers per provider, and closing one after fixing the cause. |
| `stop "<reason>"`, `start` | Stop all sending everywhere and pause running campaigns; allow sending again. |
| `playbook list`, `playbook history <name>`, `playbook rollback <name> [--to <version-id>]` | The prompt for each stage, its versions, and going back. |
| `suppress <email> [--reason ..]` | Never contact this address again. |
| `forget <email>` | Never contact it again, and remove what Pivot holds about that person. Prints counts only. |
| `graduate <test> [--out dir]` | Export a test as a company workspace (a folder). Only writes files. |
| `domain add\|activate\|list\|remove` | Attach a custom domain to a test's page. Adding records it as pending; activating is a separate step. |
| `token create <label> [--workspace ws_id]`, `token list`, `token revoke <id>` | API tokens for a workspace. |

Most commands take `--workspace ws_id` (default `ws_default`).

## How Pivot is kept from making mistakes

Sending to a stranger is the one thing that cannot be taken back. Five separate things stand in front of it, on every path.

**Dry run is the default.** With `PIVOT_SEND_MODE=dry_run`, approving a batch records the emails as a dry run and no sending service is called. The dashboard says which mode you are in on every page and again next to the approve button, which reads "Approve dry run" or "Approve and send N real emails" (with a second confirmation).

**Approval.** When outreach is drafted the test stops at "waiting for your approval". The Approvals page and `pivot approvals` show every email exactly as it would go out: recipient, subject, full body, variant, and the page it links to. Reject, and the held emails are cancelled and the test pauses; resuming redrafts with your note. Pivot also asks here before changing one of its own playbooks, with the reason and a before and after. The send stage checks every guard again on every message at send time: opt-out line and postal address present, business addresses only, nobody contacted twice in 90 days, the never-contact list, the daily cap.

**The effects ledger.** Every action on the outside world is written to a ledger under a key that names it, before it happens. A retry with the same key returns the recorded result and does nothing, so a crash or a restart cannot email someone twice or buy the same data twice. If the outcome of an action that must not be repeated is unknown (a timeout, a worker that died mid-call), Pivot does not guess: it marks the action **uncertain**, stops that test, and shows it under "Needs you" with what to check at the provider. You record what you found (`pivot resolve`, or the control in the dashboard) and then resume the test.

**The stop switch.** `pivot stop "<reason>"`, or "Stop all sending" in the System view, stops every send stage on every worker at once and pauses the campaigns already running at the sending provider. A banner says so on every view until you allow sending again. Tests paused by the stop are resumed by hand, one by one, on purpose.

**Honest outreach.** An email says about its sender only what is in the sender profile (the System view, or `pivot sender set`): facts you entered, as you wrote them. A test that sells an open-source project never implies it speaks for the project. And what the synthetic panel said is never counted as a reply, a signal or a verdict; it is marked synthetic wherever it appears.

**Limits.** `PIVOT_DAILY_SEND_CAP` emails a day across all tests, `PIVOT_BATCH_SIZE` per batch, a dollar budget per test, `PIVOT_MAX_CYCLES` cycles before a test ends as inconclusive, and `PIVOT_MAX_IN_MARKET` tests in the market at once. Bounces above 5% or two stop requests pause a test. A provider that fails three times in ten minutes is not called for five (a circuit breaker, shared by all workers).

## Before real sending

Set all of these. A worker refuses to start in live mode without them, and the status panel in the dashboard (top right) lists any that are missing, by name only.

```sh
PIVOT_SEND_MODE=instantly
INSTANTLY_API_KEY=...
PIVOT_PROTECTED_DOMAINS=yourcompany.com       # your own domains: never send cold email from them
OUTBOUND_POSTAL_ADDRESS=...                    # goes in the footer of every email
SENDER_NAME=...                                # a real person signs the email
PUBLIC_BASE_URL=https://pages.yourdomain.com   # where strangers reach `pivot public`; email links point here
PIVOT_WEBHOOK_SECRET=...                       # see below
```

**One mailbox per test.** Each test sends from its own mailbox on a domain no other active test uses, so one idea's bounces cannot hurt another or your own email. Add and warm mailboxes in Instantly, then `pivot senders sync`; Pivot gives each test one (`pivot senders`, or Sending mailboxes in System). There is no shared fallback unless you set `PIVOT_SHARED_SENDER=allow` with `INSTANTLY_SENDING_ACCOUNT`.

**Replies, bounces and unsubscribes by webhook.** The public edge accepts them at `POST /webhooks/instantly`, enabled by setting `PIVOT_WEBHOOK_SECRET`; point Instantly's webhook at `PUBLIC_BASE_URL/webhooks/instantly` with that secret. Without it they are only picked up by polling, so an unsubscribe takes longer to be honoured.

Behind a TLS proxy, set `PIVOT_TRUST_PROXY=1` on the public edge (and only then), so rate limits and custom domains see the real client and host. `PIVOT_SLACK_WEBHOOK_URL` sends takeoffs, stopped tests, pending approvals and unknown outcomes to Slack.

## Who can reach what

- **The public edge** is public by design, and can only write page events and inbound messages.
- **The API and dashboard** are not. Three ways in:
  - With no `PIVOT_DASHBOARD_TOKEN`: only direct requests from this machine, addressed to localhost. Anything relayed by a proxy or tunnel is refused.
  - `PIVOT_DASHBOARD_TOKEN`: the owner. Sent as `Authorization: Bearer <token>`; the dashboard asks once and keeps it in that browser. The owner also operates what every workspace shares: the queue, circuit breakers, playbooks, the stop switch, `/metrics`.
  - **A workspace API token** (`pivot token create <label> --workspace ws_acme`): printed once, stored only as a sha256. A request with it sees and changes only that workspace's tests, approvals, learnings, contacts and ledger. A test id from another workspace is a 404. It cannot touch anything shared.
- A request addressed to a test's own custom domain is answered by the public edge alone, on any process: never `/api`, `/metrics` or the dashboard.

## Taking a test further

`pivot graduate <test>` (or "Graduate" on the test's page) writes the test out as a folder that can become its own repo: the brief, the customer profile, the research with sources, the landing page as a site, the outreach, and contacts in a git-ignored `private/` folder. `pivot domain add` then `pivot domain activate` serve the test's page on a domain of its own, once its DNS points at the public edge. Buying the domain and creating its mailbox are yours to do.

## Development

```sh
npm test                     # in-memory Postgres per test file; never reads .env; never calls a real service
npm run typecheck
npm --prefix web run dev     # dashboard on :5173 with /api proxied to the server on PORT
```

- Layout and rules for changing the code: [CLAUDE.md](CLAUDE.md).
- The design, and what is not built yet: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- The schema: `migrations/*.sql`, applied in order at startup. Never edit an applied migration; add a new one.

Runtime data, including contacts and replies, lives in `data/` and graduated companies in `companies/`. Both hold personal data and are git-ignored.
