// Small shared pieces. Everything that came from a model, the web or a reply
// is rendered as React text children, never as HTML.
import { useState } from 'react';
import type { FormHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { ApiError, post } from './api';
import type { Effect, NeedsReason, Test, TestFlags } from './api';

export const money = (n: number): string => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const count = (n: number): string => n.toLocaleString();
/** A rate as a percentage: one decimal under 10%, none above. */
export function percent(x: number | null | undefined): string {
  if (x == null) return '';
  if (x > 0 && x < 0.0005) return 'under 0.1%';
  const p = x * 100;
  return `${p < 9.95 ? Number(p.toFixed(1)) : Math.round(p)}%`;
}
export const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;

export function timeAgo(iso: string | null): string {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 0) return until(iso);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function until(iso: string): string {
  const s = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  if (s <= 0) return 'now';
  if (s < 3600) return `in ${Math.max(1, Math.floor(s / 60))} min`;
  if (s < 86400) return `in ${Math.floor(s / 3600)} h`;
  return `in ${Math.floor(s / 86400)} d`;
}

/** "42 s", "7 min", "3 h": how long something has waited. */
export function span(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} d`;
}

export const dateTime = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

/** Only http and https links are ever made clickable. */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function ExternalLink({ href, children }: { href: string | null | undefined; children: ReactNode }) {
  const safe = safeHref(href);
  if (!safe) return <span>{children}</span>;
  return <a href={safe} target="_blank" rel="noopener noreferrer">{children}</a>;
}

// ---------- opening a new test ----------

/** Ideas started in this session, by slug: lets a new test's page open on its idea at once. */
export const started = new Map<string, string>();

/**
 * Go to a new test's page. With `morph`, where the browser can, the idea typed
 * moves across and becomes the page's title, so the box visibly turns into the test.
 */
export function openTest(test: { slug: string; idea: string }, morph = false) {
  started.set(test.slug, test.idea);
  const go = () => {
    window.location.hash = `#/tests/${test.slug}`;
  };
  const doc = document as Document & { startViewTransition?: (cb: () => Promise<void>) => unknown };
  if (!morph || !doc.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return go();
  doc.startViewTransition(
    () =>
      new Promise<void>((done) => {
        go();
        // The route changes on the hashchange event; give React two frames to draw the test page.
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );
}

// ---------- the desk score ----------

export interface DeskPart {
  name: string;
  score: number;
  of: number;
  text: string;
}

/**
 * The desk score's reason is one paragraph: a headline, then "Buyer 13/25: ..."
 * for each thing scored, then the notes it cites. Split it so the parts can be
 * read; anything that does not fit that shape is shown as written.
 */
export function parseDesk(reason: string): { headline: string; parts: DeskPart[]; sources: { id: string; url: string | null }[] } | null {
  const at = reason.lastIndexOf(' Notes: ');
  const body = at >= 0 ? reason.slice(0, at) : reason;
  const tail = at >= 0 ? reason.slice(at + 8) : '';
  const marks = [...body.matchAll(/(?:^|\s)([A-Z][A-Za-z]{2,20}) (\d{1,3})\/(\d{1,3}):\s/g)];
  if (marks.length < 2) return null;
  const parts = marks.map((m, i) => ({
    name: m[1],
    score: Number(m[2]),
    of: Number(m[3]),
    text: body.slice(m.index! + m[0].length, i + 1 < marks.length ? marks[i + 1].index! : body.length).trim(),
  }));
  if (parts.some((p) => !(p.of > 0) || p.score > p.of)) return null;
  const entries = tail ? tail.split('; ') : [];
  // The server cuts the list of notes at a fixed length, so its last entry may be half a link.
  if (at >= 0 && reason.length - at >= 1200) entries.pop();
  const sources = entries
    .map((e) => {
      const [id, ...rest] = e.trim().split(' ');
      return { id, url: safeHref(rest.join(' ')) };
    })
    .filter((x) => /^n\d+$/.test(x.id));
  return { headline: body.slice(0, marks[0].index!).trim(), parts, sources };
}

// ---------- the stage strip ----------

export const TRACK = ['research', 'hypothesize', 'panel', 'screen', 'awaiting_capacity', 'page', 'prospects', 'outreach', 'awaiting_approval', 'send', 'signal', 'learn'] as const;
/** The two waits: one for a place in the market, one for a person. */
const GATES: Record<string, string> = { awaiting_capacity: 'seg-gate seg-queue', awaiting_approval: 'seg-gate seg-you' };

export const STAGE_NAME: Record<string, string> = {
  research: 'Researching the space',
  hypothesize: 'Writing the hypothesis',
  panel: 'Asking a synthetic panel',
  screen: 'Scoring the idea',
  desk_done: 'Desk check done, waiting for you',
  awaiting_capacity: 'Scored, waiting for a place in the market',
  page: 'Building the page',
  prospects: 'Finding people',
  outreach: 'Drafting outreach',
  awaiting_approval: 'Waiting for your approval',
  send: 'Sending',
  signal: 'Collecting replies',
  learn: 'Deciding what to change',
  concluded: 'Concluded',
};

export const stageName = (stage: string) => STAGE_NAME[stage] ?? stage;

/** Where a test is in its loop: one segment per stage, filled up to the current one. The two narrow ones are waits. */
export function StageStrip({ test }: { test: Test & Partial<TestFlags> }) {
  // A finished desk check stands at the gate after scoring, waiting for a person instead of for a place.
  const deskDone = test.stage === 'desk_done';
  const at = TRACK.indexOf((deskDone ? 'awaiting_capacity' : test.stage) as (typeof TRACK)[number]);
  const done = test.stage === 'concluded';
  const tone = done ? `v-${test.verdict ?? 'inconclusive'}` : test.status === 'paused' ? 'is-paused' : '';
  return (
    <div className={`strip ${tone}`} role="img" aria-label={`Stage: ${stageName(test.stage)}`}>
      {TRACK.map((s, i) => {
        const state = done || i < at ? 'past' : i === at ? 'now' : 'ahead';
        const gate = deskDone && s === 'awaiting_capacity' ? 'seg-gate seg-you' : (GATES[s] ?? '');
        return <span key={s} className={`seg seg-${state} ${gate} ${state === 'now' && test.running ? 'seg-live' : ''}`} />;
      })}
    </div>
  );
}

const VERDICT_NAME: Record<string, string> = { pull: 'Pull', no_pull: 'No pull', inconclusive: 'Inconclusive' };
/** What each reason a test needs a person says, and where it links (null: the test's own page). */
const NEEDS: Record<NeedsReason, [string, string | null]> = {
  approval: ['Needs your approval', '#/approvals'],
  uncertain_effect: ['Needs you: check an action', null],
  paused: ['Stopped, needs you', null],
  desk_done: ['Desk check done: read it', null],
};

/** The one-line answer to "what is this test doing". */
export function StateTag({ test }: { test: Test & TestFlags }) {
  if (test.status === 'concluded') {
    const v = test.verdict ?? 'inconclusive';
    return <span className={`tag tag-${v}`}>{VERDICT_NAME[v]}</span>;
  }
  const need = test.needsReason ? NEEDS[test.needsReason] : undefined;
  if (need) {
    return <a className="tag tag-needs" href={need[1] ?? `#/tests/${test.slug}`}>{need[0]}</a>;
  }
  if (test.status === 'paused') return <span className="tag tag-paused">Paused</span>;
  if (test.running) return <span className="tag tag-running">Running now</span>;
  if (test.stage === 'awaiting_capacity') return <span className="tag tag-quiet">Waiting for a place</span>;
  if (test.nextRunAt && new Date(test.nextRunAt).getTime() > Date.now() + 5000) {
    return <span className="tag tag-quiet">Next check {until(test.nextRunAt)}</span>;
  }
  return <span className="tag tag-quiet">Queued</span>;
}

/** Real responses crossed the bar. */
export const TakeoffTag = () => <span className="tag tag-takeoff">Took off</span>;

export function Spend({ spent, budget }: { spent: number; budget: number }) {
  return (
    <span className="spend">
      <span className="spend-text"><b>{money(spent)}</b> of {money(budget)}</span>
      <Meter value={spent} of={budget} />
    </span>
  );
}

export function Meter({ value, of, wide = false }: { value: number; of: number; wide?: boolean }) {
  const pct = of > 0 ? Math.min(100, (value / of) * 100) : 0;
  return (
    <span className={`meter ${wide ? 'meter-wide' : ''} ${pct >= 100 ? 'meter-full' : ''}`} aria-hidden="true">
      <span style={{ width: `${pct}%` }} />
    </span>
  );
}

// ---------- state, errors and messages ----------

export function Problem({ error }: { error: ApiError | Error | null }) {
  if (!error) return null;
  return <p className="problem" role="alert">{error.message}</p>;
}

/** While a poll has no data yet: its error, or a quiet loading line. */
export const Loading = ({ error, text = 'Loading…' }: { error: Error | null; text?: string }) =>
  error ? <Problem error={error} /> : <p className="muted">{text}</p>;

/** What an action just did, in a sentence. */
export const Said = ({ text }: { text: ReactNode }) =>
  text ? (
    <p className="said" role="status">{text}</p>
  ) : null;

/** Runs an async action, showing a busy state and any error next to the control that caused it. `after` runs on success. */
export function useAction(after?: () => void): {
  busy: boolean;
  error: Error | null;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
  clear: () => void;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      after?.();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, clear: () => setError(null) };
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <p>{children}</p>}
    </div>
  );
}

// ---------- layout pieces ----------

/** A titled section; `n` is the count beside the title. */
export function Block({ id, title, n, className = 'block', children }: { id: string; title: ReactNode; n?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={className} id={id} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>
        {title}
        {n !== undefined && <span className="h-count">{n}</span>}
      </h2>
      {children}
    </section>
  );
}

/** One figure in a `dl`: label, value, then anything else and a small line under it. */
export function Stat(p: { label: ReactNode; value: ReactNode; sub?: ReactNode; className?: string; ddClass?: string; children?: ReactNode }) {
  return (
    <div className={p.className}>
      <dt>{p.label}</dt>
      <dd className={p.ddClass}>{p.value}</dd>
      {p.children}
      {p.sub && <span className="sub">{p.sub}</span>}
    </div>
  );
}

/** Headed paragraphs side by side. A null item is left out. */
export function Grid({ items }: { items: ([string, ReactNode, string?] | null)[] }) {
  return (
    <div className="hyp-grid">
      {items.flatMap((x) => (x ? [x] : [])).map(([h, text, className]) => (
        <div key={h} className={className}>
          <h3>{h}</h3>
          <p>{text}</p>
        </div>
      ))}
    </div>
  );
}
/** What would prove and what would kill a hypothesis, for a Grid. */
export const criteria = (win: ReactNode, kill: ReactNode): [string, ReactNode, string][] => [
  ['Proves it', win, 'crit crit-win'],
  ['Kills it', kill, 'crit crit-kill'],
];

export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** One thing that waits on a person, with the button that goes to it. */
export function Need({ href, button, needs = false, children }: { href: string; button: string; needs?: boolean; children: ReactNode }) {
  return (
    <li className="need">
      <div className="need-what">{children}</div>
      <a className={`btn btn-small ${needs ? 'btn-needs' : ''}`} href={href}>{button}</a>
    </li>
  );
}

// ---------- form pieces ----------

/** A form whose submit never reloads the page. */
export function Form({ onSubmit, ...rest }: Omit<FormHTMLAttributes<HTMLFormElement>, 'onSubmit'> & { onSubmit: () => void }) {
  return (
    <form
      {...rest}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    />
  );
}

/** Pressed-button group: one of a few values. */
export function Seg<T extends string>(p: { label: string; value: T; set: (v: T) => void; options: readonly (readonly [T, ReactNode])[]; wrap?: boolean }) {
  return (
    <div className={`seg-control ${p.wrap ? 'seg-wrap' : ''}`} role="group" aria-label={p.label}>
      {p.options.map(([v, text]) => <button key={v} type="button" aria-pressed={p.value === v} onClick={() => p.set(v)}>{text}</button>)}
    </div>
  );
}

/** A select whose label is read aloud only, unless `shown`. */
export function Select(p: { label: string; value: string; set: (v: string) => void; options: [string, string][]; shown?: boolean; className?: string }) {
  return (
    <label className={`filter-select ${p.className ?? ''}`}>
      <span className={p.shown ? undefined : 'sr-only'}>{p.label}</span>
      <select value={p.value} onChange={(e) => p.set(e.target.value)}>
        {p.options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
      </select>
    </label>
  );
}

/** Radio choices; with `tone`, each choice carries its value as a class. */
export function Choices<T extends string>(p: { legend: string; name: string; value: T; set: (v: T) => void; options: [T, string][]; tone?: boolean }) {
  return (
    <fieldset className="choices">
      <legend>{p.legend}</legend>
      {p.options.map(([v, text]) => (
        <label key={v} className={p.tone ? `choice choice-${v}` : 'choice'}>
          <input type="radio" name={p.name} value={v} checked={p.value === v} onChange={() => p.set(v)} />
          <span>{text}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function MoneyField({ label, ...input }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="field field-inline">
      <span>{label}</span>
      <span className="money-input">
        <span aria-hidden="true">$</span>
        <input type="number" inputMode="decimal" min="0.5" step="0.5" {...input} />
      </span>
    </label>
  );
}

/** A button that asks once more before it acts. `note` shows beside the question. */
export function Confirm(p: { ask: string; yes: string; no?: string; tone?: string; small?: boolean; busy: boolean; onYes: () => Promise<boolean>; note?: ReactNode }) {
  const [on, setOn] = useState(false);
  const size = p.small ? 'btn-small' : '';
  if (!on) {
    return <button className={`btn ${size}`} onClick={() => setOn(true)}>{p.ask}</button>;
  }
  return (
    <>
      <button className={`btn ${p.tone ?? 'btn-primary'} ${size}`} disabled={p.busy} onClick={() => void p.onYes().then((ok) => ok && setOn(false))}>
        {p.yes}
      </button>
      <button className={`btn ${size}`} onClick={() => setOn(false)}>{p.no ?? 'Go back'}</button>
      {p.note}
    </>
  );
}

/** An email, laid out the way a mail client shows one, with the text exactly as it would go out. */
export function EmailPreview({ to, subject, body, meta }: { to: ReactNode; subject: string | null; body: string; meta?: ReactNode }) {
  return (
    <article className="email">
      <dl className="email-head">
        <dt>To</dt>
        <dd>{to}</dd>
        <dt>Subject</dt>
        <dd className="email-subject">{subject || '(no subject)'}</dd>
      </dl>
      {meta && <div className="email-meta">{meta}</div>}
      <div className="email-body">{body}</div>
    </article>
  );
}

// ---------- outside actions ----------

const EFFECT_STATUS: Record<string, string> = { done: 'Done', failed: 'Did not happen', pending: 'In progress', uncertain: 'Outcome unknown' };

/** "instantly.campaign.create" becomes "Instantly: campaign create". */
export function effectName(e: Pick<Effect, 'kind' | 'provider'>): string {
  const rest = e.kind.startsWith(`${e.provider}.`) ? e.kind.slice(e.provider.length + 1) : e.kind;
  return `${e.provider.charAt(0).toUpperCase()}${e.provider.slice(1)}: ${rest.replace(/[._]/g, ' ')}`;
}

type Resolved = { next: string; test: { id: string; slug: string; status: string } | null };

/**
 * Settle an action whose outcome is unknown. The person is told what to look
 * at first; nothing here guesses. Resolving does not resume the test: that is
 * a second, deliberate step.
 */
export function ResolveEffect({ effect, onDone }: { effect: Effect; onDone: () => void }) {
  const [outcome, setOutcome] = useState<'' | 'done' | 'failed'>('');
  const [result, setResult] = useState('');
  const [after, setAfter] = useState<Resolved | null>(null);
  const action = useAction();

  let parsed: unknown = undefined;
  let badJson = false;
  if (outcome === 'done' && result.trim()) {
    try {
      parsed = JSON.parse(result);
    } catch {
      badJson = true;
    }
  }

  if (after) {
    const test = after.test;
    return (
      <div className="resolve resolve-done" role="status">
        <p>{after.next}</p>
        {test && test.status === 'paused' && (
          <button
            className="btn btn-primary btn-small"
            disabled={action.busy}
            onClick={() => void action.run(() => post(`/tests/${test.id}/resume`)).then((ok) => ok && onDone())}
          >
            Resume the test
          </button>
        )}
        <Problem error={action.error} />
      </div>
    );
  }

  const submit = () =>
    action.run(async () => {
      const r = await post<Resolved>('/effects/resolve', { key: effect.key, outcome, response: parsed });
      if (r.test && r.test.status === 'paused') setAfter(r);
      else onDone();
    });
  return (
    <Form className="resolve" onSubmit={() => outcome && !badJson && void submit()}>
      <h3>Check first</h3>
      <p className="resolve-check">{effect.check}</p>
      {effect.request && (
        <details className="fold">
          <summary>What Company in a Box asked for</summary>
          <pre className="log">{effect.request}</pre>
        </details>
      )}
      <Choices
        legend="What you found"
        name={`outcome-${effect.id}`}
        value={outcome}
        set={setOutcome}
        options={[['done', 'It happened'], ['failed', 'It did not happen']]}
      />
      {outcome === 'done' && (
        <label className="field">
          <span>What it produced, as JSON, if a later step needs it (an id, for example). Leave empty if you are not sure.</span>
          <textarea rows={2} value={result} onChange={(e) => setResult(e.target.value)} spellCheck={false} className="mono" placeholder='{"id": "…"}' />
          {badJson && <span className="problem-inline">That is not valid JSON.</span>}
        </label>
      )}
      {outcome === 'done' && <p className="muted">Company in a Box records it as done and never does it again.</p>}
      {outcome === 'failed' && <p className="muted">Company in a Box does it again the next time the test runs.</p>}
      <div>
        <button className="btn btn-needs" type="submit" disabled={!outcome || badJson || action.busy}>
          {action.busy ? 'Recording…' : outcome === 'failed' ? 'Record that it did not happen' : 'Record that it happened'}
        </button>
      </div>
      <Problem error={action.error} />
    </Form>
  );
}

/** The ledger: everything Company in a Box did outside, newest first, with any unknown outcome opened up. */
export function EffectList({ effects, onChange, showTest = false }: { effects: Effect[]; onChange: () => void; showTest?: boolean }) {
  return (
    <ul className="effects">
      {effects.map((e) => (
        <li key={e.id} className={`effect effect-${e.status}`}>
          <div className="effect-head">
            <span className={`tag tag-e-${e.status}`}>{EFFECT_STATUS[e.status] ?? e.status}</span>
            <b>{effectName(e)}</b>
            {showTest && e.test?.slug && <span>for <a href={`#/tests/${e.test.slug}`}>{e.test.idea ?? e.test.slug}</a></span>}
            <span className="muted effect-when">
              {e.costUsd > 0 && <>{money(e.costUsd)}, </>}
              {dateTime(e.createdAt)}
            </span>
          </div>
          {e.error && e.status !== 'done' && <p className="effect-error">{e.error}</p>}
          {e.uncertain && e.check && <ResolveEffect effect={e} onDone={onChange} />}
        </li>
      ))}
    </ul>
  );
}
