# Pivot: vision

## The problem

Ideas are cheap and constant. Testing one is expensive. To learn whether a
single idea has any pull, a person has to research the space, guess who would
buy, find those people, build something to show them, write several pitches,
send them, read the replies, and decide what to change. That takes weeks of
attention per idea, so most ideas are never tested, and the ones that are get
tested one at a time.

## What Pivot is

Pivot is an autonomous market researcher. You drop in an idea in a sentence or
two. For each idea, Pivot runs a market test end to end:

1. **Research** the space: competitors, recent developments, new technology,
   the problems people complain about and the solutions they already pay for.
2. **Hypothesize**: state who the customer is (the ICP), what hurts, what we
   would offer, and what result would prove or kill the hypothesis.
3. **Find people**: real prospects who match the ICP.
4. **Build something to show**: a landing page first; later a working demo and
   a demo video.
5. **Reach out** with several different pitches to see which one gets a
   response.
6. **Read the signal**: replies, clicks, sign-ups, booked calls.
7. **Learn and pivot**: keep, sharpen, or drop the hypothesis, write down why,
   and start the next cycle.

One person should be able to run 2, 5, 10, 100 tests at once, and eventually
far more, and come back to a scoreboard of which ideas have real pull.

## Any product, run as its own small company

Underneath, Pivot automates the go-to-market motion: finding the buyer, making
the offer, reaching people and reading what they say. That motion does not care
where the product came from. So anything that could be sold can be run as its
own small company, and attention goes to whichever one sells:

- **Any idea.** The original way in: you drop an idea in.
- **Any problem heard from the market.** With no idea at all, Pivot asks a kind
  of person what their problems are. What real people name comes back as
  ideas, each resting on their words, ready to be tested.
- **Any open-source project.** Many projects have strong pull and nobody doing
  the selling. Pivot indexes them, reads what their licence allows, and takes
  one to market as an independent company.

And a faster first answer for all of them: a **desk check** researches an idea,
writes the hypothesis, asks a synthetic panel and scores it, for cents, without
sending anything. It tells you whether an idea is worth real outreach. It never
tells you whether it has pull: only real people can.

The four ways in, stage by stage, are in [docs/PATHS.md](docs/PATHS.md).

## Ten thousand at once

The point of making a test cheap is to run a great many of them. Imagine
launching ten thousand company ideas at the same time and simply jumping onto
the one that starts taking off.

That changes what the system is for. It is a portfolio, and its job is
allocation: every idea gets a cheap first look; only the promising ones get
the scarce things (a place in the market, send slots, money); and the owner's
attention goes only to the handful showing real pull. Takeoff has to be
detected from evidence, cautiously, and announced once.

## Principles

- **Each idea is a test with a goal.** Every test has an explicit hypothesis
  and a kill criterion written before any outreach goes out. A test that cannot
  fail teaches nothing.
- **Pivot like a human would.** When the evidence says the ICP, the pain or the
  offer is wrong, change it and record the reasoning. A pivot is a new
  hypothesis linked to the one it replaced, so the path of an idea is readable.
- **Evidence over opinion.** Every claim in a test traces back to a source: a
  page that was read, a reply that was received, a number that was counted.
  Model guesses are labelled as guesses. Synthetic respondents are a first
  read and are never counted as evidence of anything.
- **Honest about who is asking.** Outreach says only what is true about the
  sender: facts the owner entered, as written. It never implies it speaks for
  an open-source project it is merely selling.
- **The repo improves itself.** Pivot keeps a shared memory of what it has
  learned across all tests (which ICP sources work, which subject lines get
  replies, which kinds of ideas die early) and uses it to run the next test
  better. It also proposes changes to its own playbooks and prompts based on
  results, which a person approves.
- **A person stays in control of anything that leaves the building.** Sending
  email to strangers, spending money and publishing pages are approved by a
  person until that kind of action has earned trust. Limits on send volume and
  spend are hard limits, not suggestions.
- **Be a good citizen.** Outreach is honest about who is asking and why, goes
  to business contacts only, always offers a way out, and never contacts
  someone who opted out. A market test that burns a sending domain or annoys a
  market has destroyed the thing it was measuring.

## Every test can become a company

A test is a company in miniature: a customer, an offer, a page, a list of
people and a record of what they said. So a test that shows pull should be
able to graduate into a real company the way a preview site becomes a real
website once you attach a domain.

- **Self-contained by design.** Everything a test owns (hypotheses, research,
  page, prospects, messages, learnings) hangs off that one test and nothing
  else, so it can be lifted out whole.
- **Graduate.** `pivot graduate` exports a test as a standalone company
  workspace: the brief, the ICP, the research with sources, the landing page
  as a deployable site, the outreach that worked, and the contacts and replies
  kept in a private folder.
- **Then make it real.** Buy a domain, deploy the site, give it its own
  sending mailbox, and hand it to a go-to-market engine like the one in the
  platform repo. Each of these costs money or is public, so a person approves
  each one.
- **The reverse holds too.** A graduated company keeps running tests on itself:
  new segments, new offers, new prices.

## Stages

1. **Single player (now).** One user, their own keys and mailbox. Drop in an
   idea, watch it run, approve what goes out.
2. **Many tests at once.** Scheduling, budgets and a scoreboard across tests;
   learning shared between them.
3. **Other people.** Others connect their own Gmail and Apollo, or use ours and
   we charge for it. Each account's tests, contacts and learning stay separate.
4. **Graduation.** One step from a winning test to a company with its own
   domain, site, mailbox and go-to-market engine.
5. **More ways in (now).** Desk checks with a synthetic panel, discovery tests
   that ask the market for its problems, and open-source projects taken to
   market.
6. **Richer artifacts.** Working product demos, demo videos, ads as a second
   channel, interviews with recruited respondents before outreach.

## How it relates to the rest of the company

The platform repo automates one company's go-to-market. Pivot applies the same
machinery to things that are not companies yet (ideas, problems people named,
open-source projects): many small, disposable go-to-market engines, each with
one question to answer.

## What success looks like

- An idea goes from one sentence to first outreach, with a page to show, in
  under an hour of machine time and under five minutes of human time.
- Each test ends with a plain verdict (pull, no pull, or inconclusive) and the
  evidence behind it.
- An idea can be shot down from the desk in minutes for cents, and nobody ever
  mistakes that desk verdict for what real people said.
- The tenth test is run noticeably better than the first, because of what the
  first nine taught.
