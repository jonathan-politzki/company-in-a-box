import { useEffect, useRef, useState } from 'react';
import { ApiError, getToken, setToken, usePoll } from './api';
import type { Status } from './api';
import { Board, Launch } from './views/Home';
import { Approvals } from './views/Approvals';
import { TestDetailView } from './views/TestDetail';
import { Learnings } from './views/Learnings';
import { System } from './views/System';
import { Ideas } from './views/Ideas';
import { Repos } from './views/Repos';

type Route = { view: 'home' } | { view: 'board' } | { view: 'ideas' } | { view: 'repos' } | { view: 'approvals' } | { view: 'learnings' } | { view: 'system' } | { view: 'test'; id: string; tab: string };

function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'approvals') return { view: 'approvals' };
  if (parts[0] === 'learnings') return { view: 'learnings' };
  if (parts[0] === 'system') return { view: 'system' };
  if (parts[0] === 'ideas') return { view: 'ideas' };
  if (parts[0] === 'open-source') return { view: 'repos' };
  if (parts[0] === 'tests' && !parts[1]) return { view: 'board' };
  if (parts[0] === 'tests' && parts[1]) return { view: 'test', id: decodeURIComponent(parts[1]), tab: parts[2] ?? '' };
  return { view: 'home' };
}

function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => {
      const next = parseRoute(window.location.hash);
      setRoute((prev) => {
        // Moving between the tabs of one test keeps the scroll position.
        if (!(prev.view === 'test' && next.view === 'test' && prev.id === next.id)) window.scrollTo(0, 0);
        return next;
      });
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

function TokenGate({ error }: { error: ApiError }) {
  const [value, setValue] = useState('');
  if (error.status === 401) {
    return (
      <main className="page page-narrow">
        <h1>Enter your token</h1>
        <p className="lede">
          This Pivot server requires the owner's dashboard token, or an API token for your workspace. It is kept in this browser only.
          {getToken() ? ' The saved token was not accepted.' : ''}
        </p>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setToken(value.trim());
          }}
        >
          <label className="field">
            <span>Token</span>
            <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
          </label>
          <div>
            <button className="btn btn-primary" type="submit" disabled={!value.trim()}>
              Open dashboard
            </button>
          </div>
        </form>
      </main>
    );
  }
  return (
    <main className="page page-narrow">
      <h1>{error.status === 403 ? 'This dashboard is not open to you' : 'Pivot is not answering'}</h1>
      <p className="lede">{error.message}</p>
    </main>
  );
}

function StatusArea({ status }: { status: Status }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const stopped = status.sendingStopped !== null;
  const pct = status.limits.dailySendCap > 0 ? Math.min(100, (status.sentToday / status.limits.dailySendCap) * 100) : 0;
  const keys: [string, boolean][] = [
    ['Anthropic (thinking)', status.keys.anthropic],
    ['Exa (research)', status.keys.exa],
    ['Apollo (finding people)', status.keys.apollo],
    ['Instantly (sending)', status.keys.instantly],
  ];
  return (
    <div className="status" ref={box}>
      <button className={`status-chip ${stopped ? 'is-stopped' : status.live ? 'is-live' : 'is-dry'}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="status-mode">
          <span className="status-dot" aria-hidden="true" />
          {stopped ? 'Sending stopped' : status.live ? 'Live sending' : 'Dry run'}
        </span>
        <span className="status-count">
          {status.sentToday} of {status.limits.dailySendCap} sent today
        </span>
        <span className={`meter meter-wide ${pct >= 100 ? 'meter-full' : ''}`} aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </span>
      </button>
      {open && (
        <div className="status-panel" role="dialog" aria-label="Sending status">
          <p className={`mode-line ${status.live ? 'is-live' : 'is-dry'}`}>
            {status.live ? 'Live sending. Approving a batch sends real email to real people.' : 'Dry run. Pivot drafts everything and sends nothing, even after you approve.'}
          </p>
          <div className="status-row">
            <span>Emails per batch</span>
            <b>{status.limits.batchSize}</b>
          </div>
          <div className="status-row">
            <span>Default budget per test</span>
            <b>${status.limits.testBudgetUsd.toFixed(2)}</b>
          </div>
          <div className="status-row">
            <span>Cycles before a test stops</span>
            <b>{status.limits.maxCycles}</b>
          </div>
          <div className="status-row">
            <span>Tests in the market at once</span>
            <b>{status.limits.maxInMarket}</b>
          </div>
          <div className="status-row">
            <span>Takeoff</span>
            <b>
              {Math.round(status.limits.takeoffBar * 100)}% after {status.limits.takeoffMinSent} sent
            </b>
          </div>
          <h3>Keys</h3>
          <ul className="keys">
            {keys.map(([name, set]) => (
              <li key={name} className={set ? 'key-set' : 'key-missing'}>
                <span>{name}</span>
                <b>{set ? 'Set' : 'Not set'}</b>
              </li>
            ))}
          </ul>
          {status.sending.missing.length > 0 && (
            <p className="status-note">
              {status.live ? 'Live sending is on, but these are not set: ' : 'Before real sending, set: '}
              {status.sending.missing.join(', ')}
            </p>
          )}
          <p className="status-note">
            {status.auth === 'token' ? `This dashboard is protected by a token. Workspace: ${status.workspace}.` : 'This dashboard only answers this computer.'}
          </p>
          {status.auth === 'token' && (
            <button className="btn btn-small" onClick={() => setToken('')}>
              Forget the token in this browser
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function App() {
  const route = useRoute();
  const { data: status, error } = usePoll<Status>('/status', 5000);
  const pending = status?.pendingApprovals ?? 0;
  const newIdeas = status?.newIdeas ?? 0;

  useEffect(() => {
    document.title = pending > 0 ? `(${pending}) Pivot` : 'Pivot';
  }, [pending]);

  const blocked = error && (error.status === 401 || error.status === 403 || (!status && error.status === 0));
  const nav = (
    <nav className="nav" aria-label="Main">
      <a href="#/" aria-current={route.view === 'home' ? 'page' : undefined}>
        New test
      </a>
      <a href="#/tests" aria-current={route.view === 'board' || route.view === 'test' ? 'page' : undefined}>
        Tests
      </a>
      <a href="#/ideas" aria-current={route.view === 'ideas' ? 'page' : undefined}>
        Ideas
        {newIdeas > 0 && <span className="count count-quiet">{newIdeas}</span>}
      </a>
      <a href="#/open-source" aria-current={route.view === 'repos' ? 'page' : undefined}>
        Open source
      </a>
      <a href="#/approvals" aria-current={route.view === 'approvals' ? 'page' : undefined} className={pending > 0 ? 'has-pending' : ''}>
        Approvals
        {pending > 0 && <span className="count">{pending}</span>}
      </a>
      <a href="#/learnings" aria-current={route.view === 'learnings' ? 'page' : undefined}>
        Learnings
      </a>
      <a href="#/system" aria-current={route.view === 'system' ? 'page' : undefined}>
        System
      </a>
    </nav>
  );

  return (
    <div className="shell">
      <header className="rail">
        <a className="mark" href="#/" aria-label="Pivot, start a test">
          <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
            <rect width="32" height="32" rx="8" fill="currentColor" className="mark-tile" />
            <path d="M8 21h7V11h9" fill="none" className="mark-stroke" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>Pivot</span>
        </a>
        {!blocked && nav}
        {status && !blocked && <StatusArea status={status} />}
      </header>
      <div className="main">
        {error && !blocked && status && (
          <p className="offline" role="status">
            Lost contact with Pivot. Showing the last numbers received.
          </p>
        )}
        {status && !blocked && status.sendingStopped !== null && (
          <div className="stopped-banner" role="alert">
            <strong>All sending is stopped.</strong>
            <span className="stopped-reason">{status.sendingStopped}</span>
            {route.view !== 'system' && <a href="#/system">Open System to allow it again</a>}
          </div>
        )}
        {blocked ? (
          <TokenGate error={error} />
        ) : route.view === 'home' ? (
          <Launch status={status} />
        ) : route.view === 'board' ? (
          <Board />
        ) : route.view === 'ideas' ? (
          <Ideas />
        ) : route.view === 'repos' ? (
          <Repos status={status} />
        ) : route.view === 'approvals' ? (
          <Approvals status={status} />
        ) : route.view === 'learnings' ? (
          <Learnings />
        ) : route.view === 'system' ? (
          <System status={status} />
        ) : (
          <TestDetailView key={route.id} id={route.id} tab={route.tab} status={status} />
        )}
      </div>
    </div>
  );
}
