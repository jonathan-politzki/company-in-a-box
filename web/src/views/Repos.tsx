// The index of open-source projects: which are growing, what their licence
// allows, how wide the gap is between how much people want them and how well
// they are sold, and whether they already sell something.
import { useState } from 'react';
import { post, usePoll } from '../api';
import type { LicenseClass, RepoList, RepoView, Status, TestSummary } from '../api';
import { DESK_CHECK_TITLE, Licence, RepoName, Sells, starsPerDay } from '../paths';
import { count, Empty, Form, openTest, plural, Problem, Said, Seg, Select, timeAgo, until, useAction } from '../ui';

type Sort = 'gap' | 'growth' | 'stars';
let remembered: { sort: Sort; license: '' | LicenseClass } = { sort: 'gap', license: '' };

const SORTS: [Sort, string][] = [['gap', 'Widest gap'], ['growth', 'Fastest growing'], ['stars', 'Most stars']];
const LICENCE_OPTIONS: [string, string][] = [
  ['', 'Any licence'],
  ['permissive', 'Permissive: may be sold'],
  ['restricted', 'Restricted: read it first'],
  ['none', 'No licence'],
];
const CLASS_NAME: Record<LicenseClass, string> = { permissive: 'Permissive', restricted: 'Restricted', none: 'No licence' };

function RepoRow({ r, operator, onChange }: { r: RepoList['repos'][number]; operator: boolean; onChange: () => void }) {
  const action = useAction(onChange);
  const [reviewed, setReviewed] = useState(false);
  const restricted = r.license_class === 'restricted';
  const at = `/repos/${encodeURIComponent(r.id)}`;
  const start = (deskOnly: boolean) =>
    action.run(async () => openTest((await post<{ test: TestSummary }>(`${at}/start`, { deskOnly, licenseReviewed: reviewed })).test));
  const cannot = action.busy || (restricted && !reviewed);
  return (
    <li className={`repo-row ${r.canStart ? '' : 'repo-row-off'}`}>
      <div className="repo-cell repo-cell-name">
        <RepoName repo={r} />
        {(r.language || r.topics.length > 0) && <span className="repo-topics">{[r.language, ...r.topics.slice(0, 4)].filter(Boolean).join(', ')}</span>}
      </div>
      <div className="repo-cell repo-cell-num">
        <span className="cell-label">Growth</span>
        <span className="cell-value">{r.stars_per_day == null ? '–' : starsPerDay(r.stars_per_day)}</span>
        <span className="cell-sub">{r.stars_per_day == null ? 'not known' : 'stars a day'}</span>
      </div>
      <div className="repo-cell repo-cell-num">
        <span className="cell-label">Stars</span>
        <span className="cell-value">{count(r.stars)}</span>
        <span className="cell-sub">{count(r.forks)} forks</span>
      </div>
      <div className="repo-cell repo-cell-gap">
        <span className="cell-label">Gap</span>
        <span className="gap-score">
          <b>{r.gtm_gap_score == null ? '–' : Math.round(r.gtm_gap_score)}</b>
          {r.gtm_gap_score != null && <span className="cell-sub">of 100</span>}
        </span>
        <span className="gap-reason">{r.gtm_gap_reason ?? (r.gtm_gap_score == null ? 'Not scored yet. The next index run scores it.' : '')}</span>
        <span className="gap-sells"><Sells value={r.has_commercial_offering} /></span>
      </div>
      <div className="repo-cell repo-cell-licence">
        <span className="cell-label">Licence</span>
        <Licence repo={r} />
      </div>
      <div className="repo-cell repo-cell-act">
        {r.candidate?.testSlug ? (
          <a className="btn btn-small" href={`#/tests/${r.candidate.testSlug}`}>Open its test</a>
        ) : r.canStart ? (
          <>
            {restricted && (
              <label className="repo-reviewed-inline">
                <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} />
                <span>I have read the licence</span>
              </label>
            )}
            <button type="button" className="btn btn-primary btn-small" disabled={cannot} onClick={() => void start(false)}>
              Start test
            </button>
            <button type="button" className="btn btn-small" disabled={cannot} onClick={() => void start(true)} title={DESK_CHECK_TITLE}>
              Desk check
            </button>
          </>
        ) : (
          <span className="muted repo-cannot">Cannot be started</span>
        )}
        {operator && !r.candidate?.testSlug && (
          <button type="button" className="linklike repo-dismiss" disabled={action.busy} onClick={() => void action.run(() => post(`${at}/dismiss`))}>
            Dismiss
          </button>
        )}
      </div>
      {action.error && <div className="repo-cell repo-cell-wide"><Problem error={action.error} /></div>}
    </li>
  );
}

export function Repos({ status }: { status: Status | null }) {
  const [f, setF] = useState(remembered);
  const set = (patch: Partial<typeof remembered>) => setF((remembered = { ...f, ...patch }));
  const { data, error, reload, loading } = usePoll<RepoList>(`/repos?sort=${f.sort}${f.license ? `&license=${f.license}` : ''}&limit=200`, 8000, true);
  const [text, setText] = useState('');
  const [said, setSaid] = useState<string | null>(null);
  const add = useAction(reload);
  const run = useAction(reload);
  const operator = !!status?.operator;
  const ix = data?.index;

  const addOne = () =>
    add.run(async () => {
      setSaid(null);
      const r = await post<{ repo: RepoView }>('/repos', { repo: text.trim() });
      setText('');
      setSaid(`Added ${r.repo.full_name}. ${r.repo.licenseMeaning}`);
    });

  return (
    <main className="page">
      <div className="section-head">
        <h1>Open-source projects</h1>
        {data && (
          <p className="tally">
            <span>{plural(data.totals.indexed, 'project')} indexed</span>
            <span>{count(data.totals.byLicense.permissive)} may be sold</span>
            {ix?.lastFetchedAt && <span>Refreshed {timeAgo(ix.lastFetchedAt)}</span>}
          </p>
        )}
      </div>
      <p className="lede">
        Projects people already want, where nobody is doing the selling. Any of them can be run as its own small company: Company in a Box studies who uses it and who
        would pay, then tests that like any idea. Company in a Box is independent of every project here, and outreach says so.
      </p>

      <div className="repo-tools">
        <Form className="repo-paste" onSubmit={() => text.trim() && !add.busy && void addOne()}>
          <label className="field">
            <span>Add a project</span>
            <input type="text" value={text} onChange={(e) => setText(e.target.value)} placeholder="owner/name or a github.com link" spellCheck={false} autoCapitalize="off" />
          </label>
          <button type="submit" className="btn" disabled={!text.trim() || add.busy}>{add.busy ? 'Reading GitHub…' : 'Add'}</button>
        </Form>
        {operator && (
          <div className="repo-index">
            <button
              type="button"
              className="btn"
              disabled={run.busy || ix?.queued || ix?.running}
              onClick={() => void run.run(async () => setSaid((await post<{ message: string }>('/repos/index')).message))}
            >
              {ix?.running ? 'Index is running…' : ix?.queued ? 'Index run queued' : 'Run the index'}
            </button>
            <span className="muted">
              {ix?.queued && ix.nextRunAt && new Date(ix.nextRunAt).getTime() > Date.now() + 60000
                ? `Next run ${until(ix.nextRunAt)}.`
                : 'Reads GitHub for growing projects and scores each one. A worker does it.'}
            </span>
          </div>
        )}
      </div>
      <Said text={said} />
      <Problem error={add.error ?? run.error} />

      {!data && error && <Problem error={error} />}
      {data && (
        <>
          <dl className="licence-key" aria-label="What each licence class means">
            {(['permissive', 'restricted', 'none'] as const).map((k) => (
              <div key={k} className={`licence-key-${k}`}>
                <dt>{CLASS_NAME[k]} <span className="muted">{count(data.totals.byLicense[k])}</span></dt>
                <dd>{data.licenseMeaning[k]}</dd>
              </div>
            ))}
          </dl>

          <div className="filters">
            <Seg label="Order" value={f.sort} set={(sort) => set({ sort })} options={SORTS} />
            <Select label="Licence" value={f.license} set={(v) => set({ license: v as '' | LicenseClass })} options={LICENCE_OPTIONS} />
          </div>

          {data.repos.length === 0 ? (
            data.totals.indexed === 0 ? (
              <Empty title="No projects indexed yet">{operator ? 'Run the index to find growing projects, or add one by name above.' : 'Add a project by name above.'}</Empty>
            ) : (
              <Empty title="No projects match">Nothing fits this filter.</Empty>
            )
          ) : (
            <div className={`repo-board ${loading ? 'is-loading' : ''}`}>
              <div className="repo-head" aria-hidden="true">
                <span>Project</span>
                <span className="r">Growth</span>
                <span className="r">Stars</span>
                <span>Gap between pull and go-to-market</span>
                <span>Licence</span>
                <span />
              </div>
              <ul>{data.repos.map((r) => <RepoRow key={r.id} r={r} operator={operator} onChange={reload} />)}</ul>
            </div>
          )}
        </>
      )}
    </main>
  );
}
