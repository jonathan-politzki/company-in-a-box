// The inbox of ideas that came from the market instead of from you: problems
// real people named in a discovery test, and open-source projects worth
// selling. Nothing here is a test until you start one.
import { useState } from 'react';
import { post, usePoll } from '../api';
import type { IdeaList, IdeaView, TestSummary } from '../api';
import { DESK_CHECK_TITLE, LicenceReviewed, RepoFacts, RepoName } from '../paths';
import { count, Empty, ExternalLink, hostOf, openTest, plural, Problem, Seg, stageName, timeAgo, useAction } from '../ui';

type Source = '' | 'discovery' | 'repo';
type StatusFilter = 'new' | 'started' | 'dismissed';

let remembered: { source: Source; status: StatusFilter } = { source: '', status: 'new' };

/** One idea with what it rests on. Used here and on a discovery test's page. */
export function IdeaCard({ idea: c, onChange, showSource = true }: { idea: IdeaView; onChange: () => void; showSource?: boolean }) {
  const action = useAction(onChange);
  const [reviewed, setReviewed] = useState(false);
  const restricted = c.repo?.license_class === 'restricted';
  const unusable = c.repo ? !c.repo.canStart : false;
  const cannot = action.busy || unusable || (restricted && !reviewed);
  const start = (deskOnly: boolean) =>
    action.run(async () => openTest((await post<{ test: TestSummary }>(`/ideas/${c.id}/start`, { deskOnly, licenseReviewed: reviewed })).test));
  const replies = c.evidence.filter((e) => e.kind === 'reply');
  const facts = c.evidence.filter((e) => e.kind === 'repo');

  return (
    <li className={`cand cand-${c.status}`}>
      <div className="cand-head">
        <span className={`tag tag-kind tag-kind-${c.source}`}>{c.source === 'repo' ? 'Open source' : 'From discovery'}</span>
        {c.score != null && (
          <span className="cand-score" title="How strong the evidence is, 0 to 100"><b>{Math.round(c.score)}</b> of 100 on evidence</span>
        )}
        <span className="muted cand-when">Filed {timeAgo(c.created_at)}</span>
      </div>
      <h3 className="cand-title">{c.title}</h3>
      <p className="cand-idea">{c.idea}</p>

      {replies.length > 0 && (
        <div className="cand-evidence">
          <h4>{replies.length === 1 ? 'A real person wrote' : `${count(replies.length)} real people wrote`}</h4>
          <ul className="real-quotes">{replies.map((e, i) => <li key={i}>{e.text}</li>)}</ul>
        </div>
      )}
      {c.repo && (
        <div className="cand-evidence">
          <h4>The project</h4>
          <RepoName repo={c.repo} />
          <RepoFacts repo={c.repo} />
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
        <p className="cand-from">From the discovery test <a href={`#/tests/${c.sourceTest.slug}`}>{c.sourceTest.idea}</a></p>
      )}

      {c.status === 'new' && (
        <div className="cand-actions">
          {restricted && <LicenceReviewed checked={reviewed} set={setReviewed} />}
          <div className="cand-buttons">
            <button type="button" className="btn btn-primary" disabled={cannot} onClick={() => void start(false)}>Start test</button>
            <button type="button" className="btn" disabled={cannot} onClick={() => void start(true)} title={DESK_CHECK_TITLE}>
              Start as desk check
            </button>
            <button type="button" className="btn cand-dismiss" disabled={action.busy} onClick={() => void action.run(() => post(`/ideas/${c.id}/dismiss`))}>
              Dismiss
            </button>
          </div>
          {unusable && <p className="muted">This project has no licence, so a test cannot be started on it.</p>}
        </div>
      )}
      {c.status === 'started' && c.test && (
        <p className="cand-from">
          Started: <a href={`#/tests/${c.test.slug}`}>{c.test.idea}</a> <span className="muted">({stageName(c.test.stage).toLowerCase()})</span>
        </p>
      )}
      {c.status === 'dismissed' && <p className="muted">Dismissed. The evidence is kept.</p>}
      <Problem error={action.error} />
    </li>
  );
}

export function Ideas() {
  const [f, setF] = useState(remembered);
  const set = (patch: Partial<typeof remembered>) => setF((remembered = { ...f, ...patch }));
  const { data, error, reload, loading } = usePoll<IdeaList>(`/ideas?status=${f.status}${f.source ? `&source=${f.source}` : ''}`, 6000, true);
  const t = data?.totals;
  const nothingEver = t ? t.new + t.started + t.dismissed === 0 : false;
  const fresh = (n: number) => (f.status === 'new' && t ? ` ${count(n)}` : '');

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
      <p className="lede">
        Problems real people named when a discovery test asked them, and open-source projects with strong pull and weak go-to-market. Nothing here is a test
        until you start one.
      </p>

      {!data && error && <Problem error={error} />}
      {data && nothingEver && (
        <Empty title="No ideas from the market yet">
          Ask a kind of person what their problems are, or index open-source projects. <a href="#/">Start a discovery test</a> or open{' '}
          <a href="#/open-source">Open source</a>.
        </Empty>
      )}
      {data && !nothingEver && (
        <>
          <div className="filters">
            <Seg
              label="Where the idea came from"
              value={f.source}
              set={(source) => set({ source })}
              options={[
                ['', 'All'],
                ['discovery', `From discovery${fresh(t?.bySource.discovery ?? 0)}`],
                ['repo', `Open source${fresh(t?.bySource.repo ?? 0)}`],
              ]}
            />
            <Seg
              label="Status"
              value={f.status}
              set={(status) => set({ status })}
              options={[['new', 'New'], ['started', 'Started'], ['dismissed', 'Dismissed']]}
            />
          </div>
          {data.ideas.length === 0 ? (
            <Empty title="Nothing here">No ideas match these filters.</Empty>
          ) : (
            <ul className={`cands ${loading ? 'is-loading' : ''}`}>
              {data.ideas.map((c) => <IdeaCard key={c.id} idea={c} onChange={reload} />)}
            </ul>
          )}
        </>
      )}
    </main>
  );
}
