import { useEffect, useRef, useState } from 'react';
import { ApiError, getToken, post, setToken, usePoll } from './api';
import type { Status } from './api';
import { Review } from './views/Review';
import { Companies } from './views/Companies';
import { CompanyBoxStudio } from './views/CompanyBoxStudio';
import { Board, Launch } from './views/Home';
import { Approvals } from './views/Approvals';
import { TestDetailView } from './views/TestDetail';
import { Learnings } from './views/Learnings';
import { System } from './views/System';
import { Ideas } from './views/Ideas';
import { Repos } from './views/Repos';
import { Form, Meter } from './ui';

type View = 'studio' | 'review' | 'companies' | 'home' | 'board' | 'ideas' | 'repos' | 'approvals' | 'learnings' | 'system';
type Route = { view: View } | { view: 'test'; id: string; tab: string };

/** The first part of the address, for each view that has one. */
const PATHS: Record<string, View> = { studio: 'studio', review:'review',companies: 'companies', approvals: 'approvals', learnings: 'learnings', system: 'system', ideas: 'ideas', 'open-source': 'repos' };

function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'tests') return parts[1] ? { view: 'test', id: decodeURIComponent(parts[1]), tab: parts[2] ?? '' } : { view: 'board' };
  return { view: Object.hasOwn(PATHS, parts[0] ?? '') ? PATHS[parts[0]] : 'home' };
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

/** On a public dashboard, the owner signs in here to act. */
function OwnerSignIn() {
  const [value, setValue] = useState('');
  return (
    <Form className="stack" onSubmit={() => value.trim() && setToken(value.trim())}>
      <label htmlFor="owner-token" className="status-note">Owner: sign in with your token</label>
      <input id="owner-token" type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" />
      <button className="btn btn-small" type="submit" disabled={!value.trim()}>Sign in</button>
    </Form>
  );
}

function TokenGate({ error }: { error: ApiError }) {
  const [mode, setMode] = useState<'account' | 'register' | 'token'>('token');
  const [value, setValue] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submitAccount = async () => {
    setBusy(true);
    setAuthError(null);
    try {
      const path = mode === 'register' ? '/auth/register' : '/auth/login';
      const body = mode === 'register'
        ? { email: email.trim(), password, displayName: displayName.trim() || undefined, workspaceName: workspaceName.trim() || undefined }
        : { email: email.trim(), password };
      const res = await post<{ token: string }>(path, body);
      setToken(res.token);
    } catch (e) {
      setAuthError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (error.status === 401) {
    return (
      <main className="page page-narrow">
        <h1>Sign in to Pivot / CompanyOS</h1>
        <p className="lede">
          Sign in with your operator token or your CompanyOS workspace account. Credentials stay in this browser only.
          {getToken() ? ' The saved token was not accepted.' : ''}
        </p>
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <button type="button" className={`btn btn-small ${mode === 'token' ? 'btn-primary' : ''}`} onClick={() => setMode('token')}>Operator Token</button>
          <button type="button" className={`btn btn-small ${mode === 'account' ? 'btn-primary' : ''}`} onClick={() => setMode('account')}>Account Sign-In</button>
          <button type="button" className={`btn btn-small ${mode === 'register' ? 'btn-primary' : ''}`} onClick={() => setMode('register')}>Create Workspace</button>
        </div>
        {authError && <p className="offline" role="alert">{authError}</p>}
        {mode === 'token' ? (
          <Form className="stack" onSubmit={() => setToken(value.trim())}>
            <label className="field">
              <span>Token</span>
              <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
            </label>
            <div><button className="btn btn-primary" type="submit" disabled={!value.trim()}>Open dashboard</button></div>
          </Form>
        ) : (
          <Form className="stack" onSubmit={() => void submitAccount()}>
            {mode === 'register' && (
              <>
                <label className="field">
                  <span>Your Name</span>
                  <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Founder" />
                </label>
                <label className="field">
                  <span>Workspace Name</span>
                  <input value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} placeholder="My Company Studio" />
                </label>
              </>
            )}
            <label className="field">
              <span>Email</span>
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
            </label>
            <label className="field">
              <span>Password</span>
              <input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <div>
              <button className="btn btn-primary" type="submit" disabled={busy || !email.trim() || password.length < 8}>
                {busy ? 'Signing in…' : mode === 'register' ? 'Create Workspace & Sign In' : 'Sign In'}
              </button>
            </div>
          </Form>
        )}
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
  const l = status.limits;
  const keys: [string, boolean][] = [
    ['Anthropic (thinking)', status.keys.anthropic],
    ['Exa (research)', status.keys.exa],
    ['Apollo (finding people)', status.keys.apollo],
    ['Instantly (sending)', status.keys.instantly],
  ];
  const rows: [string, string | number][] = [
    ['Emails per batch', l.batchSize],
    ['Default budget per test', `$${l.testBudgetUsd.toFixed(2)}`],
    ['Cycles before a test stops', l.maxCycles],
    ['Tests in the market at once', l.maxInMarket],
    ['Takeoff', `${Math.round(l.takeoffBar * 100)}% after ${l.takeoffMinSent} sent`],
  ];
  return (
    <div className="status" ref={box}>
      <button className={`status-chip ${stopped ? 'is-stopped' : status.live ? 'is-live' : 'is-dry'}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="status-mode">
          <span className="status-dot" aria-hidden="true" />
          {stopped ? 'Sending stopped' : status.live ? 'Live sending' : 'Dry run'}
        </span>
        <span className="status-count">{status.sentToday} of {l.dailySendCap} sent today</span>
        <Meter value={status.sentToday} of={l.dailySendCap} wide />
      </button>
      {open && (
        <div className="status-panel" role="dialog" aria-label="Sending status">
          <p className={`mode-line ${status.live ? 'is-live' : 'is-dry'}`}>
            {status.live ? 'Live sending. Approving a batch sends real email to real people.' : 'Dry run. Pivot drafts everything and sends nothing, even after you approve.'}
          </p>
          {rows.map(([label, value]) => (
            <div key={label} className="status-row">
              <span>{label}</span>
              <b>{value}</b>
            </div>
          ))}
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
            {status.auth === 'token'
              ? `This dashboard is protected by a token. Workspace: ${status.workspace}.`
              : status.auth === 'viewer'
                ? 'You are viewing the public showcase: everything is shown, nothing can be changed, and email addresses are masked.'
                : 'This dashboard only answers this computer.'}
          </p>
          {status.auth === 'viewer' && <OwnerSignIn />}
          {status.auth === 'token' && (
            <button className="btn btn-small" onClick={() => setToken('')}>Forget the token in this browser</button>
          )}
        </div>
      )}
    </div>
  );
}

/** The main navigation: where each link goes and the view it is current for. */
const NAV: [string, string, View][] = [
  ['#/studio', 'Company-in-a-Box', 'studio'],
  ['#/', 'New test', 'home'],
  ['#/companies', 'Companies', 'companies'],
  ['#/tests', 'Tests', 'board'],
  ['#/ideas', 'Ideas', 'ideas'],
  ['#/open-source', 'Open source', 'repos'],
  ['#/approvals', 'Approvals', 'approvals'],
  ['#/learnings', 'Learnings', 'learnings'],
  ['#/system', 'System', 'system'],
];

export function App() {
  const route = useRoute();
  const { data: status, error } = usePoll<Status>('/status', 5000);
  const pending = status?.pendingApprovals ?? 0;
  const newIdeas = status?.newIdeas ?? 0;

  useEffect(() => {
    document.title = pending > 0 ? `(${pending}) Pivot` : 'Pivot';
  }, [pending]);

  const viewer = status?.auth === 'viewer';
  const blocked = error && (error.status === 401 || error.status === 403 || (!status && error.status === 0));
  const current = route.view === 'test' ? 'board' : route.view;
  const views: Record<View, () => JSX.Element> = {
    studio: () => <CompanyBoxStudio status={status} />,
    review: () => <Review status={status}/>,
    companies: () => <Companies status={status} />,
    home: () => <Launch status={status} />,
    board: () => <Board />,
    ideas: () => <Ideas />,
    repos: () => <Repos status={status} />,
    approvals: () => <Approvals status={status} />,
    learnings: () => <Learnings />,
    system: () => <System status={status} />,
  };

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
        {!blocked && (
          <nav className="nav" aria-label="Main">
            {NAV.map(([href, label, view]) => (
              <a
                key={href}
                href={href}
                aria-current={view === current ? 'page' : undefined}
                className={href === '#/approvals' && pending > 0 ? 'has-pending' : undefined}
              >
                {label}
                {href === '#/ideas' && newIdeas > 0 && <span className="count count-quiet">{newIdeas}</span>}
                {href === '#/approvals' && pending > 0 && <span className="count">{pending}</span>}
              </a>
            ))}
          </nav>
        )}
        {status && !blocked && <StatusArea status={status} />}
      </header>
      <div className="main">
        {error && !blocked && status && (
          <p className="offline" role="status">Lost contact with Pivot. Showing the last numbers received.</p>
        )}
        {status && !blocked && status.sendingStopped !== null && (
          <div className="stopped-banner" role="alert">
            <strong>All sending is stopped.</strong>
            <span className="stopped-reason">{status.sendingStopped}</span>
            {route.view !== 'system' && <a href="#/system">Open System to allow it again</a>}
          </div>
        )}
        {status?.demo && <p className="showcase-note">Local demo · Chicago is a sample. New runs stay queued in memory. No providers or workers run. Restart to reset.</p>}
        {viewer && !blocked && (
          <p className="showcase-note" role="note">
            Public showcase. Everything here is real and can be read; nothing can be changed without the owner&apos;s sign-in, and email addresses are masked.
          </p>
        )}
        {blocked ? (
          <TokenGate error={error} />
        ) : route.view === 'test' ? (
          <TestDetailView key={route.id} id={route.id} tab={route.tab} status={status} />
        ) : (
          views[route.view]()
        )}
      </div>
    </div>
  );
}
