---
title: The Architecture of an Automated Company
deck: Every company is built backwards, around old processes. This is how to build one around agents instead, and exactly what we built.
author: Jonathan Politzki
date: 2026-12-13
slug: architecture-of-an-automated-company
---

## Every company is built backwards

Every company today is built around old processes. A process exists because one person ran out of time and handed part of the job to someone else. Do that for long enough and you get a hierarchy.

I think everything in a company is going to be code, files and data. Agents sit on top of that data and do the work. **Almost everyone is going to have to rebuild their company from scratch.**

My own goal is simple. I never want to open a piece of legacy software again. I want to work with my whole company the way I work with a codebase. I say what I want, agents do it, and I review what they did.

## Why this cannot wait

This change is big enough to eat into your margins. A service business feels it first, but it reaches every type of company.

It is a huge advantage for a new, nimble team. Everyone is plugged into the same brain and has access to the same thing. Information moves across the whole stack at once. The agents know everything that is going on, and they can carry out most tasks about as well as you can.

What is left is speed and iteration. **You automate nearly everything, and you keep people out of the loop as much as you can.**

## Where to start

If you are not close to this, the first step is simple. Everything needs to be in your codebase. At the very minimum it needs to be in a knowledge base, up and ready for agents to read.

::fig ladder | Four steps. Most companies are not yet on the first.

1. **Read.** Everything the company knows is in one place that agents can read.
2. **Read and write.** Agents can change it, not only look at it.
3. **Run of the house.** Agents move around the whole thing as if it were their own house, with goals and not steps.
4. **Self-improve.** The system reads what happened and rewrites its own instructions. This is the last step, not the first.

## Company on the left, market on the right

Picture a map. Your company is on the left. It is its own box: the product, the code, the finances. On the right is the entire market. Every other company, the people who work in them, and how those companies are organized.

::fig market | The two sides can be automated. The bridge between them is the hard part.

Between the two is a gap. You bridge it with whatever you have: cold outbound, advertising, content, conferences.

Here is where my company stands. **The right side we can automate.** We can hold intelligence on every company and every person in the market. You start with hundreds of thousands of companies. You filter to the ones that would buy. Then you filter to the right people inside them.

**The left side we can automate too.** With software today we can build almost anything. And the left side is the part we control. We cannot control the market or what other companies do. We can control our own company.

So what is left is reaching the people on the other side. That bridge is the hardest part. Getting in front of those people at scale. Getting a meeting with a human being. Then moving the sale forward on a call.

## Agents on the bridge

Right now I do sales as a person. I do not think that lasts.

Not everyone wants to talk to another person. A lot of people do not even want new software. They say: just connect it to my Claude. So the product is self-serve, and it plugs straight into the assistant a buyer already uses.

I am also considering putting my voice agent on calls. Nobody wants to talk to a salesperson unless that person can give them real value. If you already know you want to try the product, I can send demo credits and a video, or an agent that walks you through it on a call. That is feasible at scale.

## What we built

That is the idea. This is the system.

::fig system | Everything on it is running today. The brain is mid-switch: the goals are deployed and about to start, and the harness still runs.

Read it left to right. **Senses** are how it knows the right side of the map: 39 kinds of event, from a sign-up to a competitor's review. **Brain** decides what each one means. Whatever it wants to do outward goes through **Gate**. **Hands** are the bridge: 251 tools and, for anything with no API, a computer. **Memory** keeps every person, every conversation and everything that was done. Under all of it are the **reflexes** that stop it.

## Inside the brain

The words get used loosely, so here is exactly what happens inside.

**It is one brain. It is not one agent, and it is not one agent per department.**

::fig flow | Everything goes into one log. A model reads all of it. A few agents each hold a goal.

Everything the company sees goes into one log, whole. Every email, call, sign-up, payment, post and reply, and everything the agents themselves did. Nothing is trimmed to an excerpt.

A cheap model reads every new item, with no sampling, and writes a note when one deserves it.

Then there are a few agents, and each one holds a goal. A goal is a file. It says what to achieve and how success shows up in the log. It does not say how. The agent has every tool, it can start its own subagents, and it can use a computer. Whatever it wants to do outward goes to the gate.

| Word | What it means here |
|---|---|
| Goal | A file that says what to achieve and how success shows up in the log. Not how. |
| Agent | A model that holds one goal, with every tool. |
| Subagent | An agent that another agent starts for part of its work. |
| Tool | One thing an agent can call. There are 251. |
| Department | Not an agent. Goals cut across departments. |

So what is Sales? There is no sales agent. One agent's goal is that every reply gets a good answer within minutes. Another's is to move every open conversation toward a sale. Another starts new conversations. Sales is what those goals add up to.

One agent's goal is to work out what is working. It reads the traces of the others and rewrites the instructions they start from. That is how the system improves itself.

**How it worked until now.** The first version was a router. Each event was matched to one of 58 skills, a page of instructions for one kind of job, and one short-lived agent ran that one job in a box: a cap on tool calls, a dollar budget and no browser. That router is what runs the company today. The next section says why I am replacing it.

::note Where this stands on December 13, 2026. The new brain is deployed and still switched off. It starts in observation mode, where every action waits for my yes. The router keeps running until the new one is proven.

## Brain and memory

At the core is the brain, its memory, and the fact that it improves itself.

The unglamorous part comes first. The data has to be whole and clean, because everything else sits on it.

There is a choice about how a brain decides. There are three ways to build it, and I went back and forth.

::fig spectrum | The question is how much the model decides, and how much you decided for it in advance.

I built the harness first. That is the router. An event routes to a skill. Each job runs as one boxed session with a tool-call cap, a dollar budget and no browser. It works, and it runs 90 scheduled jobs.

::stats December 1 to December 13, 2026. Counted from the repository.
31,000 | 82,000 | lines of engine code
49 | 74 | outside systems connected
43 | 58 | skills
45 | 90 | scheduled jobs
::end

I used to read those numbers as progress. Now I read the first one as the problem. Every new kind of work was a new module. **The model was never what held it back. My rules were.**

So this is what we are switching to: the one log, the reader and the goals described above. Fewer agents that live longer, in place of a rule for every case.

::fig brain | Brain, from the drawing above. The goals are the top lane. The harness, which ran everything until now, is the lane under it.

```md file="core/house/goals/replies.md" label="A goal file"
# Goal: replies

Every person who writes to Jean gets a good answer within minutes, in the owner's voice.

## Success in the log

- For each `*.received` event from a person outside, an `act.proposed` event by this
  goal on the same person after it, and how long after.
- The answers that came back: mail from the same person after our answer, calls booked,
  and the owner's `correction` notes on what was sent.
- Nothing answered twice, and nothing answered that the owner had already answered himself.
```

The principle is the bitter lesson from AI research. Hand the model as much of the deciding as you can, and write as few rules as you can. **Then when the models get better, your company gets better.**

## Computer use

**A computer-use agent can do anything a person can do on a computer.** It has a screen, a browser, a keyboard and a mouse. So it has access to everything, and it is not limited to what an API allows.

::fig computer | A real recording: an agent opens a page, picks a time and fills in a form. It sees the screen, chooses one action, and looks again.

An API lets an agent do what someone decided in advance to allow. Most of the software a company touches has no API for the thing you need that day: a vendor's form, an ad account, a site with no integration, a tool that never built one. A computer goes past all of that.

I think a computer-use agent on a server is the future. You can have a ton of them running, and each one can do basically anything on the web that a person could. This is also what gets me to my goal. If an agent can use the software, I never have to.

Here is how ours works. Each agent gets a real desktop on the server, with a real browser on a real screen. I sign in once, by hand, and the sign-in is kept. The model is sent a screenshot and answers with one action: click here, type this, scroll. I can watch it live and take the mouse. Anything that reaches a person still stops at the gate. Every step is kept.

```text file="<engine home>/trajectories/<day>/<run id>/" label="What one run leaves behind"
meta.json      run identity, task, model, cost, outcome, reward, trainable
steps.jsonl    timestamped actions, arguments, observations, URLs, frame hashes
frames/        content-addressed screenshots, deduplicated
rewards.jsonl  delayed business outcomes: a confirmed send, my edit, a reply
```

| | Tool | Computer |
|---|---|---|
| What it can reach | One system, one action | Anything on a screen |
| To add a new thing | Write and test code | Describe the task |
| Speed | Milliseconds | Seconds per step |
| Cost | Close to nothing | A model call per step |
| When a better model ships | Nothing changes | Faster and more reliable |

I wrote 251 tools by hand. Each one is a small harness: one system, one action, decided in advance. Computer use is the general version of all of them.

::note Where this stands. One task on one desktop works. Ten desktops at once is what I am working on now.

## Every arm of the company

Every department follows the same structure. Something comes in, the brain decides, something goes out, and I am asked only where it matters. The details differ, so press one.

::arms
Engineering | Alerts from GitHub, Vercel and Google Cloud; Errors people hit in the product; What I ask for in Slack | Reads the error, finds the cause in the code and writes the fix | A ticket in Linear; A pull request from a coding agent; Checks, then the deploy | I approve the merge
Sales | A sign-up; A booked call; A reply; Someone engaging with a post; A new role or a hiring post at a target account | Checks who they are against who we sell to, researches them and drafts the first note | A dossier on the person and company; A record in the CRM; A draft email or note; A brief before the call | I approve what is sent, and I take the call
Marketing | How each post did; What the market is talking about; New papers; What competitors publish | Plans the week, writes for each channel and makes the pictures and video | Posts on X, LinkedIn, YouTube, Instagram, TikTok and Substack; Paper videos; Decks | I approve a new format once
Advertising | Spend and results from Google, LinkedIn and ChatGPT ads; Competitors' ad libraries | Compares every ad with the current best and proposes a challenger | A new ad, created paused; The losing ad switched off; All of it under a hard total | I say start
Customers | A sign-up; A study started; A draft abandoned; A study launched; An error in someone's session | Works out where the person is stuck and what would help | A welcome; Help finishing a first study; A follow-up; A bug handed to engineering | I take the calls that matter
Inbox | My email; My calendar; Notes from my calls | Answers questions about my mail and writes the reply | A draft reply in my own mailbox; A booking link; A brief before each meeting | I press send
::end

## What stays code

One kind of rule survives all of this: a limit. How many messages go out. Who must never be contacted. What the dollar ceiling is. When everything stops. A smarter model does more, so limits matter more.

::fig hands | Gate and Hands, from the drawing above. Every outward action, on every channel, passes this one function.

An agent never sends. It proposes, and the gate checks: the do-not-contact list, the limits for that channel, the circuit breakers, and my approval. My approval starts on every action, then only on an action unlike what I have approved before, then on none.

## A hierarchy of agents

As a person you could never do all of this work yourself. So you delegated to other people, and they took tasks inside the company.

The agents are now good enough that I think about it differently. I think about how to organize a hierarchy of agents.

::fig handoff | One job handed off. Then a department. Then hundreds.

I cannot do every job forever. But I can do one for a week. While I do it, every step goes into a log, so the system learns how to do it reasonably well. Then an agent takes it over. I check in every day at first, then every week, then about once a month. After that it runs, and it keeps improving by itself.

**That is the future of an organization.** Do it with a few agents in one department. Then with tens. Then with hundreds. It takes a lot of time to set up. But it is all code, so you can steer the ship.

## A company as a unit

All of this describes one company. If you can automate 80 percent of it, or even a reasonable amount, something else becomes possible.

**You can treat a company as an atomic unit.** You can run a lot of them, string them together and have them coordinate in interesting ways. You would be constantly launching and testing new ideas.

::fig units | Most are shut down by default. The few that find real demand are kept.

Some companies already work this way with people. To stay innovative they launch small new teams. Each team has a champion, one clear owner of the product. The team is shut down by default unless it works.

You can do the same thing with agents. And it does not have to be a new company. It can be a function inside any company.

## Run it yourself: Company in a Box

Jean's engine is private because it is wired to one company's accounts. [Company in a Box](https://github.com/jonathan-politzki/company-in-a-box) is the same idea in the open, for any company. It takes a list of ideas, runs each as its own small company on a budget, and keeps the ones that sell. It is MIT licensed, it runs on one machine with one model key, and it is in progress.

```sh open
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY / GEMINI_API_KEY, or none for local Ollama
pip install git+https://github.com/jonathan-politzki/company-in-a-box.git
companyos up --auto
```

| The idea | In Jean's engine | In Company in a Box |
|---|---|---|
| Models read everything, agents get goals | The new brain | `src/house/` |
| Hands for anything with no API | Desktops on the server | A computer-use seat, `src/house/computer-seat.ts` |
| No outside action happens twice | A draft is claimed before it sends | The effects ledger, `src/core/effects.ts` |
| Nothing leaves without authority | Gate | One approval rule, `src/core/gate.ts` |

```ts file="src/core/effects.ts" label="The effects ledger" link="https://github.com/jonathan-politzki/company-in-a-box/blob/main/src/core/effects.ts"
export async function effect<T>(opts: EffectOptions<T>, action: () => Promise<T>): Promise<T> {
  const fresh = await insertIfAbsent('effects', { idempotency_key: opts.key, status: 'pending', /* ... */ });

  if (!fresh) {
    const row = (await one<EffectRow>('SELECT * FROM effects WHERE idempotency_key = ?', opts.key))!;
    if (row.status === 'done') return JSON.parse(row.response_json ?? 'null') as T;
    if (row.status === 'uncertain') throw new UncertainEffectError(opts.key, opts.kind, row.error ?? 'outcome unknown');
    // The attempt that wrote this row died mid-call.
    if (row.status === 'pending' && !opts.repeatable) {
      await run("UPDATE effects SET status = 'uncertain' WHERE id = ? AND status = 'pending'", row.id);
      throw new UncertainEffectError(opts.key, opts.kind, 'the worker stopped during the call');
    }
  }

  const result = await action();
  await run("UPDATE effects SET status = 'done', response_json = ? WHERE idempotency_key = ?",
            JSON.stringify(result ?? null), opts.key);
  return result;
}
```

**Contributions are welcome,** in two forms. Build a company, export it as a `company.yaml` with no personal data and no keys, and publish it for others to fork. Or work on the core. The [contributing guide](https://github.com/jonathan-politzki/company-in-a-box/blob/main/.github/CONTRIBUTING.md) has the rules, and the [issues](https://github.com/jonathan-politzki/company-in-a-box/issues) are open.

::details How this was made
The words are the founder's, dictated on December 13, 2026 and tidied. The first essay is [How I Automated My Entire Company](https://www.jeantechnologies.com/blog/how-i-automated-my-entire-company).

The code under each drop-down marked `core/` is from Jean's private repository as it stood that day, trimmed and lightly simplified for length. The code marked `src/` is from Company in a Box and links to the public file.

The counts compare the last commit before noon on December 1 with the main branch on December 13. Lines of engine code are every `.mjs` file under `core/`, tests included. Tools are counted by the engine's own `tools` command.

The recording in the computer-use figure is real and sped up. It was made on a copy of the engine's desktop on a laptop, with a model choosing each action from the screen, on our own contact page, and nothing was submitted.

The voice agent on sales calls is an idea, not something running. The new brain was deployed on December 13, 2026 and had not been switched on when this was written.
::end
