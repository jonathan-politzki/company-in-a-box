# Deploying Company in a Box

How to run Company in a Box for real. `docs/ARCHITECTURE.md` says how it is built;
`docs/RUNBOOK.md` says what to do when something goes wrong.

Nothing in this document has been run against a cloud account. The image, the
compose file, the migration, the backup and the restore were run on a
developer machine; the cloud steps are written from the tools' documentation
and from standard single-VM Docker + Caddy deployments. Read each command before running it.

## The processes

One image, one database, four commands. They share nothing but Postgres.

| Process | Command | Listens on | Who may reach it | Needs |
|---|---|---|---|---|
| Migrate | `pivot migrate` | nothing; exits | nobody | `DATABASE_URL` |
| API and dashboard | `pivot api` | `PORT` (4747) | **you only** | `DATABASE_URL`, `PIVOT_DASHBOARD_TOKEN` or a workspace token |
| Public edge | `pivot public` | `PUBLIC_PORT` (4748; 8080 in compose) | strangers, through a TLS proxy | `DATABASE_URL`, `PUBLIC_BASE_URL`, `PIVOT_TRUST_PROXY=1` behind a proxy, `PIVOT_WEBHOOK_SECRET` for webhooks |
| Worker | `pivot worker` | nothing | nobody | `DATABASE_URL`, `ANTHROPIC_API_KEY`, `EXA_API_KEY`, `APOLLO_API_KEY`, and for live sending the Instantly and sender variables |

`pivot serve` runs the API, the public edge and one worker in one process. It
is for a laptop. With no `DATABASE_URL` it uses the embedded database under
`data/`, which only one process can open; in production
(`NODE_ENV=production`) every process refuses to start without `DATABASE_URL`.

Every process checks its configuration when it starts (`src/core/preflight.ts`). If
something it needs is missing or out of range it exits with a message naming
the variable, and otherwise logs one `preflight ok` line that shows which
secrets are set, never their values.

Health: the API and the public edge answer `/healthz` (the process is up) and
`/readyz` (the database is reachable and fully migrated). The API also serves
`/metrics` in the Prometheus text format; it needs the owner's token. The
worker has no port: it is healthy while it runs, and whether it keeps up shows
in `pivot_queue_oldest_due_seconds`.

## Environment variables

"Live" means `PIVOT_SEND_MODE=instantly`. "Production" means
`NODE_ENV=production` (the image sets it).

### Database and process

| Name | What it does | Default | Required when |
|---|---|---|---|
| `NODE_ENV` | `production` turns on the production checks at startup | unset (the image sets `production`) | never; set by the image |
| `DATABASE_URL` | Postgres connection string, `postgres://user:pass@host:5432/db` | unset: embedded database under `PIVOT_DATA_DIR` | always in production |
| `PG_POOL_MAX` | Connections per process | 10 | never. Keep it at least `PIVOT_WORKER_CONCURRENCY` + 2 |
| `PIVOT_DATA_DIR` | Where the embedded database and runtime data live | `data/` (`/data` in the image) | never |
| `HOST` | Address the API binds | `127.0.0.1` (`0.0.0.0` in the image) | never |
| `PORT` | Port of the API and dashboard (`api`, `serve`) | 4747 | never |
| `PUBLIC_HOST` | Address the public edge binds | value of `HOST` | never |
| `PUBLIC_PORT` | Port of the public edge (`public`) | 4748 | never |
| `PIVOT_SHUTDOWN_GRACE_MS` | How long a process waits for work in flight on SIGTERM | 30000 | never. Keep the container's stop timeout above it |
| `PIVOT_LOG` | Set to anything to see log lines while running tests | unset | never |

### Access

| Name | What it does | Default | Required when |
|---|---|---|---|
| `PIVOT_DASHBOARD_TOKEN` | The owner's token: the whole system, including the stop switch, queue and breakers. At least 24 random characters (`openssl rand -base64 32`) | unset: the API only answers a direct request from the same machine | production API, unless a workspace token exists (`pivot token create`). In a container there is no "same machine", so in practice always |
| `PUBLIC_BASE_URL` | The public address of the public edge. Goes into every link in every email | `http://localhost:<PORT>` | live sending: must be a public address, should be `https://` |
| `PIVOT_DASHBOARD_URL` | Where you open the dashboard; used only for links in notifications | `http://localhost:<PORT>` | when Slack notifications are on and you want the links to work |
| `PIVOT_TRUST_PROXY` | `1`: believe `X-Forwarded-For`, `-Host` and `-Proto` | unset (do not believe them) | `1` when, and only when, the public edge is behind a proxy you control and cannot be reached around it |
| `PIVOT_WEBHOOK_SECRET` | Shared secret for `POST /webhooks/instantly`. Unset: the route does not exist and replies, bounces and unsubscribes are picked up by polling | unset | production with live sending, unless `PIVOT_ACK_NO_WEBHOOK_SECRET=1` |
| `PIVOT_ACK_NO_WEBHOOK_SECRET` | `1`: you accept live sending in production with polling only | unset | only as the alternative to the line above |

### Providers

| Name | What it does | Default | Required when |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | The model. Every stage calls it | unset | `worker`, `serve` |
| `PIVOT_MODEL_SMART` | Model for research, hypotheses, pages, outreach, learning | `claude-opus-5-5` | never |
| `PIVOT_MODEL_FAST` | Model for reply triage and other small calls | `claude-haiku-5-5` | never |
| `EXA_API_KEY` | Web search for the research stage | unset | not checked at startup (a warning); without it tests pause at research |
| `APOLLO_API_KEY` | Finding prospects | unset | not checked at startup (a warning); without it tests pause at prospects |
| `PIVOT_APOLLO_CREDIT_USD` | Dollars per Apollo credit, so credits count against a test's budget | 0 (credits are logged, not priced) | never |
| `INSTANTLY_API_KEY` | Instantly API v2 key | unset | live sending (`worker`, `serve`) |
| `INSTANTLY_SENDING_ACCOUNT` | The one shared mailbox. Used only by a test without its own mailbox, and only with `PIVOT_SHARED_SENDER=allow` | unset | live sending with `PIVOT_SHARED_SENDER=allow` |
| `PIVOT_SHARED_SENDER` | `allow` lets a test without its own mailbox send from `INSTANTLY_SENDING_ACCOUNT`. Anything else refuses: each test sends from its own (`pivot senders`) | refuse | never |
| `PIVOT_PROTECTED_DOMAINS` | Your own domains, comma separated. No mailbox on them or under them ever sends | unset (a warning with live sending) | never |
| `OUTBOUND_POSTAL_ADDRESS` | Postal address printed in every email | unset | live sending |
| `SENDER_NAME` | The person who signs the email | unset | live sending |
| `SENDER_COMPANY` | Company named in the email | unset | never |
| `PIVOT_SLACK_WEBHOOK_URL` | Slack incoming webhook for takeoffs and other notifications. A secret | unset: notifications are log lines only | never |

### Sending and limits

| Name | What it does | Default | Required when |
|---|---|---|---|
| `PIVOT_SEND_MODE` | `dry_run` drafts everything and sends nothing. `instantly` sends real email after approval. Any other value is refused at startup | `dry_run` | never |
| `PIVOT_DAILY_SEND_CAP` | Most emails sent in a UTC day, across all tests | 20 | never. Refused above 200 (`DAILY_SEND_CAP_CEILING` in `src/core/preflight.ts`) |
| `PIVOT_BATCH_SIZE` | Emails in one batch held for approval | 10 | never |
| `PIVOT_TEST_BUDGET_USD` | Default budget for a new test | 5 | never |
| `PIVOT_MAX_CYCLES` | Learn cycles before a test is concluded as inconclusive | 3 | never |
| `PIVOT_SIGNAL_WINDOW_HOURS` | How long to wait for replies after a send | 72 | never |
| `PIVOT_MAX_IN_MARKET` | Tests allowed past the desk stage at once | 25 | never |
| `PIVOT_TAKEOFF_MIN_SENT` | Emails sent before a test can take off | 20 | never |
| `PIVOT_TAKEOFF_BAR` | Signal score (0 to 1) that counts as takeoff | 0.05 | never |
| `PIVOT_AUTO_APPROVE` | `earned`: a playbook version with enough clean, person-approved batches sends without approval, with a share still held as a control. Anything else: every batch is held | `off` | never. Leave it off until you have read `src/core/policy.ts` |
| `PIVOT_AUTO_APPROVE_MIN_BATCHES` | Clean batches a class needs first | 10 | never |
| `PIVOT_AUTO_APPROVE_CONTROL_SHARE` | Share of batches still held for a person | 0.2 | never |

### Workers

| Name | What it does | Default | Required when |
|---|---|---|---|
| `PIVOT_WORKER_CONCURRENCY` | Jobs one worker process runs at once | 4 | never |
| `PIVOT_JOB_LEASE_MS` | How long a claimed job is protected without a heartbeat. A crashed worker's job is taken over after this | 300000 (5 minutes) | never |
| `PIVOT_JOB_MAX_ATTEMPTS` | Attempts before a job is dead and its test is paused | 3 | never |

### Only for the compose file and scripts

| Name | What it does | Default |
|---|---|---|
| `POSTGRES_PASSWORD` | Password of the compose stack's Postgres. Letters and digits only (`openssl rand -hex 24`); it goes into a URL | none: compose refuses to start without it |
| `PIVOT_ENV_FILE` | The env file compose gives the containers | `.env` |
| `PIVOT_IMAGE_TAG` | Image tag compose builds and runs | `local` |
| `PIVOT_API_PORT`, `PIVOT_PUBLIC_PORT` | Host ports (on 127.0.0.1) for the API and the public edge | 4747, 8080 |
| `PIVOT_BACKUP_DIR`, `PIVOT_BACKUP_KEEP_DAYS`, `PIVOT_BACKUP_VIA` | See `scripts/backup.sh` | `data/backups`, keep all, direct |
| `PIVOT_ENV`, `PIVOT_TEST_DATABASE_URL`, `PIVOT_PG_SERVER_URL` | Tests only. Never set them on a server | unset |

In compose, `DATABASE_URL`, `NODE_ENV`, `HOST`, the ports and
`PIVOT_TRUST_PROXY` (public edge only) are set by the compose file and win
over the env file.

## Migrations

Migrations are the `.sql` files in `migrations/`, applied in file-name order.
`pivot migrate` applies the ones that have not run and exits. All pending
migrations run in one transaction under a database-wide advisory lock, so a
failure leaves nothing half-applied and several processes starting at once
apply each migration exactly once (tested against Postgres 16 by
`scripts/pg-test.sh`).

Every process also applies pending migrations when it connects, so a forgotten
`migrate` cannot leave a process on an old schema. Run `migrate` as its own
step anyway: it fails loudly, alone, before anything serves traffic. The
compose file does this; nothing else starts until it succeeds.

A migration is never edited after it has run anywhere. To change the schema,
add the next numbered file. There are no down migrations: to go back, restore
the backup taken before the deploy (below). So take one first.

Deploy order: back up, build, `migrate`, then restart `worker`, `api`,
`public`. Old workers stop cleanly on SIGTERM (they finish or release their
jobs), so restarting them one at a time loses nothing.

## Scaling workers

Workers coordinate only through the database: start more to go faster.

```
docker compose up -d --scale worker=4
```

- Each worker runs `PIVOT_WORKER_CONCURRENCY` jobs at once. Most of a job is
  waiting on the model or a provider, so several per process is fine.
- Each process holds up to `PG_POOL_MAX` connections. Workers x `PG_POOL_MAX`,
  plus the API and the public edge, must stay under Postgres's
  `max_connections` (100 by default). Past a handful of workers, put PgBouncer
  in front in session mode, or lower `PG_POOL_MAX`.
- More workers do not send more email. Sending is capped by
  `PIVOT_DAILY_SEND_CAP` and by what the mailbox can carry; workers only make
  research, drafting and reading replies faster.
- Scale on `pivot_queue_oldest_due_seconds` from `/metrics`: if the oldest due
  job has waited minutes, add a worker.
- Give a worker a stop timeout longer than `PIVOT_SHUTDOWN_GRACE_MS` (compose:
  60 seconds against 30). A job cut off mid-stage is retried after its lease
  runs out, and outside actions are not repeated (the effects ledger), but a
  clean stop is quicker.

The public edge and the API can also run as several copies; rate limits and
"count once" keys are in the database, not in memory.

## The public edge, TLS and the proxy

The public edge speaks plain HTTP. Put a proxy that terminates TLS in front of
it and nothing else.

- Forward only these: `/p/*`, `/r/*`, `/webhooks/*`, `/healthz`. The public
  edge already answers 404 for `/api` and `/metrics`, but the proxy should not
  forward what nobody needs.
- Set `PIVOT_TRUST_PROXY=1` on the public edge. Without it every visitor looks
  like the proxy, so one visitor's rate limit is everyone's, and a test's own
  domain is not recognised. With it, the edge believes the last hop of
  `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`, which a
  client can forge **if it can reach the edge without going through the
  proxy**. So bind the edge to loopback or a private network (compose binds it
  to 127.0.0.1) and never set the variable without a proxy in front.
- The proxy must set those three headers itself, replacing whatever the client
  sent. Caddy's `reverse_proxy` does.
- `PUBLIC_BASE_URL` is the `https://` address the proxy serves. Change it only
  with care: links in email already sent point at the old one.
- A test's own domain (`pivot domain add`, `pivot domain activate`): point its
  DNS at the proxy and add the hostname to the proxy, which gets its
  certificate. The edge finds the test from the `Host` the proxy forwards.

## What must never be exposed

- **The API (`pivot api`, port 4747).** It approves sends, resolves effects,
  holds the stop switch and shows every contact. Do not give it a public
  address, even with a token. Reach it through an SSH tunnel or a private
  network. In compose it is bound to 127.0.0.1.
- **Postgres.** No published port in compose. Elsewhere, private network only.
- **`/metrics`.** Served by the API only, behind the owner's token.
- **`pivot serve` on a public address.** It mounts the dashboard and the
  public pages on one port. It is for a laptop.

## Secrets

- Secrets are environment variables: `DATABASE_URL`, the four provider keys,
  `PIVOT_DASHBOARD_TOKEN`, `PIVOT_WEBHOOK_SECRET`, `PIVOT_SLACK_WEBHOOK_URL`,
  `POSTGRES_PASSWORD`.
- On a VM keep them in one env file outside the repository, owned by the
  deploy user, mode 600 (`chmod 600 ~/.pivot.env`). On a platform use its
  secret store. Never bake them into the image: `.dockerignore` keeps `.env`
  out of the build context.
- The log scrubber redacts fields whose names look like credentials, and the
  startup summary lists secret names as configured or missing. Do not log a
  secret under another name. The Slack webhook URL is itself a secret; the
  notifier never logs the URL or the HTTP error text that contains its path.
- Workspace API tokens (`pivot token create`) are shown once and stored as a
  hash. Revoke with `pivot token revoke <id>`.
- To rotate: change the value in the env file, `docker compose up -d` (it
  recreates the containers whose configuration changed). Rotating
  `PIVOT_DASHBOARD_TOKEN` signs the dashboard out; paste the new one.
  Rotating `PIVOT_WEBHOOK_SECRET` needs the same change in Instantly's
  webhook settings.
- The database holds contacts and replies. So do backups and `companies/`.
  Treat all three as personal data.

## Backups

`scripts/backup.sh` writes a compressed `pg_dump` (custom format) with a UTC
timestamp to `data/backups/`, readable only by its owner, and refuses to leave
an empty or unreadable file behind. Dump and restore were both run against
Postgres 16.

```
PIVOT_BACKUP_VIA=compose bash scripts/backup.sh          # the compose stack, no client tools needed
DATABASE_URL=postgres://... bash scripts/backup.sh       # any server, with pg_dump installed
PIVOT_BACKUP_KEEP_DAYS=14 PIVOT_BACKUP_VIA=compose bash scripts/backup.sh /var/backups/pivot
```

Daily, from cron on the VM (as the deploy user):

```
15 8 * * * cd ~/pivot && PIVOT_BACKUP_VIA=compose PIVOT_BACKUP_KEEP_DAYS=14 bash scripts/backup.sh >> ~/pivot-backup.log 2>&1
```

A backup on the same disk as the database is not a backup. Either snapshot the
disk (the owner's convention, from `HOSTING.md`):

```
gcloud compute resource-policies create snapshot-schedule pivot-daily --project <project> --region <region> --max-retention-days 14 --daily-schedule --start-time 08:00
gcloud compute disks add-resource-policies <disk> --project <project> --zone <zone> --resource-policies pivot-daily
```

or copy the dump elsewhere, encrypted (`age -r <public key> -o x.dump.age x.dump`).
On a managed Postgres, turn on its own point-in-time recovery as well.

Restore (the full commands are at the top of `scripts/backup.sh`): stop the
API, public edge and workers; restore into a new, empty database with
`pg_restore --no-owner --no-acl --exit-on-error`; check it; swap it in; start.
Company in a Box applies any migrations newer than the backup when it starts. Practise
this once before you need it.

The embedded database (no `DATABASE_URL`) is the directory `data/pg`. It can
only be copied while Company in a Box is stopped; `scripts/backup.sh` checks and archives
it. That is for a laptop, not a server.

## Playbooks in containers

Approving a playbook change writes `playbooks/<name>.md` on the machine where
the API runs, and workers read playbooks from their own disk at every model
call. In separate containers those are different disks. The compose file
therefore mounts one named volume, `playbooks`, into the API and every worker.

Consequences to know:

- The volume starts as a copy of the image's playbooks and is **not** replaced
  when you deploy a new image. A playbook edited in the repository reaches
  production only when you copy it in:
  `docker compose cp playbooks/outreach.md api:/app/playbooks/outreach.md`
- An approved change lives only in that volume. Back it up with the database:
  `docker compose cp api:/app/playbooks ./playbooks-from-production`, and
  commit what you want to keep.
- On a platform without shared volumes (Railway services, Cloud Run), an
  approved playbook change does not reach the workers at all. Until playbooks
  are stored in the database, run Company in a Box there with playbook changes applied by
  editing the repository and redeploying, and reject the approvals.

## Walkthrough: one VM with Docker and Caddy (Google Cloud)

This follows the convention of the owner's other engine: its own VM, ports
bound to the machine, Caddy in front with a certificate, SSH through IAP, one
env file in the home directory. Company in a Box sends email and holds contacts, so give
it its own VM and, better, its own project; do not put it in the product's.

1. **A VM.** `e2-small` is enough to start (2 shared vCPU, 2 GB), Debian 12,
   20 GB disk, a reserved address, firewall open for 80 and 443 only.

   ```
   gcloud compute addresses create pivot --project <project> --region <region>
   gcloud compute instances create pivot --project <project> --zone <zone> \
     --machine-type e2-small --image-family debian-12 --image-project debian-cloud \
     --boot-disk-size 20GB --address pivot --tags pivot-web
   gcloud compute firewall-rules create pivot-web --project <project> \
     --allow tcp:80,tcp:443 --target-tags pivot-web
   gcloud compute firewall-rules create pivot-iap-ssh --project <project> \
     --allow tcp:22 --source-ranges 35.235.240.0/20 --target-tags pivot-web
   ```

2. **A name.** One A record, for example `try.<your domain>`, to the reserved
   address. This becomes `PUBLIC_BASE_URL`.

3. **On the VM** (`gcloud compute ssh pivot --project <project> --zone <zone> --tunnel-through-iap`):

   ```
   curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker "$USER"   # then log out and in
   sudo apt-get update -qq && sudo apt-get install -y -qq caddy git
   git clone <this repository> ~/pivot && cd ~/pivot
   ```

4. **The env file**, `~/.pivot.env`, mode 600. Start in dry run.

   ```
   POSTGRES_PASSWORD=<openssl rand -hex 24>
   PIVOT_DASHBOARD_TOKEN=<openssl rand -base64 32>
   PUBLIC_BASE_URL=https://try.<your domain>
   PIVOT_DASHBOARD_URL=http://localhost:4747
   ANTHROPIC_API_KEY=...
   EXA_API_KEY=...
   APOLLO_API_KEY=...
   PIVOT_SEND_MODE=dry_run
   # PIVOT_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
   ```

   ```
   chmod 600 ~/.pivot.env
   echo 'export PIVOT_ENV_FILE=$HOME/.pivot.env' >> ~/.profile && . ~/.profile
   ```

   Compose reads `POSTGRES_PASSWORD` for its own substitution from the
   environment or from a file named `.env` beside the compose file, not from
   `PIVOT_ENV_FILE`. So pass the same file both ways:

   ```
   alias dc='docker compose --env-file ~/.pivot.env'
   alias pivot='docker compose --env-file ~/.pivot.env run --rm --no-deps api'
   ```

5. **Start it.**

   ```
   dc up -d --build
   dc ps                                    # postgres healthy, migrate exited 0, api/public/worker healthy
   dc logs migrate api worker | grep -E '"msg":"(preflight ok|started)"'
   curl -fsS http://127.0.0.1:8080/healthz  # the public edge
   curl -fsS http://127.0.0.1:4747/readyz   # the API
   ```

   If a container keeps restarting, its first log lines say which variable is
   wrong: `dc logs --tail 20 worker`.

6. **Caddy in front of the public edge only.** `/etc/caddy/Caddyfile`:

   ```
   try.<your domain> {
   	@public path /p/* /r/* /webhooks/* /healthz
   	handle @public {
   		reverse_proxy 127.0.0.1:8080
   	}
   	handle {
   		respond 404
   	}
   }
   ```

   ```
   sudo systemctl reload caddy
   curl -fsS https://try.<your domain>/healthz
   curl -s -o /dev/null -w '%{http_code}\n' https://try.<your domain>/api/tests     # must print 404
   ```

7. **The dashboard, from your laptop**, through a tunnel. The API has no
   public address.

   ```
   gcloud compute ssh pivot --project <project> --zone <zone> --tunnel-through-iap -- -N -L 4747:127.0.0.1:4747
   ```

   Open `http://localhost:4747` and paste `PIVOT_DASHBOARD_TOKEN`.

8. **Backups**: the cron line and the snapshot schedule from "Backups" above.
   And an uptime check from outside on `https://try.<your domain>/healthz`
   (Google Cloud Monitoring has a free one).

9. **Going live**, when dry runs look right. Add to `~/.pivot.env`:

   ```
   PIVOT_SEND_MODE=instantly
   INSTANTLY_API_KEY=...
   PIVOT_PROTECTED_DOMAINS=<your company's domains, comma separated>
   OUTBOUND_POSTAL_ADDRESS=<a real postal address>
   SENDER_NAME=<your name>
   PIVOT_WEBHOOK_SECRET=<openssl rand -hex 32>
   ```

   In Instantly, add a webhook for replies, bounces and unsubscribes to
   `https://try.<your domain>/webhooks/instantly`, sending the secret in the
   header `x-pivot-webhook-secret`. Then `dc up -d`. The worker refuses to
   start if any of these is missing. Each test sends from its own mailbox on
   its own domain: add and warm them in Instantly, then `pivot senders sync`
   (docs/RUNBOOK.md, section 11). Keep `PIVOT_DAILY_SEND_CAP` at what the
   mailboxes together can carry (about 20 a day for each warmed mailbox). Learn
   `pivot stop "<reason>"` before the first live send (`docs/RUNBOOK.md`).

10. **Updating.**

    ```
    cd ~/pivot && PIVOT_BACKUP_VIA=compose bash scripts/backup.sh
    git pull && dc build && dc up -d      # migrate runs first; the rest wait for it
    dc ps && curl -fsS https://try.<your domain>/healthz
    ```

    To go back: `git checkout <previous commit> && dc build && dc up -d`. If
    the newer version ran a migration, restore the backup taken before it.

## Other platforms

**Railway** (the `railway` CLI is installed; this is a sketch and was not
run). One project; a Postgres plugin; three services from this repository's
Dockerfile, each with a start command (`node --import tsx src/cli.ts api`,
`... public`, `... worker`), and `node --import tsx src/cli.ts migrate` as the
pre-deploy command of one of them. Give only the `public` service a domain,
and set `PUBLIC_PORT` to Railway's `PORT` and `PUBLIC_HOST=0.0.0.0` on it.
Two things do not fit and need a decision before choosing Railway: the API
has to stay private, and Railway offers no SSH tunnel to a private service, so
reaching the dashboard means a private-network client of your own or exposing
the API (do not); and services share no disk, so approved playbook changes do
not reach workers ("Playbooks in containers" above).

**Vercel** runs Company in a Box without a worker (`node scripts/build-vercel.mjs && vercel deploy --prebuilt --prod`, src/vercel.ts): requests to `/internal/tick` drain the queue. The schedule is `PIVOT_TICK_SCHEDULE` at build time, every minute by default. The free plan allows one run a day (`PIVOT_TICK_SCHEDULE='0 9 * * *'`), so there the queue moves once a day and whenever the dashboard changes something; waits such as the signal window need a paid plan or a VM.

**Cloud Run** fits the public edge and the API but not the worker, which
polls and must not be scaled to zero or throttled between requests; it would
need "CPU always allocated" and a minimum of one instance, at which point a
VM is simpler.
