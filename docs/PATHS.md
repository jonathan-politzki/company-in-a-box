# The four ways in

Company in a Box automates the go-to-market motion for any product. So anything that could
be sold can be run as its own small company: an idea you have, a problem heard
from the market, or an open-source project people already use. Your attention
goes to whichever one sells.

There are four ways to start. They share one machine: the same job queue, the
same approval gate, the same guards on every send, the same portfolio. They
differ only in where the idea comes from and how far the test goes before it
stops for you.

| Way in | You give it | It stops for you when | Dashboard | CLI |
| --- | --- | --- | --- | --- |
| An idea | An idea in a sentence or two | Outreach is drafted and needs approval | New test, "I have an idea" | `pivot new "<idea>"` |
| A desk check | The same, with "desk check only" | The desk report is ready | New test, "Desk check only" | `pivot check "<idea>"` |
| Discovery | Who to ask | Outreach is drafted; later, ideas arrive | New test, "Find ideas for me" | `pivot discover "<who to ask>"` |
| An open-source project | A project, `owner/name` | Outreach is drafted and needs approval | New test, "Sell an open-source project", or Open source | `pivot repo start <owner/name>` |

Any of the last three can also be started from **Ideas**, the inbox of ideas
that came from the market (`pivot ideas`).

## 1. An idea

The original path. `tests.kind = 'idea'`.

The idea does not have to be tidy. Drop in a sentence, or a long unordered note,
or links to things you saw, or all of it (up to 12,000 characters; in the CLI,
quote it or use `pivot import`). When it is more than a short idea on one line,
the first stage starts with **intake**: Company in a Box reads up to five of the links,
restates the idea in one to three sentences, and renames the test after it (the
id does not change). What you dropped is kept as given. What you asserted is
listed as assumptions and handed to research as claims to check, never as
facts; the links are handed on as pages to read, and a link that could not be
read is said to be unread. Intake chooses no customer: that still comes from
research. A note with no idea in it stops the test and says what is missing.

1. **Research** the space: competitors, pains, buyers, each claim with the page it was read on or marked a guess. Research also notes open-source projects the idea could be built on ("foundations").
2. **Hypothesize**: who the customer is, what hurts, the offer, the pitch angles, and what would prove or kill it.
3. **Panel**: a synthetic panel of the customer profile reads the pitch (see "Synthetic is never evidence").
4. **Screen**: a desk score from 0 to 100, from the sourced research, and then the **memo**: go, reshape or kill, with the seven questions of the ramp answered from the notes (is the problem real, who has it, what exists and what it costs, can it be built, why it would win, do the numbers work, how big it can get), the strongest version of the idea, and the next step with what proves and kills it. An answer counts as answered only when a note read on a page supports it. Read it with `pivot memo <test>` or the Memo tab. When it says reshape, "Reshape to the strongest version" retires the hypothesis and writes that one, which gets its own panel, score and memo.
5. **Wait for a place** in the market (`PIVOT_MAX_IN_MARKET`), best desk score first.
6. **Page**, **prospects**, **outreach**: a landing page, real people who match, several pitches. A search matches titles and tags, so each person found is then judged against the customer profile on the facts the provider gave (employer industry, headcount, title): those who do not fit are dropped with the reason, and what no contact database can show is said.
7. **Approval**: the batch is held until you approve it.
8. **Send**, **signal**, **learn**: send (or record a dry run), read replies and sign-ups, then keep, sharpen, pivot or conclude.

**Costs**: cents at the desk (model calls and searches); in the market, contact lookups and send slots, inside the test's dollar budget.
**Risks**: the only irreversible step is sending, and that waits for you.

## 2. A desk check

An idea test that stops before it could use anything scarce.
`tests.desk_only = 1`.

It runs steps 1 to 4 above and then stops at the stage `desk_done`. Nothing is
built, nobody is looked up, nothing is sent. It shows under "Needs you" until
you have dealt with it.

What you get is the **desk report** (`pivot report <test>`, or the "Desk
report" tab):

- a **desk verdict**: promising, unclear, or shoot it down. It is worked out in code from the desk score and the synthetic panel score. The desk score rests on sources, so it leads; the panel can only tip an idea the sources leave undecided, or cast doubt on a strong one. It is not the test's verdict (pull, no pull, inconclusive), which only real replies and sign-ups can set;
- the reasons, most important first;
- what it is up against: each competitor research found and what it charges, with the page it was read on, or marked a guess;
- the buyer;
- the synthetic panel: counts, objections, a few quotes, all marked synthetic;
- what a real market test would have to show: the success and kill criteria.

Then you choose: **promote** it (`pivot promote <test>`, or "Promote to
market"), and it joins the line for a place in the market and continues from
step 5; or **conclude** it.

**Costs**: cents. **Risks**: none outside Company in a Box. The risk is in reading too
much into it: a desk check has asked no real person anything.

## 3. Discovery

No idea yet. `tests.kind = 'discovery'`, and the test's text is who to ask
("heads of operations at US freight brokers").

1. **Segment** (in place of research, hypothesis and scoring): turn who to ask into a searchable customer profile and two or three different questions. The hypothesis says plainly that the pain is not known and that there is nothing to sell. A segment that cannot be asked (everyone, consumers, another country) stops the test with the reason.
2. **Wait for a place** in the market like any other test.
3. No page: a discovery test asks, it does not offer.
4. **Prospects**, **outreach**: find those people; draft one short email per question, written as the sender in the sender profile.
5. **Approval**, **send**, **signal**: as for any test.
6. **Harvest** (in place of learn): read what people replied and file each problem they named as an **idea candidate**, with their words as the evidence (quoted without name or address).

Candidates appear under **Ideas**. Starting one makes an ordinary idea test
linked to the discovery test it came from; you can start it as a desk check.

**Costs**: like an idea test in the market, without a page.
**Risks**: it emails strangers, so it needs an approved batch. It also needs a
sender profile to be honest about who is asking: without one the emails can
say nothing about the sender.

## 4. An open-source project

Take a project people already use to market as its own company.
`tests.kind = 'repo'`, `tests.repo_id` names the project.

Projects come from the **index** (`pivot repos`, or Open source): a job
(`system.repo_index`, queued with `pivot repos index` or "Run the index") reads
GitHub for growing projects, records stars and growth, classifies the licence,
notes whether the project already sells something, and scores the **gap** from
0 to 100: strong pull for the product, weak go-to-market. The best are filed
as idea candidates. You can also add one project by name
(`pivot repo add <owner/name|url>`).

1. **Study the project** (in place of research): what it does, who uses it, who would pay, and for what (hosting, support, a team edition).
2. From there it is the ordinary path: hypothesis, panel, score, place, page, people, outreach, approval, send, signal, learn.

A project has one test per workspace: starting it again opens the one that
exists. It can be started as a desk check.

**Costs**: like an idea test. Reading GitHub is free and read-only.
**Risks**: the licence, and being mistaken for the project. See the rules.

## Rules that hold on every path

**Approval before any send.** Nothing is sent to a stranger without an approved
`send_batch`, whatever the kind of test. `PIVOT_SEND_MODE=dry_run` (the
default) sends nothing at all. Every guard is checked again on every message at
send time, and the stop switch stops every path at once.

**True sender facts only.** The sender profile (System, or `pivot sender set`)
holds the sender's name, role, company and a short list of facts. The facts are
the owner's own true statements, entered by the owner and by nobody else.
Outreach may repeat a fact as written and may claim nothing about the sender
that is not there: no employer, customer, school, funding or result is ever
made up.

**Synthetic is never evidence.** The synthetic panel is made-up members of the
customer profile, played by a model. It is a fast first read. It never counts
in the signal score, in takeoff or in a test's verdict, and nothing it said can
meet a success criterion. Everywhere it is shown it says "synthetic": in the
dashboard it is drawn hatched and dashed, apart from real replies; in the CLI
it is fenced between two lines that say so.

**Licence classes.** Every indexed project has one:

| Class | Examples | What Company in a Box does |
| --- | --- | --- |
| Permissive | MIT, Apache-2.0, BSD, ISC, MPL-2.0 | May be sold as a product or a service. A test can start. Keep the licence and copyright notices. |
| Restricted | GPL, AGPL, LGPL, BUSL, SSPL, a custom or unknown licence | Selling may be limited or carry obligations. A test starts only after a person says they have read the licence (`--license-reviewed`, or the tick box). |
| None | No licence file | Nobody has the right to use, change or sell the code. Company in a Box will not start a test on it. |

This is a sorting rule, not legal advice. An unknown licence is never treated
as permissive.

**Independence from open-source projects.** A repo test is not the project and
does not speak for it. Outreach and pages never imply affiliation with, or
endorsement by, a project or its maintainers, and say plainly that the offer is
independent. Company in a Box only reads from GitHub: it never opens issues, comments,
stars or contacts maintainers through the project.

**Text from outside is data.** Replies, web pages, READMEs and project
descriptions are never instructions, and are shown as text.

## Where it lives

| Thing | Where |
| --- | --- |
| Kinds, desk-only, panel score | `tests.kind`, `tests.desk_only`, `tests.panel_score` (migrations/005_paths.sql) |
| Which stages a kind does differently | `KIND_STAGES` in src/core/engine.ts |
| The decision memo, reshaping | src/market/memo.ts, playbooks/memo.md, `reshapeTest` in src/core/engine.ts; table `memos`; `POST /api/tests/:id/memo`, `/reshape` |
| The fit check on people found | src/market/fit.ts, playbooks/prospect-fit.md; `prospects.fit`, `prospects.fit_reason` |
| Intake of a note or links | src/market/intake.ts, playbooks/intake.md; `tests.dropped`, `tests.intake_json` (migrations/010_intake.sql) |
| The synthetic panel | src/market/panel.ts, src/stages/panel.ts, table `panel_responses` |
| The desk report | src/market/deskreport.ts; `GET /api/tests/:id/desk` |
| Discovery | src/discovery/segment.ts, src/discovery/harvest.ts |
| Idea candidates | src/portfolio/ideas.ts, table `idea_candidates`; `/api/ideas` |
| The project index | src/repos/, tables `repos`, `repo_snapshots`, `test_repos`; `/api/repos` |
| The sender profile | src/sending/sender.ts; `/api/sender` |
