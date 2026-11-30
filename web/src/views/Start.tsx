// The three ways to start: an idea of your own, no idea yet (ask people), or
// an open-source project to sell. The idea form itself lives in Home.tsx and
// is passed in; the other two are here.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { post, usePoll } from '../api';
import type { RepoList, RepoView, SenderAnswer, TestSummary } from '../api';
import { Licence, RepoName, Sells, SenderLine, starsPerDay } from '../paths';
import { count, Problem, useAction } from '../ui';
import { rememberStarted } from './TestDetail';

export type StartMode = 'idea' | 'discovery' | 'repo';

const MODES: { key: StartMode; title: string; sub: string }[] = [
  { key: 'idea', title: 'I have an idea', sub: 'Test it against real people, or check it from the desk first.' },
  { key: 'discovery', title: 'Find ideas for me', sub: 'Ask a kind of person what their problems are.' },
  { key: 'repo', title: 'Sell an open-source project', sub: 'Take a project people already use to market.' },
];

/** Kept while the dashboard is open, so coming back lands on the way you were using. */
let rememberedMode: StartMode = 'idea';

function open(test: TestSummary) {
  rememberStarted(test.slug, test.idea);
  window.location.hash = `#/tests/${test.slug}`;
}

/** A yes/no switch with the consequence written next to it. */
export function DeskOnlyToggle({ on, set, id }: { on: boolean; set: (v: boolean) => void; id: string }) {
  return (
    <label className={`desk-toggle ${on ? 'is-on' : ''}`} htmlFor={id}>
      <input id={id} type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
      <span>
        <b>Desk check only</b>
        <span className="desk-toggle-sub">Research, a hypothesis, a synthetic panel and a score. It costs cents and sends nothing to anyone. You read the report, then decide whether to take it to market.</span>
      </span>
    </label>
  );
}

// ---------- discovery ----------

function DiscoveryForm({ onCreated }: { onCreated: () => void }) {
  const [who, setWho] = useState('');
  const sender = usePoll<SenderAnswer>('/sender', 30000);
  const action = useAction();
  const ready = who.trim().length > 0 && who.trim().length <= 4000 && !action.busy;
  const submit = () =>
    action.run(async () => {
      const made = await post<{ test: TestSummary }>('/tests', { idea: who.trim(), kind: 'discovery' });
      onCreated();
      open(made.test);
    });
  return (
    <form
      className="idea"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void submit();
      }}
    >
      <label htmlFor="who-text" className="sr-only">
        Who to ask
      </label>
      <textarea
        id="who-text"
        value={who}
        onChange={(e) => setWho(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ready) void submit();
        }}
        placeholder="Who should Pivot ask? A role at a kind of company: heads of operations at US freight brokers."
        rows={3}
      />
      <p className="idea-count muted">People at work, in the United States, in a role that can be named. Pivot narrows a vague answer or stops and says why.</p>
      {sender.data && <SenderLine profile={sender.data.profile} />}
      <div className="idea-foot">
        <p className="idea-hint">Pivot works out two or three questions, finds these people and drafts short emails that ask about their problems. Nothing is emailed until you approve it. The problems they name come back under Ideas.</p>
        <button className="btn btn-primary btn-big" type="submit" disabled={!ready}>
          {action.busy ? 'Starting…' : 'Start asking'}
        </button>
      </div>
      <Problem error={action.error} />
    </form>
  );
}

// ---------- an open-source project ----------

function RepoChoice({ repo, picked, pick }: { repo: RepoView; picked: boolean; pick: () => void }) {
  return (
    <li>
      <label className={`repo-pick ${picked ? 'is-on' : ''} ${repo.canStart ? '' : 'is-off'}`}>
        <input type="radio" name="repo-pick" checked={picked} onChange={pick} disabled={!repo.canStart} />
        <span className="repo-pick-main">
          <b>{repo.full_name}</b>
          {repo.description && <span className="repo-desc">{repo.description}</span>}
        </span>
        <span className="repo-pick-facts">
          <span>{count(repo.stars)} stars</span>
          {repo.stars_per_day != null && <span>{starsPerDay(repo.stars_per_day)} a day</span>}
          <Licence repo={repo} />
        </span>
      </label>
    </li>
  );
}

function RepoForm({ onCreated }: { onCreated: () => void }) {
  const index = usePoll<RepoList>('/repos?sort=gap&limit=6', 30000, true);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<RepoView | null>(null);
  const [deskOnly, setDeskOnly] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const look = useAction();
  const action = useAction();

  const choose = (r: RepoView | null) => {
    setPicked(r);
    setReviewed(false);
    action.clear();
  };
  const lookUp = () =>
    look.run(async () => {
      const r = await post<{ repo: RepoView }>('/repos', { repo: text.trim() });
      choose(r.repo);
      setText('');
      index.reload();
    });
  const blocked = !picked || !picked.canStart || (picked.license_class === 'restricted' && !reviewed);
  const submit = () =>
    action.run(async () => {
      if (!picked) return;
      const made = await post<{ test: TestSummary }>(`/repos/${encodeURIComponent(picked.id)}/start`, { deskOnly, licenseReviewed: reviewed });
      onCreated();
      open(made.test);
    });
  const top = (index.data?.repos ?? []).filter((r) => !r.candidate?.testSlug);

  return (
    <form
      className="idea repo-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked && !action.busy) void submit();
      }}
    >
      <div className="repo-paste">
        <label className="field">
          <span>Paste a project</span>
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && text.trim()) {
                e.preventDefault();
                void lookUp();
              }
            }}
            placeholder="owner/name or a github.com link"
            spellCheck={false}
            autoCapitalize="off"
          />
        </label>
        <button type="button" className="btn" disabled={!text.trim() || look.busy} onClick={() => void lookUp()}>
          {look.busy ? 'Reading GitHub…' : 'Look it up'}
        </button>
      </div>
      <Problem error={look.error} />

      {top.length > 0 && (
        <fieldset className="repo-picks">
          <legend>
            Or pick from the index, widest gap between pull and go-to-market first. <a href="#/open-source">See all {count(index.data?.totals.indexed ?? top.length)}</a>
          </legend>
          <ul>
            {picked && !top.some((r) => r.id === picked.id) && <RepoChoice repo={picked} picked pick={() => choose(picked)} />}
            {top.map((r) => (
              <RepoChoice key={r.id} repo={r} picked={picked?.id === r.id} pick={() => choose(r)} />
            ))}
          </ul>
        </fieldset>
      )}
      {index.data && top.length === 0 && !picked && (
        <p className="idea-count muted">
          The index is empty. Paste a project above, or <a href="#/open-source">run the index</a> to find projects with strong pull and weak go-to-market.
        </p>
      )}

      {picked && (
        <div className="repo-picked">
          <RepoName repo={picked} />
          <dl className="repo-facts">
            <div>
              <dt>Licence</dt>
              <dd>
                <Licence repo={picked} meaning />
              </dd>
            </div>
            <div>
              <dt>Commercial offering</dt>
              <dd>
                <Sells value={picked.has_commercial_offering} />
              </dd>
            </div>
          </dl>
          {picked.license_class === 'restricted' && (
            <label className="choice repo-reviewed">
              <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
              <span>I have read the licence and what I would offer fits it</span>
            </label>
          )}
        </div>
      )}

      <DeskOnlyToggle on={deskOnly} set={setDeskOnly} id="repo-desk-only" />
      <div className="idea-foot">
        <p className="idea-hint">
          Pivot studies the project, who uses it and who would pay, then runs it like any other test. Outreach says plainly that it is independent of the project and its maintainers. Nothing is emailed until you approve it.
        </p>
        <button className="btn btn-primary btn-big" type="submit" disabled={blocked || action.busy}>
          {action.busy ? 'Starting…' : deskOnly ? 'Run desk check' : 'Start test'}
        </button>
      </div>
      <Problem error={action.error} />
    </form>
  );
}

// ---------- the chooser ----------

export function StartBox({ idea, onCreated }: { idea: ReactNode; onCreated: () => void }) {
  const [mode, setModeState] = useState<StartMode>(rememberedMode);
  const setMode = (m: StartMode) => {
    rememberedMode = m;
    setModeState(m);
  };
  return (
    <div className="start">
      <div className="start-modes" role="radiogroup" aria-label="How to start">
        {MODES.map((m) => (
          <button key={m.key} type="button" role="radio" aria-checked={mode === m.key} className="start-mode" onClick={() => setMode(m.key)}>
            <span className="start-mode-title">{m.title}</span>
            <span className="start-mode-sub">{m.sub}</span>
          </button>
        ))}
      </div>
      {mode === 'idea' ? idea : mode === 'discovery' ? <DiscoveryForm onCreated={onCreated} /> : <RepoForm onCreated={onCreated} />}
    </div>
  );
}
