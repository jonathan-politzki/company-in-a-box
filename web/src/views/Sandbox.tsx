// The test drawn as a small shop going up on a street. Every part of the
// picture stands for something Pivot really has: the plot is the research, the
// plans are the hypothesis, the shopfront is the landing page, the people on
// the pavement are the prospects, the posters are the pitches. Nothing is drawn
// that the test does not have yet, except as a dashed outline of what is being
// made right now.
import type { TestDetail } from "../api";
import { count, plural, TRACK } from "../ui";
import type { Tab } from "./TestDetail";

type Stage = (typeof TRACK)[number];

/** Each stage in shop terms: what is happening, what it left behind, and where to read the real thing. */
const STEPS: Record<
  Stage,
  { doing: string; done: string; todo: string; tab: Tab }
> = {
  research: {
    doing: "Surveying the market",
    done: "Surveyed the market",
    todo: "Survey the market",
    tab: "research",
  },
  hypothesize: {
    doing: "Drawing up the plans",
    done: "Drew up the plans",
    todo: "Draw up the plans",
    tab: "hypothesis",
  },
  panel: {
    doing: "Asking a synthetic panel",
    done: "Asked a synthetic panel",
    todo: "Ask a synthetic panel",
    tab: "desk",
  },
  screen: {
    doing: "Getting the plans checked",
    done: "Plans checked",
    todo: "Get the plans checked",
    tab: "overview",
  },
  awaiting_capacity: {
    doing: "Waiting for a place on the street",
    done: "Got a place on the street",
    todo: "Get a place on the street",
    tab: "overview",
  },
  page: {
    doing: "Putting up the shopfront",
    done: "Put up the shopfront",
    todo: "Put up the shopfront",
    tab: "page",
  },
  prospects: {
    doing: "Finding people to invite",
    done: "Found people to invite",
    todo: "Find people to invite",
    tab: "people",
  },
  outreach: {
    doing: "Writing the invitations",
    done: "Wrote the invitations",
    todo: "Write the invitations",
    tab: "outreach",
  },
  awaiting_approval: {
    doing: "Waiting for you to say go",
    done: "You said go",
    todo: "You say go",
    tab: "outreach",
  },
  send: {
    doing: "Sending the invitations",
    done: "Sent the invitations",
    todo: "Send the invitations",
    tab: "outreach",
  },
  signal: {
    doing: "Seeing who comes in",
    done: "Saw who came in",
    todo: "See who comes in",
    tab: "outreach",
  },
  learn: {
    doing: "Deciding what to change",
    done: "Decided what to change",
    todo: "Decide what to change",
    tab: "hypothesis",
  },
};

const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;

function Person({
  x,
  y,
  tone,
}: {
  x: number;
  y: number;
  tone: "plain" | "yes" | "ghost";
}) {
  return (
    <g
      className={`sb-person sb-person-${tone} ${tone === "ghost" ? "sb-ghost" : "sb-part"}`}
      transform={`translate(${x} ${y})`}
    >
      <circle cx="0" cy="-34" r="7" />
      <path d="M-9 0v-14a9 9 0 0 1 18 0v14z" />
    </g>
  );
}

export function Sandbox({ d, go }: { d: TestDetail; go: (tab: Tab) => void }) {
  const t = d.test;
  const m = d.metrics;
  const concluded = t.status === "concluded";
  const paused = t.status === "paused";
  // A finished desk check stands where a test waits for a place: everything before it is done.
  const deskDone = t.stage === "desk_done";
  const at = concluded
    ? TRACK.length
    : TRACK.indexOf((deskDone ? "awaiting_capacity" : t.stage) as Stage);
  const now = concluded ? null : (TRACK[at] ?? null);
  const making = (s: Stage) => now === s && !paused;

  const hasNotes = d.notes.length > 0;
  const hasPlans = d.hypotheses.length > 0;
  const hasShop = !!d.page;
  const score = d.portfolio.deskScore;
  const shown = Math.min(Math.max(d.prospects.length, m.prospects), 10);
  const yes = Math.min(m.positive + m.signups, shown);
  const open = m.sent > 0 && !concluded;
  const tookOff = !!d.portfolio.takeoffAt;
  const shut = concluded && t.verdict !== "pull";

  const headline = concluded
    ? t.verdict === "pull"
      ? "Open for business. People came in."
      : t.verdict === "no_pull"
        ? "Closed. Nobody came in."
        : "Closed without a clear answer."
    : paused
      ? "Building has stopped"
      : deskDone
        ? "Plans checked. Nothing built, nothing sent."
        : now
        ? `${STEPS[now].doing}${t.running ? "…" : ""}`
        : "Getting started";

  const facts: Partial<Record<Stage, string>> = {
    research: hasNotes ? plural(d.notes.length, "note") : undefined,
    hypothesize: hasPlans ? "who it is for" : undefined,
    panel: d.panel?.size
      ? `${plural(d.panel.size, "made-up respondent")}`
      : undefined,
    screen: score == null ? undefined : `${Math.round(score)} of 100`,
    page: d.page ? clip(d.page.title, 28) : undefined,
    prospects:
      m.prospects > 0 ? plural(m.prospects, "person", "people") : undefined,
    outreach:
      d.variants.length > 0
        ? plural(d.variants.length, "pitch", "pitches")
        : undefined,
    send:
      m.sent > 0
        ? `${count(m.sent)} sent`
        : m.dryRun > 0
          ? `${count(m.dryRun)} dry run`
          : undefined,
    signal:
      m.sent > 0
        ? `${count(m.positive)} positive, ${plural(m.signups, "sign-up")}`
        : undefined,
  };

  return (
    <section
      className={`sb ${paused ? "sb-paused" : ""} ${shut ? "sb-shut" : ""}`}
      aria-labelledby="sb-h"
    >
      <div className="sb-head">
        <h2 id="sb-h">{headline}</h2>
        <p className="muted">
          {concluded
            ? t.verdict_reason
            : paused
              ? "It picks up where it left off when you resume."
              : d.waiting}
        </p>
      </div>

      <div className="sb-body">
        <svg
          className="sb-scene"
          viewBox="40 20 680 260"
          role="img"
          aria-label={`A shop being built for this idea. ${headline}`}
        >
          {/* the street */}
          <path
            className="sb-cloud"
            d="M560 62a16 16 0 0 1 30-6 20 20 0 0 1 38 6 13 13 0 0 1-2 26h-64a13 13 0 0 1-2-26z"
          />
          <g className="sb-tree">
            <rect x="86" y="206" width="8" height="44" rx="2" />
            <circle cx="90" cy="186" r="30" />
          </g>
          <path className="sb-ground" d="M20 250h680" />
          <path className="sb-kerb" d="M20 268h680" />

          {/* research: the plot is staked out */}
          {!hasShop && (hasNotes || making("research")) && (
            <g className={hasNotes ? "sb-part sb-plot" : "sb-ghost sb-plot"}>
              <path d="M250 250v-26M470 250v-26" />
              <path className="sb-string" d="M250 230h220" />
              <path
                className="sb-flag"
                d="M250 224l14 5-14 5zM470 224l14 5-14 5z"
              />
            </g>
          )}

          {/* hypothesis: the plans, as an outline of what will stand here */}
          {!hasShop &&
            (hasPlans || making("hypothesize") || making("page")) && (
              <g
                className={`sb-plans ${making("hypothesize") || making("page") ? "sb-ghost" : "sb-part"}`}
              >
                <path d="M250 250V120h220v130M240 120V86h240v34M270 220v-60h110v60zM400 250v-85h50v85" />
              </g>
            )}

          {/* desk score: the inspector's sign */}
          {(score != null || making("screen")) && (
            <g
              className={
                score == null ? "sb-ghost sb-score" : "sb-part sb-score"
              }
            >
              <path d="M172 250v-62" />
              <circle cx="172" cy="162" r="27" />
              {score != null && (
                <text x="172" y="170" textAnchor="middle">
                  {Math.round(score)}
                </text>
              )}
            </g>
          )}

          {/* the landing page: the shopfront */}
          {d.page && (
            <g className="sb-part sb-shop">
              <rect
                className="sb-wall"
                x="250"
                y="120"
                width="220"
                height="130"
              />
              <rect
                className="sb-board"
                x="240"
                y="84"
                width="240"
                height="36"
                rx="4"
              />
              <text className="sb-name" x="360" y="108" textAnchor="middle">
                {clip(d.page.title, 24)}
              </text>
              <path className="sb-awning" d="M244 120h232l10 26H234z" />
              <path
                className="sb-stripes"
                d="M282 120l-6 26M320 120l-3 26M360 120v26M400 120l3 26M438 120l6 26"
              />
              <rect
                className="sb-glass"
                x="270"
                y="160"
                width="110"
                height="60"
                rx="3"
              />
              <rect
                className="sb-door"
                x="400"
                y="165"
                width="50"
                height="85"
                rx="3"
              />
              <circle className="sb-knob" cx="441" cy="212" r="2.5" />
              <g className={open ? "sb-open" : "sb-closed"}>
                <rect x="407" y="180" width="36" height="15" rx="3" />
                <text x="425" y="191" textAnchor="middle">
                  {open ? "Open" : "Closed"}
                </text>
              </g>
            </g>
          )}

          {/* the pitches: posters in the window */}
          {hasShop &&
            (d.variants.length > 0
              ? d.variants.slice(0, 3).map((v, i) => (
                  <g
                    key={v.id}
                    className={`sb-part sb-poster ${v.status === "retired" ? "sb-poster-off" : ""}`}
                    style={{ animationDelay: `${i * 120}ms` }}
                  >
                    <rect
                      x={279 + i * 32}
                      y="168"
                      width="26"
                      height="36"
                      rx="2"
                    />
                    <text x={292 + i * 32} y="191" textAnchor="middle">
                      {clip(v.label, 2)}
                    </text>
                  </g>
                ))
              : making("outreach") && (
                  <g className="sb-ghost sb-poster">
                    <rect x="279" y="168" width="26" height="36" rx="2" />
                    <rect x="311" y="168" width="26" height="36" rx="2" />
                    <rect x="343" y="168" width="26" height="36" rx="2" />
                  </g>
                ))}

          {/* the prospects: people on the pavement. Green ones answered yes or signed up. */}
          {shown > 0
            ? Array.from({ length: shown }, (_, i) => (
                <Person
                  key={i}
                  x={508 + (i % 5) * 38 + (i >= 5 ? 19 : 0)}
                  y={i >= 5 ? 268 : 250}
                  tone={i < yes ? "yes" : "plain"}
                />
              ))
            : making("prospects") &&
              [0, 1, 2].map((i) => (
                <Person key={i} x={520 + i * 44} y={250} tone="ghost" />
              ))}

          {/* sending: invitations on their way */}
          {making("send") && (
            <g className="sb-mail">
              {[0, 1, 2].map((i) => (
                <g key={i} style={{ animationDelay: `${i * 500}ms` }}>
                  <rect x="452" y="150" width="20" height="14" rx="2" />
                  <path d="M452 151l10 7 10-7" />
                </g>
              ))}
            </g>
          )}

          {/* takeoff: the flag goes up */}
          {tookOff && hasShop && (
            <g className="sb-part sb-takeoff">
              <path d="M360 84V40" />
              <path className="sb-pennant" d="M360 40l34 10-34 10z" />
            </g>
          )}
        </svg>

        <ol className="sb-steps">
          {TRACK.map((s, i) => {
            const state =
              i < at
                ? "done"
                : i === at
                  ? paused
                    ? "stopped"
                    : "doing"
                  : "todo";
            return (
              <li key={s} className={`sb-step sb-step-${state}`}>
                <button
                  type="button"
                  onClick={() => go(STEPS[s].tab)}
                  disabled={state === "todo"}
                >
                  <span className="sb-mark" aria-hidden="true" />
                  <span className="sb-step-name">
                    {state === "done"
                      ? STEPS[s].done
                      : state === "todo"
                        ? STEPS[s].todo
                        : STEPS[s].doing}
                    <span className="sr-only">
                      {state === "done"
                        ? ", done"
                        : state === "doing"
                          ? ", in progress"
                          : state === "stopped"
                            ? ", stopped"
                            : ", not started"}
                    </span>
                  </span>
                  {state !== "todo" && facts[s] && (
                    <span className="sb-fact">{facts[s]}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
