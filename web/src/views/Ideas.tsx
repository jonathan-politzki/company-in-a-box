// The inbox of ideas that came from the market instead of from you: problems
// real people named in a discovery test, and open-source projects worth
// selling. Nothing here is a test until you start one.
import { useState } from 'react';
import { post, usePoll } from '../api';
import type { IdeaList, IdeaView, TestSummary } from '../api';
import { Licence, RepoName, Sells } from '../paths';
import { count, Empty, ExternalLink, hostOf, plural, Problem, STAGE_NAME, timeAgo, useAction } from '../ui';
import { rememberStarted } from './TestDetail';

type Source = '' | 'discovery' | 'repo';
type StatusFilter = 'new' | 'started' | 'dismissed';

let remembered: { source: Source; status: StatusFilter } = { source: '', status: 'new' };

/** One idea with what it rests on. Used here and on a discovery test's page. */
export function IdeaCard({ idea: c, onChange, showSource = true }: { idea: IdeaView; onChange: () => void; showSource?: boolean }) {
  const action = useAction();
  const [reviewed, setReviewed] = useState(false);
  const restricted = c.repo?.license_class === 'restricted';
  const unusable = c.repo ? !c.repo.canStart : false;
  const start = (deskOnly: boolean) =>
    action.run(async () => {
      const made = await post<{ test: TestSummary }>(`/ideas/${c.id}/start`, { deskOnly, licenseReviewed: reviewed });
      onChange();
      rememberStarted(made.test.slug, made.test.idea);
      window.location.hash = `#/tests/${made.test.slug}`;
    });
  const replies = c.evidence.filter((e) => e.kind === 'reply');
  const facts = c.evidence.filter((e) => e.kind === 'repo');

  return (
    <li className={`cand cand-${c.status}`}>
      <div className="cand-head">
        <span className={`tag tag-kind tag-kind-${c.source}`}>{c.source === 'repo' ? 'Open source' : 'From discovery'}</span>
        {c.score != null && (
          <span className="cand-score" title="How strong the evidence is, 0 to 100">
            <b>{Math.round(c.score)}</b> of 100 on evidence
          </span>
        )}
        <span className="muted cand-when">Filed {timeAgo(c.created_at)}</span>
      </div>
      <h3 className="cand-title">{c.title}</h3>
      <p className="cand-idea">{c.idea}</p>

      {replies.length > 0 && (
        <div className="cand-evidence">
          <h4>{replies.length === 1 ? 'A real person wrote' : `${count(replies.length)} real people wrote`}</h4>
          <ul className="real-quotes">
            {replies.map((e, i) => (
              <li key={i}>{e.text}</li>
            ))}
          </ul>
        </div>
      )}
      {c.repo && (
        <div className="cand-evidence">
          <h4>The project</h4>
          <RepoName repo={c.repo} />
          <dl className="repo-facts">
            <div>
              <dt>Licence</dt>
              <dd>
                <Licence repo={c.repo} meaning />
              </dd>
            </div>
            <div>
              <dt>Commercial offering</dt>
              <dd>
                <Sells value={c.repo.has_commercial_offering} />
              </dd>
            </div>
          </dl>
        </div>
      )}
      {facts.length > 0 && (
        <ul className="cand-facts">
          {facts.map((e, i) => (
            <li key={i}>
              {e.text}
              {e.url && (
                <span className="note-source">
                  {' '}
                  <ExternalLink href={e.url}>{hostOf(e.url)}</ExternalLink>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {showSource && c.sourceTest && (
        <p className="cand-from">
          From the discovery test <a href={`#/tests/${c.sourceTest.slug}`}>{c.sourceTest.idea}</a>
        </p>
      )}

      {c.status === 'new' && (
        <div className="cand-actions">
          {restricted && (
            <label className="choice repo-reviewed">
              <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
              <span>I have read the licence and what I would offer fits it</span>
            </label>
          )}
          <div className="cand-buttons">
            <button type="button" className="btn btn-primary" disabled={action.busy || unusable || (restricted && !reviewed)} onClick={() => void start(false)}>
              Start test
            </button>
            <button type="button" className="btn" disabled={action.busy || unusable || (restricted && !reviewed)} onClick={() => void start(true)} title="Research, hypothesis, synthetic panel and score. Costs cents, sends nothing.">
              Start as desk check
            </button>
            <button
              type="button"
              className="btn cand-dismiss"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await post(`/ideas/${c.id}/dismiss`);
                  onChange();
                })
              }
            >
              Dismiss
            </button>
          </div>
          {unusable && <p className="muted">This project has no licence, so a test cannot be started on it.</p>}
        </div>
      )}
      {c.status === 'started' && c.test && (
        <p className="cand-from">
          Started: <a href={`#/tests/${c.test.slug}`}>{c.test.idea}</a> <span className="muted">({(STAGE_NAME[c.test.stage] ?? c.test.stage).toLowerCase()})</span>
        </p>
      )}
      {c.status === 'dismissed' && <p className="muted">Dismissed. The evidence is kept.</p>}
      <Problem error={action.error} />
    </li>
  );
}

export function Ideas() {
  const [f, setF] = useState(remembered);
  const set = (patch: Partial<typeof remembered>) => {
    const next = { ...f, ...patch };
    remembered = next;
    setF(next);
  };
  const { data, error, reload, loading } = usePoll<IdeaList>(`/ideas?status=${f.status}${f.source ? `&source=${f.source}` : ''}`, 6000, true);
  const t = data?.totals;
  const nothingEver = t ? t.new + t.started + t.dismissed === 0 : false;

  return (
    <main className="page">
      <div className="section-head">
        <h1>Ideas from the market</h1>
        {t && (
          <p className="tally">
            <span>{plural(t.new, 'new idea')}</span>
            <span>{count(t.started)} started</span>
            <span>{count(t.dismissed)} dismissed</span>
          </p>
        )}
      </div>
      <p className="lede">Problems real people named when a discovery test asked them, and open-source projects with strong pull and weak go-to-market. Nothing here is a test until you start one.</p>

      {!data && error && <Problem error={error} />}
      {data && nothingEver && (
        <Empty title="No ideas from the market yet">
          Ask a kind of person what their problems are, or index open-source projects. <a href="#/">Start a discovery test</a> or open <a href="#/open-source">Open source</a>.
        </Empty>
      )}
      {data && !nothingEver && (
        <>
          <div className="filters">
            <div className="seg-control" role="group" aria-label="Where the idea came from">
              {(
                [
                  ['', 'All'],
                  ['discovery', `From discovery${f.status === 'new' && t ? ` ${count(t.bySource.discovery)}` : ''}`],
                  ['repo', `Open source${f.status === 'new' && t ? ` ${count(t.bySource.repo)}` : ''}`],
                ] as const
              ).map(([v, label]) => (
                <button key={v} type="button" aria-pressed={f.source === v} onClick={() => set({ source: v })}>
                  {label}
                </button>
              ))}
            </div>
            <div className="seg-control" role="group" aria-label="Status">
              {(
                [
                  ['new', 'New'],
                  ['started', 'Started'],
                  ['dismissed', 'Dismissed'],
                ] as const
              ).map(([v, label]) => (
                <button key={v} type="button" aria-pressed={f.status === v} onClick={() => set({ status: v })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          {data.ideas.length === 0 ? (
            <Empty title="Nothing here">No ideas match these filters.</Empty>
          ) : (
            <ul className={`cands ${loading ? 'is-loading' : ''}`}>
              {data.ideas.map((c) => (
                <IdeaCard key={c.id} idea={c} onChange={reload} />
              ))}
            </ul>
          )}
        </>
      )}
    </main>
  );
}
