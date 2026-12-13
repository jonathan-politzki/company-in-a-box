# Company in a Box runbook

For whoever is on call. Each entry: what you see, how to confirm it, what to
do. `docs/DEPLOY.md` says how it is deployed; `docs/ARCHITECTURE.md` says why
it behaves as it does.

## Before anything else

**Stop all sending, now:**

```
pivot stop "why you are stopping"
```

That one command is the stop. Details and its two limits are in "Sending the
wrong thing" below. Read that section before the first live send, not during
an incident.

**How commands are written here.** `pivot ...` is the CLI. Where it runs:

| Install | `pivot` means | `psql` means | Logs |
|---|---|---|---|
| Laptop (`pivot serve`) | `npm run pivot --` (stop `serve` first if there is no `DATABASE_URL`: the embedded database opens for one process) | not available on the embedded database; use the dashboard | the terminal |
| Compose (the VM) | `docker compose --env-file ~/.pivot.env run --rm --no-deps api` | `docker compose --env-file ~/.pivot.env exec -T postgres psql -U pivot -d pivot` | `docker compose --env-file ~/.pivot.env logs --since 1h <service>` |

On the VM, set these once (DEPLOY.md, step 4) and every command below works
as written:

```
alias dc='docker compose --env-file ~/.pivot.env'
alias pivot='docker compose --env-file ~/.pivot.env run --rm --no-deps api'
alias pq='docker compose --env-file ~/.pivot.env exec -T postgres psql -U pivot -d pivot'
```

**The first look, whatever the alarm:**

```
pivot system            # stopped or not, sent today, queue, uncertain actions, open breakers
pivot list --needs      # the tests waiting on a person, and why
pivot queue             # waiting, running, dead jobs
pivot effects --uncertain
pivot breakers
dc ps                   # is every container up and healthy
```

Logs are one JSON object per line with `test`, `job` and `run` ids. To follow
one test: `dc logs --since 2h worker | grep '"test":"t_abc123"'`.

Times are UTC everywhere. Never paste a contact's name or address into a
ticket or a chat; use the test's slug and the message or prospect id.

---

## 1. A test paused for an uncertain effect

**Symptom.** A notification or a test paused with a reason like: *It is not
known whether "instantly.leads.add" happened (...). Check the provider, then
resolve effect ...*. `pivot_effects_uncertain` in `/metrics` is above 0.

**What it means.** Company in a Box asked a provider to do something that cannot be
safely repeated (create a campaign, add leads, switch a campaign on, spend
credits), and the answer never arrived: a timeout, a dropped connection, or
the worker died mid-call. The request may or may not have gone through.

**Why Company in a Box will not guess.** If it assumes "it failed" and tries again, and
it had in fact gone through, real people get the same email twice or credits
are spent twice. If it assumes "it worked" and it had not, the test reports
email as sent that nobody received, and its verdict is wrong. Either guess
does damage that cannot be undone, and only the provider knows the truth. So
the test stops, the job is not retried, and a person looks.

**Confirm.**

```
pivot effects --uncertain
```

Each one shows its kind, its test, its key, the error, and what to check.
To see exactly what was asked (the request, without secrets):

```
pq -c "SELECT kind, provider, test_id, created_at, error, request_json FROM effects WHERE status = 'uncertain'"
```

**Check the provider.** For Instantly, campaigns are named
`pivot <test-slug> <variant label> <variant id>`:

- `instantly.campaign.create`: is there a campaign with that name? Note its id.
- `instantly.leads.add`: open the campaign; are the leads in it?
- `instantly.campaign.activate`: is the campaign active, or still a draft?
- Apollo (`apollo.*`): open credit usage; was a reveal charged at that time?

**Resolve it, one way or the other.**

```
# It did happen. Give what it produced if a later step needs it (an id, usually):
pivot resolve '<key>' done --response '{"id":"<campaign id from Instantly>"}'

# It did not happen. Company in a Box will do it again when the test runs:
pivot resolve '<key>' failed
```

Then resume the test: `pivot resume <test>`.

If you cannot tell from the provider, treat it as having happened: resolve
`done`. The cost of that is a few people not written to. The cost of the other
mistake is people written to twice. If the half-done thing in the provider is
unwanted (a draft campaign you do not want used), delete or pause it there
first, then resolve `failed`.

---

## 2. A dead job

**Symptom.** A test paused with *The <stage> stage failed 3 times. Last error:
...*. `pivot_queue_dead` above 0.

**What it means.** A stage threw an error on every attempt
(`PIVOT_JOB_MAX_ATTEMPTS`, default 3, with backoff of 30 seconds, 2 minutes, 8
minutes between them), or its workers kept dying while running it. The job is
dead, the test is paused, nothing else was affected.

**Confirm.**

```
pivot queue                 # lists dead jobs with their last error
pivot status <test>         # recent runs with their errors
dc logs --since 2h worker | grep '"msg":"job failed"'
```

**Do.** Read the last error.

- A provider error (401, 403, "INSTANTLY_API_KEY is wrong", quota): fix the
  key or the account, then `pivot resume <test>`.
- "is failing; calls are paused until": a circuit breaker; see section 3.
- A model error (overloaded, rate limited): wait, then `pivot resume <test>`.
- "worker died while running this job": a worker crashed or was killed three
  times on this job. Look for out-of-memory kills (`dc ps`, `dmesg | grep -i
  oom`) before resuming, or it will die again.
- A bug (a TypeError, a SQL error): do not resume into it. Leave the test
  paused, keep the log lines, fix the code, deploy, then resume.

Resuming queues a fresh job; the dead one stays in the table as a record.
Many tests dying at the same stage at the same time have one cause: fix it
once, then resume them (`pivot list --needs` lists them).

---

## 3. An open circuit breaker

**Symptom.** Errors like *apollo is failing; calls are paused until
2026-...*. A `circuit opened` warning in the logs.
`pivot_circuit_breakers_open` above 0.

**What it means.** Three calls to one provider failed with a timeout, a
network error or a 5xx inside ten minutes, so every worker stops calling it
for five minutes. A 4xx does not count: that is a refusal, not an outage. The
breaker closes by itself; the first call after five minutes tests the
provider, and success clears it.

**Confirm.**

```
pivot breakers
dc logs --since 30m worker | grep -E '"msg":"circuit opened"'
```

Then check the provider's status page.

**Do.**

- Provider outage: nothing. Stages that hit the breaker fail and are retried
  with backoff. A test whose retries run out is paused (section 2); resume it
  once the provider is back.
- The provider is fine and the cause was on your side (a DNS or network
  problem now fixed): close it early with `pivot breaker reset <provider>`.
- It keeps opening: do not keep resetting it. The provider is down or the
  network path is. Leave it.

The `slack` breaker is the notifier's: if it is open, notifications are only
being logged. Nothing else depends on it.

---

## 4. The governor paused a test (bounces or unsubscribes)

**Symptom.** A test paused with *Paused by the safety governor: 3 of 40 emails
bounced (7.5%, over the 5% limit)* or *2 people unsubscribed or asked us to
stop (the limit is 2)*.

**What it means.** The governor protects the sending domain. It trips when
more than 5% of at least 20 sent emails bounced, or when 2 people in one test
unsubscribed or asked to stop. It pauses the test and pauses that test's
campaigns in Instantly. Everyone who bounced or opted out is already on the
suppression list.

**Confirm.**

```
pivot status <test>          # sent, bounces, unsubscribes, per variant
pq -c "SELECT kind, status, error FROM effects WHERE test_id = '<test id>' AND kind = 'instantly.campaign.pause' ORDER BY created_at DESC"
```

Check in Instantly that the test's campaigns show as paused. If a pause
failed (the effect is `failed`), pause the campaign there by hand. The test's
mailbox is paused in Company in a Box too (`pivot senders` shows "paused by Company in a Box"), and
no other test is given its domain until you decide (section 11).

**Do.** This is a judgement, and the default is to stop.

- Bounces: the list is bad. The addresses were wrong or the ICP pulled a
  stale source. Do not resume as it is. Conclude it
  (`pivot conclude <test> inconclusive "list quality: 7.5% bounced"`), or
  resume only after the cause is understood; resuming redrafts from the
  current stage and the governor still counts the earlier bounces.
- Opt-outs: the message annoyed people. Read the replies in the dashboard.
  Usually conclude as `no_pull`.
- Several tests tripping together: the mailbox or domain is in trouble, not
  the tests. `pivot stop "bounces across tests"`, then check the sending
  account's health in Instantly before anything else is sent.

If earned automatic approval is on (`PIVOT_AUTO_APPROVE=earned`), a governor
trip revokes it for that playbook version by itself.

---

## 5. A worker died

**Symptom.** `dc ps` shows a worker restarting or gone; `lease lost` warnings;
`pivot_queue_running` stays above 0 with no progress;
`pivot_queue_oldest_due_seconds` climbing.

**What it means.** Nothing is lost. A job the worker held stays `running`
until its lease runs out (`PIVOT_JOB_LEASE_MS`, 5 minutes), then another
worker takes it and runs the stage again. Outside actions already recorded in
the ledger are not repeated. An action that was in flight when the worker
died becomes an uncertain effect (section 1) if it cannot be safely repeated.

**Confirm.**

```
dc ps
dc logs --tail 50 worker
pq -c "SELECT id, kind, test_id, attempts, locked_by, locked_until FROM jobs WHERE status = 'running' ORDER BY locked_until"
```

A row whose `locked_until` is in the past belongs to a dead worker and will
be taken at the next poll.

**Do.**

- Start it: `dc up -d worker`. A worker that exits at once has a
  configuration problem; its first log lines name the variable
  (`dc logs --tail 20 worker`).
- Killed for memory: lower `PIVOT_WORKER_CONCURRENCY` or raise the memory
  limit in `docker-compose.yml`, then `dc up -d worker`.
- To hand a stuck job over without waiting out the lease, only when you are
  sure its worker is gone:
  `pq -c "UPDATE jobs SET locked_until = '1970-01-01T00:00:00.000Z' WHERE id = '<job id>' AND status = 'running'"`
- Watch for uncertain effects in the next few minutes: `pivot effects --uncertain`.

Never set a job back to `queued` or delete it by hand. The lease and the
attempt count are what keep a job from running twice.

---

## 6. The queue is backing up

**Symptom.** `pivot queue` shows many due jobs and *Oldest due job has waited
600s <- is a worker running?*. Tests sit at a stage. The dashboard feels
stale.

**Confirm.**

```
pivot queue
dc ps worker
pq -c "SELECT t.stage, COUNT(*) FROM jobs j JOIN tests t ON t.id = j.test_id WHERE j.status = 'queued' AND j.run_at <= to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') GROUP BY 1 ORDER BY 2 DESC"
pq -c "SELECT COUNT(*) FROM pg_stat_activity"
```

**Do**, by cause:

- No worker running: section 5.
- Workers running, all busy (`Running` equals workers x concurrency): add
  workers, `dc up -d --scale worker=4`. Mind the connection count
  (DEPLOY.md, "Scaling workers").
- Workers running and idle while jobs are due: they cannot claim. Look for
  `claim failed` in `dc logs worker`; it is the database (connections
  exhausted, disk full, Postgres down). `dc ps postgres`, `df -h`.
- Everything waits on one provider: a breaker (section 3) or a rate limit.
  Adding workers does not help.
- Many queued jobs with a future `run_at` are not a backlog: those tests are
  waiting out their signal window or a retry backoff.
- Many tests in `awaiting_capacity` are not a backlog either: the market is
  full (`PIVOT_MAX_IN_MARKET`). That is the allocator doing its job.

Jobs run in priority order, so a test that took off or has signal is served
first even in a backlog.

---

## 7. A bad playbook change

**Symptom.** After a playbook change was approved, drafts, pages or
classifications got worse; or a stage started failing with model output it
cannot parse.

**Confirm.** Every model call records the hash of the playbook that drove
it, so before and after can be compared:

```
pq -c "SELECT playbook, playbook_hash, MIN(created_at) AS first_used, COUNT(*) AS calls, SUM(1 - ok) AS failed FROM llm_calls WHERE playbook = 'outreach' GROUP BY 1, 2 ORDER BY first_used DESC LIMIT 5"
pq -c "SELECT id, decided_at, decided_by, summary FROM approvals WHERE kind = 'playbook_change' AND status = 'approved' ORDER BY decided_at DESC LIMIT 5"
```

**Roll back.** A playbook is a file, `playbooks/<name>.md`. Workers read it
at every model call, so putting the old text back takes effect at once, with
no restart.

- Laptop or a checkout: `git checkout -- playbooks/outreach.md` (or
  `git log -p playbooks/outreach.md` and restore the version you want).
  Commit playbooks whenever one is approved, so there is a version to go
  back to.
- Compose (playbooks live in the `playbooks` volume): copy the version from
  the repository, or from the image, over it:

  ```
  dc cp playbooks/outreach.md api:/app/playbooks/outreach.md
  # or the one the image was built with:
  docker run --rm --entrypoint cat pivot:local /app/playbooks/outreach.md > /tmp/outreach.md && dc cp /tmp/outreach.md api:/app/playbooks/outreach.md
  ```

- The text of an earlier approved change is in its approval:
  `pq -At -c "SELECT payload_json::json->>'newContent' FROM approvals WHERE id = '<approval id>'" > /tmp/outreach.md`

Company in a Box does not keep the text a change replaced. If the bad change was the
first change to that playbook and the file was never committed, the image's
copy is the only earlier version.

**Then.** Batches drafted with the bad playbook may be waiting: review them
in `pivot approvals` and reject what you do not want (`pivot reject <id>
--note "drafted with the bad outreach playbook"`); the test redrafts when you
resume it. If earned automatic approval is on, a changed playbook is a new
class and starts from zero, so nothing drafted by it was sent unapproved.

---

## 8. A migration failed

**Symptom.** The `migrate` container exits non-zero and nothing else starts
(`dc ps` shows `migrate` as exited 1). The log says *Migration
00N_name.sql failed: ...*. Or `/readyz` answers 503.

**What it means.** All pending migrations run in one transaction under a
lock. A failure rolled every one of them back: the database is exactly as it
was before the deploy. The old version of the code still works against it.

**Confirm.**

```
dc logs migrate
pq -c "SELECT name, applied_at FROM schema_migrations ORDER BY name"
curl -s http://127.0.0.1:4747/readyz
```

**Do.**

1. Put the previous version back so the system runs:
   `git checkout <previous commit> && dc build && dc up -d`.
2. Read the error. Usually the migration assumes something the production
   data breaks (a unique index over rows that are not unique, a NOT NULL
   column with nulls). Find the rows: the error names the constraint.
3. Fix it in the new migration file itself, since it has not been applied
   anywhere it matters. Never edit a migration that is listed in
   `schema_migrations` on any real database; add the next numbered file.
4. Try it on a copy first: restore last night's backup into a scratch
   database (`scripts/backup.sh`, top of file) and run
   `DATABASE_URL=<scratch> pivot migrate` against that.
5. Deploy again.

If `migrate` hangs rather than fails, it is waiting for a lock: another
`migrate` is running, or a long transaction holds a table.
`pq -c "SELECT pid, state, wait_event_type, now() - xact_start AS age, left(query, 80) FROM pg_stat_activity WHERE state <> 'idle' ORDER BY age DESC"`.

If a migration applied and then proved wrong, there is no down migration.
Stop everything, restore the backup taken before the deploy, and run the
previous version. Anything that happened in between is lost, so decide
quickly.

---

## 9. Someone asks to be removed, or to have their data deleted

Two different requests. Do the first at once for either.

### Never contact them again (suppression)

A reply saying so, an unsubscribe and a bounce are suppressed by Company in a Box
itself. For a request that arrives another way (a phone call, a letter, your
own inbox):

```
pq -c "INSERT INTO suppression (workspace_id, email, reason, created_at) VALUES ('ws_default', lower('person@example.com'), 'manual', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) ON CONFLICT DO NOTHING"
```

The address must be lower case. Every send checks the suppression list again
at send time, so this also stops an email that was already approved but not
yet handed to Instantly. Confirm:

```
pq -c "SELECT * FROM suppression WHERE email = lower('person@example.com')"
pq -c "SELECT m.id, m.test_id, m.status FROM messages m JOIN prospects p ON p.id = m.prospect_id WHERE lower(p.email) = lower('person@example.com') AND m.direction = 'out'"
```

If one of those messages is `sent` or is `held` with an `external_id`, the
person is already a lead in an Instantly campaign and may be due a follow-up:
remove the lead in Instantly as well (search the address there, delete the
lead or add it to Instantly's blocklist).

There is no CLI command for a manual suppression yet; the SQL above is the
way.

### Delete their data

Keep the suppression row: it is the only thing that stops Company in a Box finding and
writing to the same person again, and it holds nothing but the address and a
reason. Tell the person that is what is kept. Then remove the rest, in one
transaction. This keeps the counts a test was judged on and removes who the
person was and what they wrote:

```
pq <<'SQL'
BEGIN;
CREATE TEMP TABLE gone AS SELECT id FROM prospects WHERE lower(email) = lower('person@example.com');
UPDATE messages SET subject = NULL, body = '[deleted on request]' WHERE prospect_id IN (SELECT id FROM gone);
UPDATE events SET data_json = NULL WHERE prospect_id IN (SELECT id FROM gone)
   OR (kind = 'signup' AND data_json::json->>'email' ILIKE 'person@example.com');
UPDATE effects SET request_json = NULL, response_json = CASE WHEN status = 'done' THEN response_json ELSE NULL END
 WHERE request_json ILIKE '%person@example.com%';
UPDATE effects SET response_json = NULL WHERE response_json ILIKE '%person@example.com%' AND kind NOT LIKE 'instantly.campaign.%';
UPDATE prospects SET name = NULL, first_name = NULL, title = NULL, company = NULL, domain = NULL, email = NULL,
       linkedin_url = NULL, raw_json = NULL, status = 'suppressed' WHERE id IN (SELECT id FROM gone);
SELECT (SELECT COUNT(*) FROM gone) AS prospects_cleared;
COMMIT;
SQL
```

Then, outside the database:

- Instantly: delete the lead. Apollo: nothing is stored there by Company in a Box.
- Graduated workspaces: `grep -ril 'person@example.com' companies/` and
  remove them from the `private/` folders found.
- Backups still contain the data until they expire
  (`PIVOT_BACKUP_KEEP_DAYS`, the snapshot retention). Say so in the reply,
  and do not restore an older backup without running this again.
- Logs do not contain addresses (they are removed before logging), but check
  anything you pasted into a ticket.

Confirm: `pq -c "SELECT COUNT(*) FROM prospects WHERE lower(email) = lower('person@example.com')"` is 0,
and the suppression row is still there.

There is no CLI command for deletion yet; the SQL above is the way. Run it
against a restored copy first if you have not done it before.

---

## 10. Sending the wrong thing: stop everything

**The single stop:**

```
pivot stop "wrong offer in the outreach for <test>"
```

Or in the dashboard: the stop switch. It writes one row every worker reads
before it runs a send stage. From that moment no send stage starts on any
worker, and a test that reaches its send stage is paused with your reason.
Nothing is lost and nothing is deleted. `pivot system` and
`pivot_sending_stopped` show that it is set.

**Its two limits. Deal with both, right after the stop:**

1. **A send stage that is already running is not interrupted.** The switch is
   checked when a send stage starts. One that started seconds earlier will
   finish adding its leads and switching its campaign on. Check for one:

   ```
   pq -c "SELECT j.id, t.slug, j.locked_by FROM jobs j JOIN tests t ON t.id = j.test_id WHERE j.status = 'running' AND t.stage = 'send'"
   ```

   If there is one and it must not finish, stop the workers:
   `dc stop -t 5 worker`. Its job will surface as an uncertain effect or a
   retry when workers start again, and it will hit the stop switch then.

2. **Campaigns already switched on in Instantly keep sending.** Company in a Box hands
   email to Instantly as a campaign; Instantly sends it over the following
   hours on its own schedule. The stop switch does not reach into Instantly.
   Pause every campaign Company in a Box has started. There is no `pivot` command for
   this yet, so, with `INSTANTLY_API_KEY` in your shell:

   ```
   pq -At -c "SELECT DISTINCT split_part(external_id, '/', 1) FROM messages WHERE direction = 'out' AND external_id IS NOT NULL AND status IN ('held', 'sent')" \
   | while read -r id; do
       [ -n "$id" ] && curl -sS -o /dev/null -w "$id %{http_code}\n" -X POST \
         -H "Authorization: Bearer $INSTANTLY_API_KEY" -H "Content-Type: application/json" -d '{}' \
         "https://api.instantly.ai/api/v2/campaigns/$id/pause"
     done
   ```

   Each line should end in 200. Or, in Instantly's own UI: filter campaigns
   by the name prefix `pivot ` and pause them all; or pause the sending
   account itself, which stops everything from that mailbox at once and is
   the quickest thing to click.

**Then:**

- What already went out cannot be recalled. Find it:
  `pq -c "SELECT test_id, variant_id, COUNT(*), MIN(sent_at), MAX(sent_at) FROM messages WHERE direction = 'out' AND status = 'sent' AND sent_at >= '<today>T00:00' GROUP BY 1, 2"`
- Batches still waiting: `pivot approvals`, and reject what is wrong.
- Fix the cause (a playbook: section 7; a wrong sender or address: the env
  file; a wrong idea: `pivot conclude <test> inconclusive "<reason>"`).
- If the wrong email needs a correction or an apology, that is a new email
  to real people: write it yourself, from the sending account, not through a
  test.

**Starting again.**

```
pivot start
pivot list --needs
pivot resume <test>        # one by one, only the ones you want
```

`pivot start` allows sending again; it resumes nothing. Tests paused by the
stop stay paused until you resume each one, on purpose. Campaigns you paused
in Instantly stay paused until you resume them there; do that only for the
tests you resume.

**The other switches**, for a smaller fire:

| To stop | Do |
|---|---|
| One test | `pivot pause <test> "<reason>"`, and pause its campaigns in Instantly |
| One batch before it is sent | `pivot reject <approval id> --note "..."` |
| All real email, permanently, at the next restart | `PIVOT_SEND_MODE=dry_run` in the env file, `dc up -d` |
| Everything Company in a Box does | `dc stop worker` (the API and pages stay up; nothing runs) |

---

## 11. Sending mailboxes: one per test, one test per domain

Each test sends from its own mailbox on a domain no other active test uses, so
one idea's bounces and complaints stay on its own domain. Your own company
domain must never send cold email: list it in `PIVOT_PROTECTED_DOMAINS`
(comma separated; subdomains are covered) before going live. Preflight warns
when it is unset with live sending on.

**Add a mailbox.** Buy a domain for sending only (never your company's). In
Instantly: Email accounts, add the mailbox, set up SPF, DKIM and DMARC for the
domain, and turn warm-up on. Company in a Box does not create or change anything in
Instantly.

**Warm it.** Leave warm-up running, typically two to four weeks, until its
warm-up score is at least 80. Until then Company in a Box lists it as `warming` and never
gives it to a test.

**Sync and assign.**

```
pivot senders sync                       # reads every mailbox from Instantly; changes nothing there
pivot senders                            # each mailbox: domain, status, warm-up, the test holding it, sent today
pivot senders assign <test>              # the best ready mailbox on a free domain
pivot senders assign <test> --email ops@that-domain.com
pivot resume <test>                      # if it was paused for having no mailbox
```

With live sending on, the outreach stage assigns a free mailbox by itself.
A test with none still drafts; its approval starts with **NO SENDING
MAILBOX** and approving it sends nothing until it has one. Only
`PIVOT_SHARED_SENDER=allow` lets such a test fall back to
`INSTANTLY_SENDING_ACCOUNT`; the default refuses.

**A test concludes.** Its mailbox is let go at once. If it sent anything, the
domain rests 14 days before another test may have it (`pivot senders` shows
"cools down until").

**A domain is burned** (the governor tripped, bounces or spam complaints across
the domain, Instantly flags the mailbox):

1. `pivot senders` shows the mailbox paused by Company in a Box; its domain is already
   withheld from every test.
2. Look at the domain's health in Instantly (and any postmaster tools).
3. Burned: retire every mailbox on it, `pivot senders retire <email> --reason
   "burned: 8% bounces"`, and give the test a fresh one, or conclude it.
   Healthy after all: `pivot senders resume <email>`, then `pivot senders
   sync`; the next sync decides whether it is ready again.

**The send paused with "approved to go from X".** A batch is only sent from the
mailbox named on its approval. Give the test back that mailbox (`pivot senders
release <test>`, then `pivot senders assign <test> --email X`), or reject the
batch so it is redrafted for the new one.

---

## Notifications

With `PIVOT_SLACK_WEBHOOK_URL` set, the worker posts takeoffs to Slack with
the idea, the counts behind it and a link to the test in the dashboard
(`PIVOT_DASHBOARD_URL`). Without it, a notification is a `notify` log line.

- At most 10 messages a minute per process (30 for takeoffs). Past that, one
  message at the end of the minute says how many were held back and of what
  kind; the same number is in the log as `notifications dropped by the rate
  limit`. Many tests stopping at once usually has one cause, and the
  dashboard has the list.
- A notification never contains a prospect's name or address; anything that
  looks like an email address is removed before it leaves.
- If Slack is failing, the notifier logs `notification not delivered` and
  carries on; after three failures its breaker opens for five minutes. A
  missed notification is not resent. The dashboard is the record.

## What to alert on

From `/metrics` on the API (needs the owner's token):

| Metric | Alert when | Section |
|---|---|---|
| `pivot_effects_uncertain` | above 0 | 1 |
| `pivot_queue_dead` | rises | 2 |
| `pivot_circuit_breakers_open` | above 0 for 15 minutes | 3 |
| `pivot_queue_oldest_due_seconds` | above 600 | 5, 6 |
| `pivot_sending_stopped` | 1 for longer than you meant | 10 |
| `pivot_sends_today` against `pivot_sends_daily_cap` | at the cap early in the day | capacity, not a fault |
| `pivot_spend_usd_today` | above what you expect | check `pivot list` for a runaway test |
| `pivot_approvals_pending` | above 0 for a day | someone needs to decide |

And from outside: `https://<public name>/healthz` must answer 200.
