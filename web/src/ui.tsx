// Small shared pieces. Everything that came from a model, the web or a reply
// is rendered as React text children, never as HTML.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, post } from './api';
import type { Effect, Test, TestFlags } from './api';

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
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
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
  const re = /(?:^|\s)([A-Z][A-Za-z]{2,20}) (\d{1,3})\/(\d{1,3}):\s/g;
  const marks = [...body.matchAll(re)];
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

const STAGE_SHORT: Record<string, string> = {
  research: 'Research',
  hypothesize: 'Hypothesis',
  panel: 'Panel',
  screen: 'Score',
  awaiting_capacity: 'Queue',
  page: 'Page',
  prospects: 'People',
  outreach: 'Drafts',
  awaiting_approval: 'Approval',
  send: 'Send',
  signal: 'Signal',
  learn: 'Learn',
};

/** Where a test is in its loop: one segment per stage, filled up to the current one. The two narrow ones are waits. */
export function StageStrip({ test, labels = false }: { test: Test & Partial<TestFlags>; labels?: boolean }) {
  // A finished desk check stands at the gate after scoring, waiting for a person instead of for a place.
  const deskDone = test.stage === 'desk_done';
  const at = TRACK.indexOf((deskDone ? 'awaiting_capacity' : test.stage) as (typeof TRACK)[number]);
  const done = test.stage === 'concluded';
  const tone = done ? `v-${test.verdict ?? 'inconclusive'}` : test.status === 'paused' ? 'is-paused' : '';
  return (
    <div className={`strip ${tone} ${labels ? 'strip-labelled' : ''}`} role="img" aria-label={`Stage: ${STAGE_NAME[test.stage] ?? test.stage}`}>
      {TRACK.map((s, i) => {
        const state = done ? 'past' : i < at ? 'past' : i === at ? 'now' : 'ahead';
        const live = state === 'now' && test.running;
        return (
          <span key={s} className={`seg seg-${state} ${deskDone && s === 'awaiting_capacity' ? 'seg-gate seg-you' : (GATES[s] ?? '')} ${live ? 'seg-live' : ''}`}>
            {labels && <span className="seg-label">{STAGE_SHORT[s]}</span>}
          </span>
        );
      })}
    </div>
  );
}

const VERDICT_NAME: Record<string, string> = { pull: 'Pull', no_pull: 'No pull', inconclusive: 'Inconclusive' };

/** The one-line answer to "what is this test doing". */
export function StateTag({ test }: { test: Test & TestFlags }) {
  if (test.status === 'concluded') {
    const v = test.verdict ?? 'inconclusive';
    return <span className={`tag tag-${v}`}>{VERDICT_NAME[v]}</span>;
  }
  if (test.needsReason === 'approval') {
    return (
      <a className="tag tag-needs" href="#/approvals">
        Needs your approval
      </a>
    );
  }
  if (test.needsReason === 'uncertain_effect') {
    return (
      <a className="tag tag-needs" href={`#/tests/${test.slug}`}>
        Needs you: check an action
      </a>
    );
  }
  if (test.needsReason === 'paused') {
    return (
      <a className="tag tag-needs" href={`#/tests/${test.slug}`}>
        Stopped, needs you
      </a>
    );
  }
  if (test.needsReason === 'desk_done') {
    return (
      <a className="tag tag-needs" href={`#/tests/${test.slug}`}>
        Desk check done: read it
      </a>
    );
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
export function TakeoffTag() {
  return <span className="tag tag-takeoff">Took off</span>;
}

export function Spend({ spent, budget }: { spent: number; budget: number }) {
  const pct = budget > 0 ? Math.min(100, (spent / budget) * 100) : 0;
  return (
    <span className="spend">
      <span className="spend-text">
        <b>{money(spent)}</b> of {money(budget)}
      </span>
      <span className={`meter ${pct >= 100 ? 'meter-full' : ''}`} aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </span>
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

export function Problem({ error }: { error: ApiError | Error | null }) {
  if (!error) return null;
  return (
    <p className="problem" role="alert">
      {error.message}
    </p>
  );
}

/** Runs an async action, showing a busy state and any error next to the control that caused it. */
export function useAction(): { busy: boolean; error: Error | null; run: (fn: () => Promise<unknown>) => Promise<boolean>; clear: () => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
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

/** An email, laid out the way a mail client shows one, with the text exactly as it would go out. */
export function EmailPreview({
  to,
  subject,
  body,
  meta,
}: {
  to: ReactNode;
  subject: string | null;
  body: string;
  meta?: ReactNode;
}) {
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
            onClick={() =>
              void action.run(async () => {
                await post(`/tests/${test.id}/resume`);
                onDone();
              })
            }
          >
            Resume the test
          </button>
        )}
        <Problem error={action.error} />
      </div>
    );
  }

  return (
    <form
      className="resolve"
      onSubmit={(e) => {
        e.preventDefault();
        if (!outcome || badJson) return;
        void action.run(async () => {
          const r = await post<Resolved>('/effects/resolve', { key: effect.key, outcome, response: parsed });
          if (r.test && r.test.status === 'paused') setAfter(r);
          else onDone();
        });
      }}
    >
      <h3>Check first</h3>
      <p className="resolve-check">{effect.check}</p>
      {effect.request && (
        <details className="fold">
          <summary>What Pivot asked for</summary>
          <pre className="log">{effect.request}</pre>
        </details>
      )}
      <fieldset className="choices">
        <legend>What you found</legend>
        <label className="choice">
          <input type="radio" name={`outcome-${effect.id}`} checked={outcome === 'done'} onChange={() => setOutcome('done')} />
          <span>It happened</span>
        </label>
        <label className="choice">
          <input type="radio" name={`outcome-${effect.id}`} checked={outcome === 'failed'} onChange={() => setOutcome('failed')} />
          <span>It did not happen</span>
        </label>
      </fieldset>
      {outcome === 'done' && (
        <label className="field">
          <span>What it produced, as JSON, if a later step needs it (an id, for example). Leave empty if you are not sure.</span>
          <textarea rows={2} value={result} onChange={(e) => setResult(e.target.value)} spellCheck={false} className="mono" placeholder='{"id": "…"}' />
          {badJson && <span className="problem-inline">That is not valid JSON.</span>}
        </label>
      )}
      {outcome === 'done' && <p className="muted">Pivot records it as done and never does it again.</p>}
      {outcome === 'failed' && <p className="muted">Pivot does it again the next time the test runs.</p>}
      <div>
        <button className="btn btn-needs" type="submit" disabled={!outcome || badJson || action.busy}>
          {action.busy ? 'Recording…' : outcome === 'failed' ? 'Record that it did not happen' : 'Record that it happened'}
        </button>
      </div>
      <Problem error={action.error} />
    </form>
  );
}

/** The ledger: everything Pivot did outside, newest first, with any unknown outcome opened up. */
export function EffectList({ effects, onChange, showTest = false }: { effects: Effect[]; onChange: () => void; showTest?: boolean }) {
  return (
    <ul className="effects">
      {effects.map((e) => (
        <li key={e.id} className={`effect effect-${e.status}`}>
          <div className="effect-head">
            <span className={`tag tag-e-${e.status}`}>{EFFECT_STATUS[e.status] ?? e.status}</span>
            <b>{effectName(e)}</b>
            {showTest && e.test?.slug && (
              <span>
                for <a href={`#/tests/${e.test.slug}`}>{e.test.idea ?? e.test.slug}</a>
              </span>
            )}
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
