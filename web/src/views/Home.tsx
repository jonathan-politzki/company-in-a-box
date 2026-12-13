// The portfolio: drop ideas in, see the funnel, see what took off and what
// waits on you, then the full board. The board is one page of the server's
// scoreboard; sorting, filtering and paging all happen there.
import { useEffect, useMemo, useState } from 'react';
import { DeskOnlyToggle, StartBox } from './Start';
import { KindTag } from '../paths';
import { post, usePoll } from '../api';
import type { Attention, Board, Status, TestSummary, Totals } from '../api';
import { count, Empty, EffectList, Form, Meter, MoneyField, Need, openTest, percent, plural, Problem, Said, Seg, Select } from '../ui';
import { Spend, stageName, StageStrip, StateTag, TakeoffTag, timeAgo, useAction } from '../ui';

// ---------- the idea box ----------

/** The most one idea may hold when it is dropped in as a note (MAX_DROP_CHARS in src/market/intake.ts). */
const MAX_DROP = 12_000;

const linesOf = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, '').trim())
    .filter(Boolean);

function IdeaBox({ status, onCreated }: { status: Status | null; onCreated: () => void }) {
  const [text, setText] = useState('');
  const [budget, setBudget] = useState('');
  // null: Company in a Box's guess. A person's choice, once made, stands.
  const [oneChoice, setAsOne] = useState<boolean | null>(null);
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
  // A note reads as one idea: it has a link, or a line too long to be an item in a list.
  const looksLikeNote = /https?:\/\//i.test(text) || lines.some((l) => l.length > 300);
  const asOne = oneChoice ?? looksLikeNote;
  const many = lines.length > 1 && !asOne;
  const hasLinks = /https?:\/\//i.test(text);
  const n = many ? unique.length : text.trim() ? 1 : 0;
  const tooMany = many && unique.length > cap;
  const tooLong = many ? unique.findIndex((l) => l.length > 4000) : text.trim().length > MAX_DROP ? 0 : -1;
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
        // A note is renamed once Company in a Box has read it, so its page is opened by id, which never changes.
        openTest({ slug: made.test.dropped ? made.test.id : made.test.slug, idea: idea.slice(0, 280) }, true);
      }
    });

  const ready = n > 0 && !tooMany && tooLong < 0 && !action.busy;
  const each = `$${(budgetUsd && budgetUsd > 0 ? budgetUsd : defaultBudget).toFixed(2)}`;
  const start = deskOnly ? (many ? `Run ${plural(n, 'desk check')}` : 'Run desk check') : many ? `Start ${plural(n, 'test')}` : 'Start test';

  return (
    <Form className="idea" onSubmit={() => ready && void submit()}>
      <label htmlFor="idea-text" className="sr-only">Your idea</label>
      <textarea
        id="idea-text"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setSaid(null);
        }}
        onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ready && void submit()}
        placeholder="Drop in an idea: a sentence, a rough note, links to things you saw, or all of it."
        autoFocus
        rows={many ? Math.min(12, Math.max(4, lines.length + 1)) : 3}
        aria-describedby="idea-count"
      />
      <p id="idea-count" className="idea-count" aria-live="polite">
        {lines.length <= 1 ? (
          <span className="muted">
            {hasLinks ? 'Company in a Box reads the links first and restates the idea before researching it.' : 'To start many at once, paste a list with one idea on each line.'}
          </span>
        ) : many ? (
          <>
            <b>{plural(unique.length, 'idea')}</b>, one per line
            {lines.length > unique.length ? `, after leaving out ${plural(lines.length - unique.length, 'repeat')}` : ''}. Each becomes its own test.{' '}
            <button type="button" className="linklike" onClick={() => setAsOne(true)}>This is one idea</button>
          </>
        ) : (
          <>
            <b>1 idea</b> written over {lines.length} lines. Company in a Box reads it{hasLinks ? ' and its links' : ''} first and restates the idea in a few sentences.{' '}
            <button type="button" className="linklike" onClick={() => setAsOne(false)}>Make it {unique.length} ideas, one per line</button>
          </>
        )}
      </p>
      {tooMany && (
        <p className="problem">
          That is {count(unique.length)} ideas. Start at most {count(cap)} at a time here, or use <code>pivot import &lt;file&gt;</code> for a longer list.
        </p>
      )}
      {tooLong >= 0 && <p className="problem">{many ? `Idea ${tooLong + 1} is longer than 4,000 characters.` : 'That is longer than 12,000 characters.'}</p>}
      <DeskOnlyToggle on={deskOnly} set={setDeskOnly} id="idea-desk-only" />
      <div className="idea-foot">
        <MoneyField
          label={many ? 'Budget for each' : 'Budget'}
          value={budget}
          onChange={(e) => setBudget(e.target.value)}
          placeholder={defaultBudget.toFixed(2)}
          aria-label="Budget in dollars"
        />
        <p className="idea-hint">
          {deskOnly
            ? 'Company in a Box researches the space, writes a hypothesis, asks a synthetic panel and scores it, then stops. Nothing is built and nothing is emailed.'
            : many
              ? `Up to ${plural(n, 'test')} at ${each} each. Nothing is emailed until you approve it.`
              : 'Company in a Box researches, scores, builds a page and drafts outreach. Nothing is emailed until you approve it.'}
        </p>
        <button className="btn btn-primary btn-big" type="submit" disabled={!ready}>
          {action.busy ? (many ? 'Starting…' : 'Creating its sandbox…') : start}
        </button>
      </div>
      <Said text={said} />
      <Problem error={action.error} />
    </Form>
  );
}

// ---------- filters ----------

interface Filters {
  q: string;
  status: '' | 'active' | 'paused' | 'concluded';
  stage: string;
  kind: '' | 'population' | 'idea' | 'discovery' | 'repo';
  needs: boolean;
  takeoff: boolean;
  sort: string;
  dir: 'asc' | 'desc';
  page: number;
}
type SetFilters = (patch: Partial<Filters>) => void;
const CLEAR: Filters = { q: '', status: '', stage: '', kind: '', needs: false, takeoff: false, sort: 'default', dir: 'desc', page: 1 };
/** Kept while the dashboard is open, so coming back from a test lands where you were. */
let remembered: Filters = CLEAR;

const filtered = (f: Filters) => !!(f.q || f.status || f.stage || f.kind || f.needs || f.takeoff);

function pathOf(f: Filters): string {
  const p = new URLSearchParams({ page: String(f.page), pageSize: '50' });
  if (f.sort !== 'default') {
    p.set('sort', f.sort);
    p.set('dir', f.dir);
  }
  if (f.q.trim()) p.set('q', f.q.trim());
  for (const k of ['status', 'stage', 'kind'] as const) if (f[k]) p.set(k, f[k]);
  if (f.needs) p.set('needs', '1');
  if (f.takeoff) p.set('takeoff', '1');
  return `/tests?${p.toString()}`;
}

/** How many things wait on a person. */
const needsCount = (a: Attention) => a.approvals.count + a.paused.count + a.uncertain.count + (a.deskDone?.count ?? 0);

// ---------- the funnel ----------

function Funnel({ t, f, set }: { t: Totals; f: Filters; set: SetFilters }) {
  const is = (patch: Partial<Filters>) => {
    const want = { ...CLEAR, ...patch };
    return f.status === want.status && f.stage === want.stage && f.takeoff === want.takeoff && f.needs === want.needs && !f.q && !f.kind;
  };
  const steps: { key: string; label: string; value: number; sub?: string; patch: Partial<Filters>; meter?: boolean; lift?: boolean }[] = [
    { key: 'ideas', label: 'Ideas', value: t.ideas, sub: t.atDesk > 0 ? `${count(t.atDesk)} being scored` : 'all scored', patch: {} },
    { key: 'waiting', label: 'Waiting for a place', value: t.awaitingCapacity, sub: 'scored, next into the market', patch: { stage: 'awaiting_capacity', status: 'active' } },
    { key: 'market', label: 'In the market', value: t.inMarket, sub: `of ${count(t.maxInMarket)} places`, patch: { stage: 'market', status: 'active' }, meter: true },
    { key: 'takeoff', label: 'Taken off', value: t.takenOff, sub: t.takenOff > 0 ? 'real responses past the bar' : 'none yet', patch: { takeoff: true }, lift: t.takenOff > 0 },
    { key: 'concluded', label: 'Concluded', value: t.concluded, sub: t.concluded > 0 ? `${count(t.byVerdict.pull)} with pull` : undefined, patch: { status: 'concluded' } },
  ];
  const slots = t.maxInMarket > 0 && t.maxInMarket <= 60 ? t.maxInMarket : 0;
  return (
    <ol className="funnel" aria-label="Where every idea stands">
      {steps.map((s) => (
        <li key={s.key} className={`funnel-${s.key} ${s.lift ? 'funnel-lift' : ''}`}>
          <button type="button" aria-pressed={is(s.patch)} onClick={() => set({ ...CLEAR, sort: f.sort, dir: f.dir, ...s.patch })} title="Show these in the list below">
            <span className="funnel-label">{s.label}</span>
            <span className="funnel-value">{count(s.value)}</span>
            {s.sub && <span className="funnel-sub">{s.sub}</span>}
            {s.meter &&
              (slots ? (
                <span className="slots" aria-hidden="true">
                  {Array.from({ length: slots }, (_, i) => <span key={i} className={i < t.inMarket ? 'slot slot-on' : 'slot'} />)}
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
      <h2 id="lift-h">{a.takeoffs.length === 1 ? 'One test has taken off' : `${count(Math.max(total, a.takeoffs.length))} tests have taken off`}</h2>
      <p className="lift-lede">Real people responded past the bar. These are the ones to get on yourself.</p>
      <ul className="lift-list">
        {a.takeoffs.map((t) => (
          <li key={t.id}>
            <a className="lift-idea" href={`#/tests/${t.slug}`}>{t.idea}</a>
            <p className="lift-signal">
              <b>{percent(t.signal.lower ?? t.signalScore)}</b>
              <span>{t.signal.text}</span>
            </p>
            <p className="lift-meta">{stageName(t.stage)}, took off {timeAgo(t.takeoffAt)}</p>
            <a className="btn lift-open" href={`#/tests/${t.slug}`}>Open this test</a>
          </li>
        ))}
      </ul>
    </section>
  );
}

const TestLink = ({ slug, idea }: { slug: string; idea: string }) => (
  <a href={`#/tests/${slug}`}><b>{idea}</b></a>
);

function NeedsYou({ a, reload, showAll }: { a: Attention; reload: () => void; showAll: () => void }) {
  const desk = a.deskDone ?? { count: 0, items: [] };
  const total = needsCount(a);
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
              <Need key={x.id} href="#/approvals" button="Review" needs>
                <span className="tag tag-needs">{x.kind === 'spend' ? 'Review Jean spend' : x.kind === 'send_batch' ? 'Approve a batch' : 'Approve a playbook change'}</span>
                <b>{x.summary}</b>
                {x.test?.slug && (
                  <span className="sub">
                    For <a href={`#/tests/${x.test.slug}`}>{x.test.idea ?? x.test.slug}</a>, asked {timeAgo(x.createdAt)}
                  </span>
                )}
              </Need>
            ))}
          </ul>
        )}
        {a.uncertain.items.length > 0 && (
          <div className="need-group">
            <h3>Company in a Box does not know whether these happened. It stopped rather than guess.</h3>
            <EffectList effects={a.uncertain.items} onChange={reload} showTest />
          </div>
        )}
        {a.paused.items.length > 0 && (
          <ul className="needs-list">
            {a.paused.items.map((t) => (
              <Need key={t.id} href={`#/tests/${t.slug}`} button="Open test">
                <span className="tag tag-paused">Stopped {timeAgo(t.since)} at "{stageName(t.stage).toLowerCase()}"</span>
                <TestLink {...t} />
                <span className="sub">{t.reason}</span>
              </Need>
            ))}
          </ul>
        )}
        {desk.items.length > 0 && (
          <ul className="needs-list">
            {desk.items.map((t) => (
              <Need key={t.id} href={`#/tests/${t.slug}`} button="Read the report" needs>
                <span className="tag tag-needs">Desk check done {timeAgo(t.since)}</span>
                <TestLink {...t} />
                <span className="sub">
                  {t.deskScore == null ? 'Not scored.' : `Desk score ${Math.round(t.deskScore)} of 100.`} Nothing was sent. Read the report, then promote it to
                  the market or conclude it.
                </span>
              </Need>
            ))}
          </ul>
        )}
        {more > 0 && <button type="button" className="btn btn-small" onClick={showAll}>Show all {count(total)} in the board</button>}
      </div>
    </section>
  );
}

// ---------- the board ----------

function Num({ label, value, sub, strong }: { label: string; value: number | string; sub?: string; strong?: boolean }) {
  return (
    <div className={`cell cell-num ${strong ? 'cell-strong' : ''} ${value === 0 || value === '' ? 'cell-zero' : ''}`}>
      <span className="cell-label">{label}</span>
      <span className="cell-value">{value === '' ? '–' : value}</span>
      {sub && <span className="cell-sub">{sub}</span>}
    </div>
  );
}

/** Takeoff, the state and how it started, side by side. */
const Tags = ({ t }: { t: TestSummary }) => (
  <>
    {t.takeoff_at && <TakeoffTag />}
    <StateTag test={t} />
    <KindTag kind={t.kind} deskOnly={t.desk_only} />
  </>
);

function Row({ t }: { t: TestSummary }) {
  const m = t.metrics;
  const open = t.status !== 'concluded';
  return (
    <li className={`row ${t.takeoff_at && open ? 'row-lift' : t.needsMe ? 'row-needs' : ''} ${open ? '' : 'row-done'}`}>
      <div className="cell cell-idea">
        <a className="row-title" href={`#/tests/${t.slug}`}>{t.idea}</a>
        <StageStrip test={t} />
        <span className="row-stage">
          {t.status === 'concluded' ? t.verdict_reason || 'Concluded' : t.status === 'paused' ? t.pause_reason || 'Paused' : stageName(t.stage)}
        </span>
      </div>
      <div className="cell cell-state"><Tags t={t} /></div>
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
const KIND_OPTIONS: [string, string][] = [['', 'Any kind'], ['idea', 'Ideas'], ['population','Population'], ['discovery', 'Discovery'], ['repo', 'Open source']];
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
const STATUS_OPTIONS = [['', 'All'], ['active', 'Active'], ['paused', 'Paused'], ['concluded', 'Concluded']] as const;

function SortHead({ label, sort, f, set, right }: { label: string; sort: string; f: Filters; set: SetFilters; right?: boolean }) {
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
  const { data: a } = usePoll<Attention>('/attention', 8000);
  const needs = a ? needsCount(a) : 0;
  const tests = recent.data?.tests ?? [];

  return (
    <main className="page launch">
      <div className="launch-head">
        <h1>What should Company in a Box test?</h1>
        <a className="btn btn-primary" href="#/companies">Run a company for a week →</a>
        <p>
          Give it an idea, a kind of person to ask, or an open-source project. Company in a Box builds a small company around it and takes it to market: research, a
          customer, a landing page, people to ask, and the pitches.
        </p>
      </div>
      <StartBox idea={<IdeaBox status={status} onCreated={recent.reload} />} onCreated={recent.reload} />

      {a && (a.takeoffs.length > 0 || needs > 0) && (
        <p className="launch-attention">
          {a.takeoffs.length > 0 && <a className="tag tag-takeoff" href="#/tests">{plural(a.takeoffs.length, 'test')} took off</a>}
          {needs > 0 && <a className="tag tag-needs" href="#/tests">{count(needs)} waiting on you</a>}
        </p>
      )}

      {tests.length > 0 && (
        <section className="launch-recent" aria-labelledby="recent-h">
          <div className="section-head">
            <h2 id="recent-h">Building now</h2>
            <a href="#/tests">All {plural(recent.data?.totals.ideas ?? 0, 'test')}</a>
          </div>
          <ul className="recent">
            {tests.map((t) => (
              <li key={t.id} className="recent-card">
                <a className="row-title" href={`#/tests/${t.slug}`}>{t.idea}</a>
                <StageStrip test={t} />
                <div className="recent-foot">
                  <span className="row-stage">{t.status === 'concluded' ? 'Concluded' : stageName(t.stage)}</span>
                  <span className="cell-state"><Tags t={t} /></span>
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
  const set: SetFilters = (patch) => {
    setF((prev) => (remembered = { ...prev, page: 1, ...patch }));
    if (patch.q !== undefined) setQ(patch.q);
  };

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    if (q === f.q) return;
    const timer = window.setTimeout(() => set({ q }), 300);
    return () => window.clearTimeout(timer);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps

  const board = usePoll<Board>(pathOf(f), 5000, true);
  const attention = usePoll<Attention>('/attention', 5000);
  const data = board.data;
  const totals = data?.totals;
  const reload = () => {
    board.reload();
    attention.reload();
  };
  const first = data ? (data.page - 1) * data.pageSize + 1 : 0;
  const any = !!data && !!totals && totals.ideas > 0;

  return (
    <main className="page">
      <div className="section-head">
        <h1>Tests</h1>
        <a className="btn btn-primary" href="#/">New test</a>
      </div>
      {totals && totals.ideas > 0 && <Funnel t={totals} f={f} set={set} />}
      {attention.data && <Takeoffs a={attention.data} total={totals?.takenOffOpen ?? 0} />}
      {attention.data && <NeedsYou a={attention.data} reload={reload} showAll={() => set({ ...CLEAR, needs: true })} />}

      <section aria-labelledby="scoreboard-h">
        <div className="section-head">
          <h2 id="scoreboard-h">All tests</h2>
          {any && (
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
            <a href="#/new-test">Start a test</a> from an idea. Company in a Box researches and scores it, takes the best to market, and comes back with outreach for you to approve.
          </Empty>
        )}

        {any && (
          <>
            <div className="filters">
              <label className="filter-search">
                <span className="sr-only">Find an idea</span>
                <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an idea" />
              </label>
              <Seg label="Status" value={f.status} set={(status) => set({ status })} options={STATUS_OPTIONS} />
              <Select label="Stage" value={f.stage} set={(stage) => set({ stage })} options={STAGE_OPTIONS} />
              <Select label="How it started" value={f.kind} set={(kind) => set({ kind: kind as Filters['kind'] })} options={KIND_OPTIONS} />
              <button type="button" className="toggle toggle-needs" aria-pressed={f.needs} onClick={() => set({ needs: !f.needs })}>
                Needs me <span>{count(totals.needsMe)}</span>
              </button>
              <button type="button" className="toggle toggle-lift" aria-pressed={f.takeoff} onClick={() => set({ takeoff: !f.takeoff })}>
                Taken off <span>{count(totals.takenOff)}</span>
              </button>
              <Select label="Order" shown className="filter-sort" value={f.sort} set={(sort) => set({ sort, dir: 'desc' })} options={SORT_OPTIONS} />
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
                <ul className="board-rows">{data.tests.map((t) => <Row key={t.id} t={t} />)}</ul>
              </div>
            )}

            {data.total > 0 && (
              <nav className="pager" aria-label="Pages of tests">
                <span className="muted">{count(first)} to {count(first + data.tests.length - 1)} of {count(data.total)}</span>
                <div className="pager-buttons">
                  <button type="button" className="btn btn-small" disabled={data.page <= 1} onClick={() => set({ page: data.page - 1 })}>
                    Previous
                  </button>
                  <span>Page {count(data.page)} of {count(data.pages)}</span>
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
