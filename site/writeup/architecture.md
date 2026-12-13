---
title: The Architecture of an Automated Company
deck: Build the company so it gets better every time the models do. The map, the choice underneath it, and why computer use matters.
author: Jonathan Politzki
date: 2026-12-13
slug: architecture-of-an-automated-company
---

On December 1 I wrote [How I Automated My Entire Company](https://www.jeantechnologies.com/blog/how-i-automated-my-entire-company). That essay had one simple picture of the company. This is the same picture opened up: everything that is actually inside it, and what I learned building it.

My goal is to never open a piece of legacy software again. I want to work with the whole company the way I work with a codebase. I say what I want, agents do it, and I review what they did.

**The way to get there is to build the company so that when the models get better, the company gets better.** Hand the model as much of the deciding as you can, and write as few rules as you can. In AI research this is called the bitter lesson. I think it is now the right way to design a company.

An open version you can run is [Company in a Box](https://github.com/jonathan-politzki/company-in-a-box). It is in progress, and contributions are welcome.

## The whole system

::fig system | Everything on it is running today, except the part marked as being built.

Read it left to right. The **senses** hear what happens: 39 kinds of event, from a sign-up to a competitor's review. The **brain** decides what each one means. Whatever it wants to do outward goes through **the gate**. The **hands** carry it out, across 251 tools and, for anything with no API, a computer. **Memory** keeps every person, every conversation and everything that was done. Under all of it are the **reflexes** that stop it.

The senses and the memory are plumbing. The two hard questions are in the middle and on the right: **how the brain decides, and what the hands can reach.** The rest of this is about those two.

## How the brain decides

There are three ways to build the brain. I went back and forth between them.

::fig spectrum | The question is how much the model decides, and how much you decided for it in advance.

**A workflow.** You draw the steps and a model fills in one of them. Cheap and predictable. It does only what you drew.

**A harness.** Rules route each job to a model in a box: this skill, these tools, 40 calls, 1 dollar. Safe and easy to measure. Every new kind of work is new code.

**Goals.** A model reads everything. Agents get a goal and every tool, and they decide what to do. It costs more and it is harder to predict. It is also the only one that gets better by itself.

| | A workflow | A harness | Goals |
|---|---|---|---|
| Who decides what to do | You, in advance | Your rules, then the model | The model |
| Cost per decision | Lowest | Low, and capped | Highest |
| A case nobody planned for | Dropped | Dropped or misrouted | Handled |
| When a better model ships | Nothing changes | A little better | The whole company gets better |
| What you maintain | The flowchart | The rules and the boxes | The goals and the limits |

## What I built first, and where it stopped

I built the harness. An event routes to a skill. Each job runs as one boxed session with a tool-call cap, a dollar budget and no browser. It works, and it runs 90 scheduled jobs.

::stats December 1 to December 13, 2026. Counted from the repository.
31,000 | 82,000 | lines of engine code
49 | 74 | outside systems connected
43 | 58 | skills
45 | 90 | scheduled jobs
::end

I used to read those numbers as progress. Now I read the first one as the problem. Every new kind of work was a new module. Leads were graded by rules I wrote. A brief was a few excerpts I picked. **The model was never what held it back. My rules were.**

The clearest sign came from outside the engine. Claude in its own desktop app, with a browser, was doing real work that my engine's sessions could not do, because I had boxed them into 40 tool calls and no screen.

> A harness is a bet that the model will stay as weak as it is today.

## What I am building now

::fig brain | The brain, from the drawing above. The harness is the top lane. The goals are the lane under it.

Everything the company sees goes into one log, whole. A cheap model reads every item, with no sampling. Then agents get a goal and every tool. A goal says what to achieve and how success shows up in the log. It does not say how.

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

When a better model ships, nothing here is rewritten. The same goals get done better.

::note Where this stands on December 13, 2026. This rebuild is on a branch. Its tests pass on invented records. It has not yet run on live data, and the old jobs keep running beside it until it has.

## What the hands can reach: computer use

An API lets an agent do what someone decided in advance to allow. **A computer lets it do anything an API cannot.**

This is the part that gets me to my goal. If an agent can use the software, I never have to.

Most of the software a company touches has no API for the thing you need that day. Fill in a vendor's form. Set up an ad account. Post somewhere that only has a website. Use a tool we pay for that never built an integration. Each of those used to wait on me.

I wrote 251 tools by hand. Each one is a small harness: one system, one action, decided in advance. Computer use is the general version. It is the same lesson, for the hands this time.

::fig computer | The agent sees the screen and chooses one action. Then it looks again.

Each agent gets a real desktop on the server, with a real browser on a real screen. I sign in once, by hand, and the sign-in is kept. The model is sent a screenshot and answers with one action: click here, type this, scroll. I can watch it live and take the mouse. Anything that reaches a person still stops at the send gate. Every step is kept.

```text file="<engine home>/trajectories/<day>/<run id>/" label="What one run leaves behind"
meta.json      run identity, task, model, cost, outcome, reward, trainable
steps.jsonl    timestamped actions, arguments, observations, URLs, frame hashes
frames/        content-addressed screenshots, deduplicated
rewards.jsonl  delayed business outcomes: a confirmed send, my edit, a reply
```

I first built my own browser agent. The model maker's own computer-use tool was better, so the engine uses that. It was the same mistake in miniature.

| | A tool | A computer |
|---|---|---|
| What it can reach | One system, one action | Anything on a screen |
| To add a new thing | Write and test code | Describe the task |
| Speed | Milliseconds | Seconds per step |
| Cost | Close to nothing | A model call per step |
| When a better model ships | Nothing changes | Faster and more reliable |

So the order is simple. A tool when one exists. A computer when one does not. And when the same computer task keeps coming back, the agent writes a tool for it and tests it.

```js file="core/tools/exa.mjs" label="A whole tool: the web search"
export default {
  name: "exa", kind: "tool",
  about: "Web search for a skill: one recent, true, specific fact about a company.",
  env: [{ name: "EXA_API_KEY", required: true, about: "dashboard.exa.ai, API keys." }],
  reads: ["search", "recent"],
  actions: {
    /** { query, n? } -> up to 5 results, each with a title, an address, a date and its first 700 characters. */
    async search(input, ctx) {
      const query = str(input.query);
      if (!query) throw new Error("search needs { query }");
      const r = await call(ctx, {
        url: "https://api.exa.ai/search", method: "POST",
        keyEnv: "EXA_API_KEY", fixtureName: "exa.search",
        headers: { "x-api-key": env("EXA_API_KEY") },
        body: { query, numResults: Math.min(Number(input.n) || 4, 5), contents: { text: { maxCharacters: 700 } } },
      });
      return (r.results || []).map((x) => ({
        title: x.title, url: x.url, published: x.publishedDate, text: String(x.text || "").slice(0, 700),
      }));
    },
  },
};
```

::note Where this stands. One task on one desktop works. Ten desktops at once is what I am working on now.

## What stays code

One kind of rule survives all of this: a limit. How many messages go out. Who must never be contacted. What the dollar ceiling is. When everything stops.

A smarter model does not make limits unnecessary. It does more, so they matter more. And an agent that keeps going will in time talk itself past a limit written in prose.

::fig hands | The gate and the hands, from the drawing above. Every outward action, on every channel, passes this one function.

- **The send gate.** An agent never sends. It proposes, and the gate checks.
- **One ledger of limits** for every channel and account, by day, by hour and by the gap between actions.
- **Circuit breakers** in front of every outside service. 3 failures in 10 minutes and it stops calling.
- **A stop switch** that holds everything.
- **My approval,** which starts on every action, then only on an action unlike what I have approved before, then on none.

An agent that reads the internet can be talked into things. So it never holds a key, and the only thing it can do outward is ask the gate.

```js file="core/engine/breakers.mjs" label="What happens when a call fails"
export const RULES = { failures: 3, window_minutes: 10, cooldown_minutes: 5, max_cooldown_minutes: 360 };

/** A call failed. Counts toward opening; leaves a breaker a person must reset exactly as it is. */
fail(name, message) {
  return this.change(name, (b) => {
    if (b.manual) return null;
    const now = this.now(), recent = b.lastFailureAt && now - new Date(b.lastFailureAt) < RULES.window_minutes * 60_000;
    const failures = (b.state === "closed" && !recent ? 0 : b.failures || 0) + 1;
    if (b.state === "half-open" || failures >= RULES.failures) {
      const trips = (b.trips || 0) + 1;
      const minutes = Math.min(RULES.cooldown_minutes * 2 ** (trips - 1), RULES.max_cooldown_minutes);
      return { state: "open", failures, trips, reason: String(message).slice(0, 200),
               openedAt: now.toISOString(), retryAt: new Date(now.getTime() + minutes * 60_000).toISOString() };
    }
    return { ...b, state: "closed", failures, lastFailureAt: now.toISOString() };
  });
}
```

## Run it yourself: Company in a Box

Jean's engine is private because it is wired to one company's accounts. [Company in a Box](https://github.com/jonathan-politzki/company-in-a-box) is the same idea in the open, for any company. It is MIT licensed, it runs on one machine with one model key, and it is in progress.

```sh open
export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY / GEMINI_API_KEY, or none for local Ollama
pip install git+https://github.com/jonathan-politzki/company-in-a-box.git
companyos up --auto
```

| The idea | In Jean's engine | In Company in a Box |
|---|---|---|
| Models read everything, agents get goals | The rebuild, on a branch | `src/house/` |
| Hands for anything with no API | Desktops on the server | A computer-use seat, `src/house/computer-seat.ts` |
| No outside action happens twice | A draft is claimed before it sends | The effects ledger, `src/core/effects.ts` |
| Nothing leaves without authority | The send gate | One approval rule, `src/core/gate.ts` |

The effects ledger is the part I would copy first. Before any call to the outside world, a row is written under a key that names the exact action. A retry with the same key returns the stored result and does nothing. When a process dies in the middle of a send, the ledger marks it uncertain and stops until a person has looked. **It never guesses about a send.**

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

It is not finished. Its [architecture document](https://github.com/jonathan-politzki/company-in-a-box/blob/main/docs/ARCHITECTURE.md) lists the seams that are still open, and that list is a good place to start.

**Contributions are welcome,** in two forms. Build a company, export it as a `company.yaml` with no personal data and no keys, and publish it for others to fork. Or work on the core. The [contributing guide](https://github.com/jonathan-politzki/company-in-a-box/blob/main/.github/CONTRIBUTING.md) has the rules, and the [issues](https://github.com/jonathan-politzki/company-in-a-box/issues) are open.

::details How this was made
The code under each drop-down marked `core/` is from Jean's private repository as it stood on December 13, 2026, trimmed and lightly simplified for length. The logic is unchanged. The code marked `src/` is from Company in a Box and links to the public file.

The counts compare the last commit before noon on December 1 with the main branch on December 13. Lines of engine code are every `.mjs` file under `core/`, tests included. Outside systems are the integrations named in the engine's config. Tools are counted by the engine's own `tools` command.

The rebuild is described from its branch and its design document. It has not run on live data.
::end
