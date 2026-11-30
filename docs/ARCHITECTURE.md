# Pivot: systems design

Read VISION.md for why. This document is how. The four ways a test can start
are described for a person in [PATHS.md](PATHS.md).

## What the system has to do

Run many market tests at once, each a long-lived process that spends money and
contacts real people, and be trusted to do that unattended. The target is ten
thousand tests in flight, with one person watching the few that take off.

That goal sets the requirements:

| Requirement | Why it is hard |
|---|---|
| No action on the outside world happens twice | A retry after a crash must not email someone again or buy the same data twice |
| No work is lost when a process dies | A test runs for days; processes will restart during it |
| Nothing leaves without authority | Sending is the one thing that cannot be taken back |
| Scarce resources go to the best tests | Send capacity, not compute, is the limit at 10,000 tests |
| Every result can be traced to evidence | A verdict is worthless if nobody can see what it rests on |
| It gets better with use | The tenth test should be run better than the first |

## The shape

```
                 ┌────────────┐      ┌──────────────────────────────┐
  you ──────────▶│  API       │      │  Public edge                 │◀── strangers
  (dashboard,    │  /api      │      │  /p/:slug  /r/:id  webhooks  │    (page views,
   CLI)          └─────┬──────┘      └───────────────┬──────────────┘     sign-ups, replies)
                       │                             │
                       ▼                             ▼
                 ┌───────────────────────────────────────────────┐
                 │  Postgres: the system of record               │
                 │  tests · hypotheses · evidence · approvals    │
                 │  jobs (queue) · effects (ledger) · llm_calls  │
                 └───────────────────────┬───────────────────────┘
                                         │ claim (lease)
                       ┌─────────────────┴─────────────────┐
                       ▼                                   ▼
                 ┌────────────┐                      ┌────────────┐
                 │  Worker    │   ...  N workers     │  Worker    │
                 │  stages    │                      │  stages    │
                 └─────┬──────┘                      └─────┬──────┘
                       │  every outside call goes through  │
                       ▼  effects ledger → HTTP client → circuit breaker
              Anthropic · Exa · Apollo · Instantly · (domains, hosting)
```

Three kinds of process, one database, no other shared state:

- **API** (`pivot api`): the dashboard and CLI talk to it. Never reachable by strangers.
- **Public edge** (`pivot public`): landing pages, tracked links, sign-ups, provider webhooks. The only part strangers reach. It can only write events and inbound messages.
- **Worker** (`pivot worker`): runs stages. Add workers to go faster; they coordinate only through the database.

`pivot serve` runs all three in one process for local use. With no `DATABASE_URL`
it uses an embedded Postgres (PGlite) under `data/`, so there is nothing to
install; the SQL is the same.

## A test is a state machine

```
research → hypothesize → panel → screen → awaiting_capacity → page → prospects → outreach
   ▲                    (synthetic)      (allocator; or desk_done:           │
   │                                      a desk check stops here for you)   │
   │                                                                         ▼
   │                                                               awaiting_approval
   │                                                                (you, or a policy)
   │                                                                         │
   └── pivot ── learn ◀── signal ◀── send ◀──────────────────────────────────┘
                 │
                 ├── keep → prospects      ├── sharpen → page
                 └── conclude (pull | no_pull | inconclusive)
```

Each arrow is one job. A stage reads the test's rows, does its work, and
returns what comes next. The engine commits the stage's outcome, marks the job
done and queues the next job **in one transaction**, so a test can never be
left between stages.

## Paths: one machine, four ways in (src/engine.ts, docs/PATHS.md)

Pivot automates the go-to-market motion for any product, so any idea, any
problem heard from the market and any open-source project can be run as its
own small company. Each is a test; `tests.kind` says how it started:

| Kind | What `idea` holds | What it does differently |
| --- | --- | --- |
| `idea` | A person's idea | Nothing: the path above |
| `discovery` | Who to ask | `research` is replaced by **segment** (who to ask and two or three questions; no desk scoring), `page` is skipped, `learn` is replaced by **harvest** (problems people named are filed as idea candidates) |
| `repo` | A line on the project (`tests.repo_id`) | `research` is replaced by **study** (the project, who uses it, who would pay) |

`KIND_STAGES` in engine.ts is the whole of the difference. Everything not
listed there runs the ordinary stage, so every path shares the queue, the
approval gate, the guards, the send machinery and the portfolio.

Three more pieces:

- **Desk checks.** A test with `desk_only = 1` goes to `desk_done` where it
  would have gone to `awaiting_capacity`, and waits for a person. `promoteTest`
  moves it on. `src/deskreport.ts` builds the report (a desk verdict, reasons,
  competitors with sources, the buyer, the synthetic panel, the criteria) from
  rows, in code, and stores nothing.
- **The synthetic panel** (`src/panel.ts`, `panel_responses`). Made-up members
  of the customer profile, played by a model, answer the hypothesis. The score
  and tallies are computed in code. Synthetic answers are kept in their own
  table and never enter `signal_score`, takeoff or a verdict.
- **Idea candidates** (`src/ideas.ts`, `idea_candidates`). Ideas that came from
  the market: problems from a discovery test, or a project from the index
  (`src/repos/`, the job `system.repo_index`). A person starts a test from one;
  a candidate starts one test.

Two rules come with them. Outreach states nothing about the sender that is not
in the sender profile (`src/sender.ts`: facts the owner entered), and a repo
test never implies affiliation with the project. A project's licence class
(`permissive`, `restricted`, `none`) decides whether a test may start: never
for `none`, and for `restricted` only after a person has read the licence.

## Durable execution (src/jobs.ts, src/worker.ts)

The queue is a table. A worker claims a job with
`UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)`, which gives each job
to exactly one worker without a lock service.

- **Lease.** Claiming sets `locked_until`. The worker extends it with
  heartbeats. If the worker dies, the lease runs out and another worker takes
  the job.
- **Fencing.** A worker that lost its lease cannot commit: completing a job
  succeeds only for the current lease holder, and it happens inside the
  transaction that writes the stage's results.
- **Retries.** A failure requeues the job with exponential backoff and jitter.
  After the attempts are used the job is dead and the test is paused with the
  error, for a person.
- **One at a time per test.** A unique index allows one open stage job per
  test, so stages of a test never overlap, however many workers run.
- **Priority.** Jobs carry the test's priority, so tests with real signal are
  served before tests still at their desk.

## Acting on the outside world exactly once (src/effects.ts)

Retries make the queue reliable and make side effects dangerous. Every outside
action therefore goes through the **effects ledger**:

1. Before the call, write a row under a key that names the action, for example
   `instantly.campaign.create:<test>:<variant>`.
2. Make the call.
3. Record the result.

A later attempt with the same key returns the recorded result and does
nothing. If a call is refused, the row is marked failed and may be retried. If
the outcome is **unknown** (timeout, or the worker died mid-call):

- an action that is safe to repeat (a search, a read) is repeated;
- an action that is not (creating a campaign, adding leads, sending, spending
  credits) is marked **uncertain**, the test stops, and a person checks the
  provider and resolves it. Pivot never guesses about a send.

The ledger is also the audit log of everything Pivot did and the record of
what it spent, per provider and per test.

## Authority (src/gate.ts)

- **Dry run is the default.** `PIVOT_SEND_MODE=dry_run` drafts everything and
  calls no sending service.
- **Approval.** A batch of outreach is held as an approval. Only a person's
  decision (or a policy, below) releases it. The send stage re-checks every
  guard on every message at send time.
- **Guards** (ported from the platform engine): opt-out line and postal
  address present, plain text, no outside links, business addresses only,
  United States only for now, nobody contacted twice in 90 days, suppression
  list, daily cap.
- **Governor.** Bounces above 5% or two stop requests pause the test, and
  pause its mailbox (below).
- **Sending identities.** Every test sends from its own mailbox, on a domain
  no other active test uses (next section).
- **Earned automation.** At 10,000 tests a person cannot approve every batch.
  The design, taken from the platform engine's control arm: a class of action
  (a playbook version sending to an ICP class) earns automatic approval after
  enough approved batches with clean results, a share of batches stays held as
  a control, and any breach of the governor revokes it. Until that is built
  and earned, every batch is held.

## Sending identities (src/senders.ts, migrations/006)

One mailbox per test, one test per domain, so the bounces and complaints one
idea earns land on its own domain and never on another idea's or on the
owner's own email.

- **Mailboxes come from Instantly.** Pivot never creates one. A person adds a
  mailbox there and warms it; `pivot senders sync` (one read-only call) records
  it in `sending_identities`. It is `ready` only when Instantly says it is
  active and its warm-up score is at least `READY_WARMUP_SCORE` (80);
  otherwise `warming` or `paused`. A sync never overrides `retired` or a pause
  Pivot made itself (`pause_reason`).
- **Assignment.** `assignSender` gives a test the best ready mailbox whose
  domain is free: no other test holds it, it is not cooling down, it is not
  protected, and Pivot has paused no mailbox on it. A domain no test ever sent
  from is preferred. The outreach stage assigns one when sending is live and
  the send stage does so if the test still has none; a person can assign,
  release or choose one (`pivot senders assign <test> --email ..`).
- **Exclusivity is the database's.** `test_senders` holds a row only while a
  test holds a mailbox, with a unique index on `domain`, so two tests cannot
  hold one domain whatever the code does. Every assignment also runs under one
  advisory lock, so concurrent tests queue and each sees what the last took.
- **Release and cool-down.** A test that concludes lets its mailbox go in the
  same transaction as the conclusion. If it sent from it, the domain rests
  `DOMAIN_COOLDOWN_DAYS` (14) before another test may have it. Every release
  is kept in `sender_releases` with its reason.
- **Protected domains.** `PIVOT_PROTECTED_DOMAINS` (the owner's own domains,
  and every subdomain) are never ready, never assigned, and refused by the send
  guard (`senderAddressProblem`) and by the Instantly client itself, whatever
  else says a batch may go.
- **No shared mailbox by default.** A test without its own mailbox still
  drafts, but its approval opens with `NO SENDING MAILBOX:` and the send stage
  pauses with how to add one. `PIVOT_SHARED_SENDER=allow` lets such a test use
  `INSTANTLY_SENDING_ACCOUNT` instead.
- **What a batch goes from is what was approved.** The approval records the
  mailbox (`payload.sender`); the send stage refuses to send it from any other,
  and a campaign made for one mailbox never gets leads for another.
- **Caps.** Each mailbox has its own daily limit (`daily_limit`, from
  Instantly), reserved under the same lock as the global cap. A slot under the
  cap carries the identity it went from.
- **Governor.** A trip pauses the test's mailbox in Pivot; its whole domain is
  then withheld from every test until a person resumes or retires it.

## The portfolio (src/portfolio.ts)

At scale the scarce things are send slots, money and attention, so tests pass
through a funnel:

1. **Every idea** gets research, a hypothesis, a synthetic panel's read and a
   **desk score** (0 to 100): cents per idea, no outreach. A desk check stops
   here.
2. **The allocator** admits the best-scoring tests into the market, up to
   `PIVOT_MAX_IN_MARKET`. The rest wait in `awaiting_capacity`.
3. **In the market**, a test earns a **signal score**: the lower end of the
   95% interval on its rate of positive responses (positive replies and
   sign-ups per email sent). It is cautious on small samples by construction.
4. **Takeoff**: at least `PIVOT_TAKEOFF_MIN_SENT` emails sent and a signal
   score at or above `PIVOT_TAKEOFF_BAR`. Takeoff is recorded once, raises the
   test's priority above everything else, and is what you are told about.

Send capacity is the real ceiling: one warmed mailbox sends about 20 cold
emails a day, so 10,000 tests in the market at once need on the order of
thousands of mailboxes across many domains, or cheaper first signals before
email. The desk check with its synthetic panel is the first of those; ads and
interviews with recruited respondents are not built. The funnel exists so that
most ideas are settled before they need a send slot.

## Data model

Postgres. Versioned migrations in `migrations/`, applied at startup, each in a
transaction. A **workspace** owns tests; every other row belongs to a test or
carries the workspace itself. That is the tenancy boundary for selling this to
others.

Integrity the database enforces, not the code:

- one active hypothesis per test;
- one open stage job per test;
- a reply is stored once, however often it is fetched;
- a prospect has at most one waiting or sent message per test;
- one synthetic answer per panel seat per hypothesis;
- one idea candidate per problem per discovery test, and per project;
- an idempotency key appears once in the effects ledger.

## The public edge (src/public.ts)

The only part strangers reach. It serves pages (by slug, or by Host for a test
with its own domain), records sign-ups and tracked clicks, and takes provider
webhooks (`POST /webhooks/instantly`, which exists only when a secret is
set). Replies arrive by webhook or by polling and go through one function
(`ingestInbound`) that stores each exactly once. Rate limits are counted in
Postgres so they hold across processes. A visitor is counted once per page per
day, by a salted daily hash; raw addresses are not stored.

## Calling providers (src/http.ts)

One HTTP client: a timeout on every call; retries with backoff only where
repeating is safe; `429` always retried; and a **circuit breaker** per
provider, stored in the database so all workers share it. Three failures in
ten minutes stop calls to that provider for five minutes. A `4xx` is a refusal,
not an outage, and does not count.

## Learning (src/memory.ts, src/playbooks.ts, llm_calls)

- **Playbooks** are the prompts for each stage. The files in `playbooks/` are
  the starting text; an approved change is stored as a new version in the
  database, takes force for every worker in the same transaction as the
  approval, and can be rolled back. History only grows.
- **Learnings** are written by the learn stage with the numbers behind them
  and fed into later runs.
- **Attribution.** Every model call records the hash of the playbook that
  drove it, so results before and after a playbook change can be compared.
- **Evals.** `npm run eval -- <stage>` runs a playbook over fixed cases with
  the real model and checks the outputs in code, so a playbook change can be
  judged before it ships.
- **Change control.** Pivot proposes playbook changes as approvals; a person
  accepts them. Nothing rewrites its own instructions unreviewed.

## Operating it

- **Logs**: one JSON object per line, carrying test, job and run ids;
  credentials are redacted by key name.
- **Stop switch**: `pivot stop "<reason>"` stops every send stage on every
  worker at once; tests keep their place. Campaigns already active at the
  provider must be paused there.
- **Health**: `/healthz` (process up), `/readyz` (database reachable and migrated).
- **Metrics**: `/metrics` (queue depth and age, dead jobs, open breakers,
  uncertain effects, sends today, spend).
- **Deploy**: one image, three commands. `docker compose up` runs Postgres,
  API, public edge and a worker. CI runs typecheck and tests on every push.
- **Shutdown**: on SIGTERM a worker stops claiming, finishes or releases what
  it holds, and exits.

## A test becomes a company (src/graduate.ts)

A test owns everything about itself, so it can be lifted out whole.
`pivot graduate` exports the brief, the customer profile, the research, the
page as a deployable site and the outreach, with contacts in a private folder.
The `domains` table lets a hostname be attached to a test, so its page can be
served on its own domain. Buying the domain and creating its mailbox cost
money and are public, so they are approved steps.

## What is not built yet

Stated plainly so nobody assumes otherwise:

- Sign-in and per-user accounts (there is one workspace and an API token).
- Per-workspace provider credentials (keys come from the environment).
- Earned automatic approval (every batch is held for a person).
- Buying domains and creating mailboxes (a person adds each in Instantly;
  Pivot assigns one per test from what is there).
- Domain purchase and site deploy from inside Pivot.
- Demo videos and working product demos.
- Ads as a second channel, and interviews with recruited (real) respondents.
- Starting tests from idea candidates by policy (a person starts each one).
