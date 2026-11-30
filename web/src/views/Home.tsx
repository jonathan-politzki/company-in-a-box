// The portfolio: drop ideas in, see the funnel, see what took off and what
// waits on you, then the full board. The board is one page of the server's
// scoreboard; sorting, filtering and paging all happen there.
import { useEffect, useMemo, useState } from 'react';
import { rememberStarted } from './TestDetail';
import { DeskOnlyToggle, StartBox } from './Start';
import { KindTag } from '../paths';
import { post, usePoll } from '../api';
import type { Attention, Board, Status, TestSummary, Totals } from '../api';
import { count, Empty, EffectList, Meter, percent, plural, Problem, Spend, STAGE_NAME, StageStrip, StateTag, TakeoffTag, timeAgo, useAction } from '../ui';

// ---------- the idea box ----------

/**
 * Go to a new test's page. Where the browser can, the idea typed here moves
 * across and becomes the page's title, so the box visibly turns into the test.
 */
function openTest(slug: string) {
  const go = () => {
    window.location.hash = `#/tests/${slug}`;
  };
  const doc = document as Document & { startViewTransition?: (cb: () => Promise<void>) => unknown };
  if (!doc.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return go();
  doc.startViewTransition(
    () =>
      new Promise<void>((done) => {
        go();
        // The route changes on the hashchange event; give React two frames to draw the test page.
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );
}


const linesOf = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, '').trim())
    .filter(Boolean);

function IdeaBox({ status, onCreated }: { status: Status | null; onCreated: () => void }) {
  const [text, setText] = useState('');
  const [budget, setBudget] = useState('');
  const [asOne, setAsOne] = useState(false);
  const [deskOnly, setDeskOnly] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const action = useAction();
  const defaultBudget = status?.limits.testBudgetUsd ?? 5;
  const cap = status?.limits.maxBulkIdeas ?? 500;

  const lines = useMemo(() => linesOf(text), [text]);
  // The first spelling of a repeated idea is the one kept.
  const unique = useMemo(() => {
    const seen = new Set<string>();
    return lines.filter((l) => (seen.has(l.toLowerCase()) ? false : (seen.add(l.toLowerCase()), true)));
  }, [lines]);
  const many = lines.length > 1 && !asOne;
  const n = many ? unique.length : text.trim() ? 1 : 0;
  const tooMany = many && unique.length > cap;
  const tooLong = many ? unique.findIndex((l) => l.length > 4000) : text.trim().length > 4000 ? 0 : -1;
  const budgetUsd = budget.trim() === '' ? undefined : Number(budget);

  const submit = () =>
    action.run(async () => {
      setSaid(null);
      if (many) {
        const r = await post<{ created: number; skipped: number }>('/tests/bulk', { ideas: unique, budgetUsd, deskOnly });
        setSaid(
          deskOnly
            ? `Started ${plural(r.created, 'desk check')}. Each is researched, put to a synthetic panel and scored. Nothing is sent; each waits for you to read it.`
            : `Started ${plural(r.created, 'test')}. Each is researched and scored first; the best go to market as places free up.`,
        );
        setText('');
        setBudget('');
        onCreated();
      } else {
        const idea = text.trim();
        const made = await post<{ test: TestSummary }>('/tests', { idea, budgetUsd, deskOnly });
        onCreated();
        rememberStarted(made.test.slug, idea);
        openTest(made.test.slug);
      }
    });

  const ready = n > 0 && !tooMany && tooLong < 0 && !action.busy;

  return (
    <form
      className="idea"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void submit();
      }}
    >
      <label htmlFor="idea-text" className="sr-only">
        Your idea
      </label>
      <textarea
        id="idea-text"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setSaid(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ready) void submit();
        }}
        placeholder="Describe an idea: who it is for and what it does for them."
        autoFocus
        rows={many ? Math.min(12, Math.max(4, lines.length + 1)) : 3}
        aria-describedby="idea-count"
      />
      <p id="idea-count" className="idea-count" aria-live="polite">
        {lines.length > 1 ? (
          many ? (
            <>
              <b>{plural(unique.length, 'idea')}</b>, one per line{lines.length > unique.length ? `, after leaving out ${plural(lines.length - unique.length, 'repeat')}` : ''}. Each becomes its own test.{' '}
              <button type="button" className="linklike" onClick={() => setAsOne(true)}>
                This is one idea
              </button>
            </>
          ) : (
            <>
              <b>1 idea</b> written over {lines.length} lines.{' '}
              <button type="button" className="linklike" onClick={() => setAsOne(false)}>
                Make it {unique.length} ideas, one per line
              </button>
            </>
          )
        ) : (
          <span className="muted">To start many at once, paste a list with one idea on each line.</span>
        )}
      </p>
      {tooMany && (
        <p className="problem">
          That is {count(unique.length)} ideas. Start at most {count(cap)} at a time here, or use <code>pivot import &lt;file&gt;</code> for a longer list.
        </p>
      )}
      {tooLong >= 0 && <p className="problem">{many ? `Idea ${tooLong + 1} is longer than 4,000 characters.` : 'The idea is longer than 4,000 characters.'}</p>}
      <DeskOnlyToggle on={deskOnly} set={setDeskOnly} id="idea-desk-only" />
      <div className="idea-foot">
        <label className="field field-inline">
          <span>{many ? 'Budget for each' : 'Budget'}</span>
          <span className="money-input">
            <span aria-hidden="true">$</span>
            <input type="number" inputMode="decimal" min="0.5" step="0.5" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder={defaultBudget.toFixed(2)} aria-label="Budget in dollars" />
          </span>
        </label>
        <p className="idea-hint">
          {deskOnly
            ? 'Pivot researches the space, writes a hypothesis, asks a synthetic panel and scores it, then stops. Nothing is built and nothing is emailed.'
            : many
              ? `Up to ${plural(n, 'test')} at ${budgetUsd && budgetUsd > 0 ? `$${budgetUsd.toFixed(2)}` : `$${defaultBudget.toFixed(2)}`} each. Nothing is emailed until you approve it.`
              : 'Pivot researches, scores, builds a page and drafts outreach. Nothing is emailed until you approve it.'}
        </p>
        <button className="btn btn-primary btn-big" type="submit" disabled={!ready}>
          {action.busy ? (many ? 'Starting…' : 'Creating its sandbox…') : deskOnly ? (many ? `Run ${plural(n, 'desk check')}` : 'Run desk check') : many ? `Start ${plural(n, 'test')}` : 'Start test'}
        </button>
      </div>
      {said && (
        <p className="said" role="status">
          {said}
        </p>
      )}
      <Problem error={action.error} />
    </form>
  );
}

// ---------- filters ----------

interface Filters {
  q: string;
  status: '' | 'active' | 'paused' | 'concluded';
  stage: string;
  kind: '' | 'idea' | 'discovery' | 'repo';
  needs: boolean;
  takeoff: boolean;
  sort: string;
  dir: 'asc' | 'desc';
  page: number;
}
const CLEAR: Filters = { q: '', status: '', stage: '', kind: '', needs: false, takeoff: false, sort: 'default', dir: 'desc', page: 1 };
/** Kept while the dashboard is open, so coming back from a test lands where you were. */
let remembered: Filters = CLEAR;

const filtered = (f: Filters) => !!(f.q || f.status || f.stage || f.kind || f.needs || f.takeoff);

function pathOf(f: Filters, q: string): string {
  const p = new URLSearchParams({ page: String(f.page), pageSize: '50' });
  if (f.sort !== 'default') {
    p.set('sort', f.sort);
    p.set('dir', f.dir);
  }
  if (q.trim()) p.set('q', q.trim());
  if (f.status) p.set('status', f.status);
  if (f.stage) p.set('stage', f.stage);
  if (f.kind) p.set('kind', f.kind);
  if (f.needs) p.set('needs', '1');
  if (f.takeoff) p.set('takeoff', '1');
  return `/tests?${p.toString()}`;
}

// ---------- the funnel ----------

function Funnel({ t, f, set }: { t: Totals; f: Filters; set: (patch: Partial<Filters>) => void }) {
  const only = (patch: Partial<Filters>) => set({ ...CLEAR, sort: f.sort, dir: f.dir, ...patch });
  const is = (patch: Partial<Filters>) => {
    const want = { ...CLEAR, ...patch };
    return f.status === want.status && f.stage === want.stage && f.takeoff === want.takeoff && f.needs === want.needs && !f.q && !f.kind;
  };
  const steps: { key: string; label: string; value: string; sub?: string; patch: Partial<Filters>; meter?: boolean; lift?: boolean }[] = [
    { key: 'ideas', label: 'Ideas', value: count(t.ideas), sub: t.atDesk > 0 ? `${count(t.atDesk)} being scored` : 'all scored', patch: {} },
    { key: 'waiting', label: 'Waiting for a place', value: count(t.awaitingCapacity), sub: 'scored, next into the market', patch: { stage: 'awaiting_capacity', status: 'active' } },
    { key: 'market', label: 'In the market', value: count(t.inMarket), sub: `of ${count(t.maxInMarket)} places`, patch: { stage: 'market', status: 'active' }, meter: true },
    { key: 'takeoff', label: 'Taken off', value: count(t.takenOff), sub: t.takenOff > 0 ? 'real responses past the bar' : 'none yet', patch: { takeoff: true }, lift: t.takenOff > 0 },
    { key: 'concluded', label: 'Concluded', value: count(t.concluded), sub: t.concluded > 0 ? `${count(t.byVerdict.pull)} with pull` : undefined, patch: { status: 'concluded' } },
  ];
  const slots = t.maxInMarket > 0 && t.maxInMarket <= 60 ? t.maxInMarket : 0;
  return (
    <ol className="funnel" aria-label="Where every idea stands">
      {steps.map((s) => (
        <li key={s.key} className={`funnel-${s.key} ${s.lift ? 'funnel-lift' : ''}`}>
          <button type="button" aria-pressed={is(s.patch)} onClick={() => only(s.patch)} title="Show these in the list below">
            <span className="funnel-label">{s.label}</span>
            <span className="funnel-value">{s.value}</span>
            {s.sub && <span className="funnel-sub">{s.sub}</span>}
            {s.meter &&
              (slots ? (
                <span className="slots" aria-hidden="true">
                  {Array.from({ length: slots }, (_, i) => (
                    <span key={i} className={i < t.inMarket ? 'slot slot-on' : 'slot'} />
                  ))}
                </span>
              ) : (
                <Meter value={t.inMarket} of={t.maxInMarket} wide />
              ))}
          </button>
        </li>
      ))}
    </ol>
  );
}

// ---------- takeoffs and what needs you ----------

function Takeoffs({ a, total }: { a: Attention; total: number }) {
  if (!a.takeoffs.length) return null;
  return (
    <section className="lift" aria-labelledby="lift-h">
      <h2 id="lift-h">
        {a.takeoffs.length === 1 ? 'One test has taken off' : `${count(Math.max(total, a.takeoffs.length))} tests have taken off`}
      </h2>
      <p className="lift-lede">Real people responded past the bar. These are the ones to get on yourself.</p>
      <ul className="lift-list">
        {a.takeoffs.map((t) => (
          <li key={t.id}>
            <a className="lift-idea" href={`#/tests/${t.slug}`}>
              {t.idea}
            </a>
            <p className="lift-signal">
              <b>{percent(t.signal.lower ?? t.signalScore)}</b>
              <span>{t.signal.text}</span>
            </p>
            <p className="lift-meta">
              {STAGE_NAME[t.stage] ?? t.stage}, took off {timeAgo(t.takeoffAt)}
            </p>
            <a className="btn lift-open" href={`#/tests/${t.slug}`}>
              Open this test
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function NeedsYou({ a, reload, showAll }: { a: Attention; reload: () => void; showAll: () => void }) {
  const desk = a.deskDone ?? { count: 0, items: [] };
  const total = a.approvals.count + a.paused.count + a.uncertain.count + desk.count;
  if (!total) return null;
  const more = total - (a.approvals.items.length + a.paused.items.length + a.uncertain.items.length + desk.items.length);
  return (
    <section aria-labelledby="needs-h">
      <div className="section-head">
        <h2 id="needs-h">
          Needs you
          <span className="h-count">{count(total)}</span>
        </h2>
        <p className="tally">
          {a.approvals.count > 0 && <span>{plural(a.approvals.count, 'approval')}</span>}
          {a.uncertain.count > 0 && <span>{plural(a.uncertain.count, 'unknown outcome')}</span>}
          {a.paused.count > 0 && <span>{plural(a.paused.count, 'stopped test')}</span>}
          {desk.count > 0 && <span>{plural(desk.count, 'desk check')} to read</span>}
        </p>
      </div>
      <div className="needs">
        {a.approvals.items.length > 0 && (
          <ul className="needs-list">
            {a.approvals.items.map((x) => (
              <li key={x.id} className="need">
                <div className="need-what">
                  <span className="tag tag-needs">{x.kind === 'send_batch' ? 'Approve a batch' : 'Approve a playbook change'}</span>
                  <b>{x.summary}</b>
                  {x.test?.slug && (
                    <span className="sub">
                      For <a href={`#/tests/${x.test.slug}`}>{x.test.idea ?? x.test.slug}</a>, asked {timeAgo(x.createdAt)}
                    </span>
                  )}
                </div>
                <a className="btn btn-needs btn-small" href="#/approvals">
                  Review
                </a>
              </li>
            ))}
          </ul>
        )}
        {a.uncertain.items.length > 0 && (
          <div className="need-group">
            <h3>Pivot does not know whether these happened. It stopped rather than guess.</h3>
            <EffectList effects={a.uncertain.items} onChange={reload} showTest />
          </div>
        )}
        {a.paused.items.length > 0 && (
          <ul className="needs-list">
            {a.paused.items.map((t) => (
              <li key={t.id} className="need">
                <div className="need-what">
                  <span className="tag tag-paused">Stopped {timeAgo(t.since)} at "{(STAGE_NAME[t.stage] ?? t.stage).toLowerCase()}"</span>
                  <a href={`#/tests/${t.slug}`}>
                    <b>{t.idea}</b>
                  </a>
                  <span className="sub">{t.reason}</span>
                </div>
                <a className="btn btn-small" href={`#/tests/${t.slug}`}>
                  Open test
                </a>
              </li>
            ))}
          </ul>
        )}
        {desk.items.length > 0 && (
          <ul className="needs-list">
            {desk.items.map((t) => (
              <li key={t.id} className="need">
                <div className="need-what">
                  <span className="tag tag-needs">Desk check done {timeAgo(t.since)}</span>
                  <a href={`#/tests/${t.slug}`}>
                    <b>{t.idea}</b>
                  </a>
                  <span className="sub">
                    {t.deskScore == null ? 'Not scored.' : `Desk score ${Math.round(t.deskScore)} of 100.`} Nothing was sent. Read the report, then promote it to the market or conclude it.
                  </span>
                </div>
                <a className="btn btn-needs btn-small" href={`#/tests/${t.slug}`}>
                  Read the report
                </a>
              </li>
            ))}
          </ul>
        )}
        {more > 0 && (
          <button type="button" className="btn btn-small" onClick={showAll}>
            Show all {count(total)} in the board
          </button>
        )}
      </div>
    </section>
  );
}

// ---------- the board ----------

function Num({ label, value, sub, strong }: { label: string; value: number | string; sub?: string; strong?: boolean }) {
  const none = value === 0 || value === '';
  return (
    <div className={`cell cell-num ${strong ? 'cell-strong' : ''} ${none ? 'cell-zero' : ''}`}>
      <span className="cell-label">{label}</span>
      <span className="cell-value">{value === '' ? '–' : value}</span>
      {sub && <span className="cell-sub">{sub}</span>}
    </div>
  );
}

function Row({ t }: { t: TestSummary }) {
  const m = t.metrics;
  const open = t.status !== 'concluded';
  return (
    <li className={`row ${t.takeoff_at && open ? 'row-lift' : t.needsMe ? 'row-needs' : ''} ${open ? '' : 'row-done'}`}>
      <div className="cell cell-idea">
        <a className="row-title" href={`#/tests/${t.slug}`}>
          {t.idea}
        </a>
        <StageStrip test={t} />
        <span className="row-stage">
          {t.status === 'concluded' ? t.verdict_reason || 'Concluded' : t.status === 'paused' ? t.pause_reason || 'Paused' : STAGE_NAME[t.stage] ?? t.stage}
        </span>
      </div>
      <div className="cell cell-state">
        {t.takeoff_at && <TakeoffTag />}
        <StateTag test={t} />
        <KindTag kind={t.kind} deskOnly={t.desk_only} />
      </div>
      <div className={`cell cell-num ${t.desk_score == null ? 'cell-zero' : ''}`}>
        <span className="cell-label">Desk</span>
        <span className="cell-value">{t.desk_score == null ? '–' : Math.round(t.desk_score)}</span>
        <span className="cell-sub">{t.desk_score == null ? 'not scored' : 'of 100'}</span>
        {t.panel_score != null && (
          <span className="cell-syn" title="The synthetic panel's score, 0 to 100: made-up respondents played by a model. Not market evidence.">
            panel {Math.round(t.panel_score)}
          </span>
        )}
      </div>
      <Num label="Signal" value={percent(t.signal_score)} sub={t.signal_score == null ? 'nothing sent' : 'at least'} strong={!!t.takeoff_at} />
      <Num label="Sent" value={m.sent} sub={m.dryRun > 0 ? `${m.dryRun} dry run` : undefined} />
      <Num label="Positive" value={m.positive} strong={m.positive > 0} />
      <Num label="Sign-ups" value={m.signups} strong={m.signups > 0} />
      <div className="cell cell-spend">
        <span className="cell-label">Spend</span>
        <Spend spent={t.spent_usd} budget={t.budget_usd} />
      </div>
    </li>
  );
}

const STAGE_OPTIONS: [string, string][] = [
  ['', 'Any stage'],
  ['desk', 'At the desk (research, hypothesis, panel, score)'],
  ['desk_done', 'Desk check done, waiting for you'],
  ['awaiting_capacity', 'Scored, waiting for a place'],
  ['market', 'In the market (page to learn)'],
  ['page', 'Building the page'],
  ['prospects', 'Finding people'],
  ['outreach', 'Drafting outreach'],
  ['awaiting_approval', 'Waiting for approval'],
  ['send', 'Sending'],
  ['signal', 'Collecting replies'],
  ['learn', 'Deciding what to change'],
];

const SORT_OPTIONS: [string, string][] = [
  ['default', 'Takeoffs, then what needs you'],
  ['signal', 'Signal'],
  ['desk', 'Desk score'],
  ['panel', 'Synthetic panel score'],
  ['newest', 'Newest'],
  ['updated', 'Last changed'],
  ['spend', 'Spend'],
  ['takeoff', 'Took off most recently'],
];

function SortHead({ label, sort, f, set, right }: { label: string; sort: string; f: Filters; set: (p: Partial<Filters>) => void; right?: boolean }) {
  const on = f.sort === sort;
  return (
    <button
      type="button"
      className={`sort-head ${right ? 'r' : ''} ${on ? 'is-on' : ''}`}
      aria-label={`Sort by ${label.toLowerCase()}${on ? (f.dir === 'desc' ? ', now highest first' : ', now lowest first') : ''}`}
      onClick={() => set({ sort, dir: on && f.dir === 'desc' ? 'asc' : 'desc', page: 1 })}
    >
      {label}
      <span aria-hidden="true">{on ? (f.dir === 'desc' ? ' ↓' : ' ↑') : ''}</span>
    </button>
  );
}

// ---------- the front page ----------

/** One thing to do: say the idea. Under it, the tests already building and anything waiting on you. */
export function Launch({ status }: { status: Status | null }) {
  const recent = usePoll<Board>('/tests?page=1&pageSize=6&sort=updated&dir=desc', 5000, true);
  const attention = usePoll<Attention>('/attention', 8000);
  const a = attention.data;
  const needs = a ? a.approvals.count + a.paused.count + a.uncertain.count + (a.deskDone?.count ?? 0) : 0;
  const tests = recent.data?.tests ?? [];
  const total = recent.data?.totals.ideas ?? 0;

  return (
    <main className="page launch">
      <div className="launch-head">
        <h1>What should Pivot test?</h1>
        <p>Give it an idea, a kind of person to ask, or an open-source project. Pivot builds a small company around it and takes it to market: research, a customer, a landing page, people to ask, and the pitches.</p>
      </div>
      <StartBox idea={<IdeaBox status={status} onCreated={recent.reload} />} onCreated={recent.reload} />

      {a && (a.takeoffs.length > 0 || needs > 0) && (
        <p className="launch-attention">
          {a.takeoffs.length > 0 && (
            <a className="tag tag-takeoff" href="#/tests">
              {plural(a.takeoffs.length, 'test')} took off
            </a>
          )}
          {needs > 0 && (
            <a className="tag tag-needs" href="#/tests">
              {count(needs)} waiting on you
            </a>
          )}
        </p>
      )}

      {tests.length > 0 && (
        <section className="launch-recent" aria-labelledby="recent-h">
          <div className="section-head">
            <h2 id="recent-h">Building now</h2>
            <a href="#/tests">All {plural(total, 'test')}</a>
          </div>
          <ul className="recent">
            {tests.map((t) => (
              <li key={t.id} className="recent-card">
                <a className="row-title" href={`#/tests/${t.slug}`}>
                  {t.idea}
                </a>
                <StageStrip test={t} />
                <div className="recent-foot">
                  <span className="row-stage">{t.status === 'concluded' ? 'Concluded' : STAGE_NAME[t.stage] ?? t.stage}</span>
                  <span className="cell-state">
                    {t.takeoff_at && <TakeoffTag />}
                    <StateTag test={t} />
                    <KindTag kind={t.kind} deskOnly={t.desk_only} />
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

export function Board() {
  const [f, setF] = useState<Filters>(remembered);
  const [q, setQ] = useState(remembered.q);
  const set = (patch: Partial<Filters>) => {
    setF((prev) => {
      const next = { ...prev, page: 1, ...patch };
      remembered = next;
      return next;
    });
    if (patch.q !== undefined) setQ(patch.q);
  };

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    if (q === f.q) return;
    const timer = window.setTimeout(() => set({ q }), 300);
    return () => window.clearTimeout(timer);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps

  const board = usePoll<Board>(pathOf(f, f.q), 5000, true);
  const attention = usePoll<Attention>('/attention', 5000);
  const data = board.data;
  const totals = data?.totals;
  const reload = () => {
    board.reload();
    attention.reload();
  };
  const first = data ? (data.page - 1) * data.pageSize + 1 : 0;

  return (
    <main className="page">
      <div className="section-head">
        <h1>Tests</h1>
        <a className="btn btn-primary" href="#/">
          New test
        </a>
      </div>
      {totals && totals.ideas > 0 && <Funnel t={totals} f={f} set={set} />}
      {attention.data && <Takeoffs a={attention.data} total={totals?.takenOffOpen ?? 0} />}
      {attention.data && <NeedsYou a={attention.data} reload={reload} showAll={() => set({ ...CLEAR, needs: true })} />}

      <section aria-labelledby="scoreboard-h">
        <div className="section-head">
          <h2 id="scoreboard-h">All tests</h2>
          {data && totals && totals.ideas > 0 && (
            <p className="tally">
              <span>{filtered(f) ? `${count(data.total)} of ${plural(totals.ideas, 'test')}` : plural(totals.ideas, 'test')}</span>
              <span>{count(totals.byStatus.active)} active</span>
              {totals.needsMe > 0 && <span className="tally-needs">{count(totals.needsMe)} waiting on you</span>}
            </p>
          )}
        </div>
        {!data && board.error && <Problem error={board.error} />}
        {data && totals && totals.ideas === 0 && (
          <Empty title="No tests yet">
            <a href="#/">Start a test</a> from an idea. Pivot researches and scores it, takes the best to market, and comes back with outreach for you to approve.
          </Empty>
        )}

        {data && totals && totals.ideas > 0 && (
          <>
            <div className="filters">
              <label className="filter-search">
                <span className="sr-only">Find an idea</span>
                <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an idea" />
              </label>
              <div className="seg-control" role="group" aria-label="Status">
                {(
                  [
                    ['', 'All'],
                    ['active', 'Active'],
                    ['paused', 'Paused'],
                    ['concluded', 'Concluded'],
                  ] as const
                ).map(([v, label]) => (
                  <button key={v} type="button" aria-pressed={f.status === v} onClick={() => set({ status: v })}>
                    {label}
                  </button>
                ))}
              </div>
              <label className="filter-select">
                <span className="sr-only">Stage</span>
                <select value={f.stage} onChange={(e) => set({ stage: e.target.value })}>
                  {STAGE_OPTIONS.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="filter-select">
                <span className="sr-only">How it started</span>
                <select value={f.kind} onChange={(e) => set({ kind: e.target.value as Filters['kind'] })}>
                  <option value="">Any kind</option>
                  <option value="idea">Ideas</option>
                  <option value="discovery">Discovery</option>
                  <option value="repo">Open source</option>
                </select>
              </label>
              <button type="button" className="toggle toggle-needs" aria-pressed={f.needs} onClick={() => set({ needs: !f.needs })}>
                Needs me <span>{count(totals.needsMe)}</span>
              </button>
              <button type="button" className="toggle toggle-lift" aria-pressed={f.takeoff} onClick={() => set({ takeoff: !f.takeoff })}>
                Taken off <span>{count(totals.takenOff)}</span>
              </button>
              <label className="filter-select filter-sort">
                <span>Order</span>
                <select value={f.sort} onChange={(e) => set({ sort: e.target.value, dir: 'desc' })}>
                  {SORT_OPTIONS.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {filtered(f) && (
                <button type="button" className="linklike" onClick={() => set({ ...CLEAR, sort: f.sort, dir: f.dir })}>
                  Clear filters
                </button>
              )}
            </div>

            {data.tests.length === 0 ? (
              <Empty title="No tests match">Nothing fits these filters. Clear them to see every test.</Empty>
            ) : (
              <div className={`board ${board.loading ? 'is-loading' : ''}`} aria-busy={board.loading}>
                <div className="board-head">
                  <span>Idea</span>
                  <span>State</span>
                  <SortHead label="Desk" sort="desk" f={f} set={set} right />
                  <SortHead label="Signal" sort="signal" f={f} set={set} right />
                  <span className="r">Sent</span>
                  <span className="r">Positive</span>
                  <span className="r">Sign-ups</span>
                  <SortHead label="Spend" sort="spend" f={f} set={set} />
                </div>
                <ul className="board-rows">
                  {data.tests.map((t) => (
                    <Row key={t.id} t={t} />
                  ))}
                </ul>
              </div>
            )}

            {data.total > 0 && (
              <nav className="pager" aria-label="Pages of tests">
                <span className="muted">
                  {count(first)} to {count(first + data.tests.length - 1)} of {count(data.total)}
                </span>
                <div className="pager-buttons">
                  <button type="button" className="btn btn-small" disabled={data.page <= 1} onClick={() => set({ page: data.page - 1 })}>
                    Previous
                  </button>
                  <span>
                    Page {count(data.page)} of {count(data.pages)}
                  </span>
                  <button type="button" className="btn btn-small" disabled={data.page >= data.pages} onClick={() => set({ page: data.page + 1 })}>
                    Next
                  </button>
                </div>
              </nav>
            )}
          </>
        )}
      </section>
    </main>
  );
}
