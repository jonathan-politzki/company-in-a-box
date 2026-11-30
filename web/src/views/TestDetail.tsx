import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, del, post, usePoll } from '../api';
import type { Hypothesis, Status, TestDetail } from '../api';
import { Sandbox } from './Sandbox';
import { SendsFromLine, SendsFromPanel } from './Mailboxes';
import { DeskReportView, DiscoveryView, OriginLine, ProjectsView } from './Desk';
import { SyntheticStamp } from '../paths';
import {
  count,
  dateTime,
  EffectList,
  EmailPreview,
  Empty,
  parseDesk,
  ExternalLink,
  hostOf,
  money,
  percent,
  plural,
  Problem,
  safeHref,
  Spend,
  STAGE_NAME,
  StateTag,
  TakeoffTag,
  timeAgo,
  until,
  useAction,
} from '../ui';

type Detail = TestDetail;

// ---------- controls ----------

export type Tab = 'overview' | 'desk' | 'discovery' | 'hypothesis' | 'outreach' | 'page' | 'people' | 'research' | 'activity' | 'company';

function Controls({ d, reload, go: goTo }: { d: Detail; reload: () => void; go: (tab: Tab) => void }) {
  const t = d.test;
  const action = useAction();
  const [panel, setPanel] = useState<null | 'budget' | 'conclude'>(null);
  const [amount, setAmount] = useState('');
  const [verdict, setVerdict] = useState('no_pull');
  const [reason, setReason] = useState('');
  const [said, setSaid] = useState<string | null>(null);

  if (t.status === 'concluded') {
    return (
      <div className="controls">
        <div className="controls-row">
          <button className="btn" onClick={() => goTo('company')}>
            Graduate into a company
          </button>
        </div>
      </div>
    );
  }
  const go = (fn: () => Promise<unknown>) =>
    action.run(async () => {
      setSaid(null);
      await fn();
      reload();
    });
  const paused = t.status === 'paused';
  const canRun = !t.waitingOnYou && t.stage !== 'awaiting_capacity' && t.stage !== 'awaiting_approval' && t.stage !== 'desk_done';
  const blockedByUnknown = t.uncertainEffects > 0;

  return (
    <div className="controls">
      <div className="controls-row">
        {paused ? (
          <button
            className="btn btn-primary"
            disabled={action.busy || blockedByUnknown}
            title={blockedByUnknown ? 'Resolve the outside action below first' : undefined}
            onClick={() => void go(() => post(`/tests/${t.id}/resume`))}
          >
            Resume
          </button>
        ) : (
          <>
            <button
              className="btn btn-primary"
              disabled={action.busy || t.running || !canRun}
              title={t.waitingOnYou ? 'Waiting for your approval first' : t.stage === 'awaiting_capacity' ? 'Waiting for a place in the market' : undefined}
              onClick={() =>
                void go(async () => {
                  const r = await post<{ queued: boolean; message: string }>(`/tests/${t.id}/run`);
                  setSaid(r.message);
                })
              }
            >
              {t.running ? 'Running…' : 'Run next stage now'}
            </button>
            <button className="btn" disabled={action.busy} onClick={() => void go(() => post(`/tests/${t.id}/pause`))}>
              Pause
            </button>
          </>
        )}
        <button className="btn" aria-expanded={panel === 'budget'} onClick={() => setPanel(panel === 'budget' ? null : 'budget')}>
          Add budget
        </button>
        <button className="btn" aria-expanded={panel === 'conclude'} onClick={() => setPanel(panel === 'conclude' ? null : 'conclude')}>
          Conclude
        </button>
        {t.waitingOnYou && (
          <a className="btn btn-needs" href="#/approvals">
            Review what is waiting
          </a>
        )}
        {blockedByUnknown && (
          <button className="btn btn-needs" onClick={() => goTo(unknownTab(d))}>
            Check the outside action
          </button>
        )}
      </div>

      {panel === 'budget' && (
        <form
          className="controls-panel"
          onSubmit={(e) => {
            e.preventDefault();
            void go(async () => {
              const body = { addBudgetUsd: Number(amount) };
              await post(paused ? `/tests/${t.id}/resume` : `/tests/${t.id}/budget`, body);
              setAmount('');
              setPanel(null);
            });
          }}
        >
          <label className="field field-inline">
            <span>Add to the budget</span>
            <span className="money-input">
              <span aria-hidden="true">$</span>
              <input type="number" inputMode="decimal" min="0.5" step="0.5" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus aria-label="Dollars to add" />
            </span>
          </label>
          <button className="btn btn-primary" type="submit" disabled={action.busy || !(Number(amount) > 0)}>
            {paused ? 'Add budget and resume' : 'Add budget'}
          </button>
        </form>
      )}

      {panel === 'conclude' && (
        <form
          className="controls-panel controls-panel-col"
          onSubmit={(e) => {
            e.preventDefault();
            void go(async () => {
              await post(`/tests/${t.id}/conclude`, { verdict, reason });
              setPanel(null);
            });
          }}
        >
          <fieldset className="choices">
            <legend>Your verdict</legend>
            {[
              ['pull', 'Pull'],
              ['no_pull', 'No pull'],
              ['inconclusive', 'Inconclusive'],
            ].map(([v, label]) => (
              <label key={v} className={`choice choice-${v}`}>
                <input type="radio" name="verdict" value={v} checked={verdict === v} onChange={() => setVerdict(v)} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
          <label className="field">
            <span>Why</span>
            <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={4000} />
          </label>
          <p className="muted">Concluding stops the test for good and cancels any email still waiting for approval.</p>
          <div>
            <button className="btn btn-primary" type="submit" disabled={action.busy || !reason.trim()}>
              Conclude test
            </button>
          </div>
        </form>
      )}
      {said && (
        <p className="said" role="status">
          {said}
        </p>
      )}
      <Problem error={action.error} />
    </div>
  );
}

/** An unknown outcome is shown on the overview; otherwise the ledger lives under Activity. */
const unknownTab = (d: Detail): Tab => (d.effects.some((e) => e.uncertain) ? 'overview' : 'activity');

// ---------- where it stands in the portfolio ----------

function DeskScore({ score, reason }: { score: number; reason: string | null }) {
  const parsed = reason ? parseDesk(reason) : null;
  return (
    <div className="desk">
      <div className="desk-top">
        <p className="stand-value">
          {Math.round(score)}
          <span className="dd-of"> of 100</span>
        </p>
        <p className="muted">From desk research only. No one has been asked yet.</p>
      </div>
      {!parsed ? (
        <p className="stand-why">{reason || 'No reasons were recorded with this score.'}</p>
      ) : (
        <>
          {parsed.headline && <p className="desk-headline">{parsed.headline}</p>}
          <ul className="desk-parts">
            {parsed.parts.map((p) => (
              <li key={p.name}>
                <div className="desk-part-head">
                  <b>{p.name}</b>
                  <span className="desk-part-score">
                    {p.score}
                    <span className="dd-of"> of {p.of}</span>
                  </span>
                  <span className="meter meter-wide" aria-hidden="true">
                    <span style={{ width: `${(p.score / p.of) * 100}%` }} />
                  </span>
                </div>
                <p>{p.text}</p>
              </li>
            ))}
          </ul>
          {parsed.sources.length > 0 && (
            <details className="fold">
              <summary>
                Notes cited <span className="muted">{parsed.sources.length}</span>
              </summary>
              <ul className="desk-sources">
                {parsed.sources.map((x) => (
                  <li key={x.id}>
                    <span className="desk-source-id">{x.id}</span>
                    {x.url ? <ExternalLink href={x.url}>{hostOf(x.url)}</ExternalLink> : <span className="muted">Pivot's own guess, not read from a source</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}

function Standing({ d }: { d: Detail }) {
  const p = d.portfolio;
  const t = d.test;
  const sig = p.signal;
  const bar = p.takeoffRule.bar;
  // The signal bar runs from 0 to three times the takeoff bar, so the bar itself sits a third of the way along.
  const scale = bar * 3;
  const lowerAt = sig.lower == null ? 0 : Math.min(100, (sig.lower / scale) * 100);
  const rateAt = sig.rate == null ? 0 : Math.min(100, (sig.rate / scale) * 100);
  const enough = sig.sent >= p.takeoffRule.minSent;
  return (
    <div className="standing">
      <div className={`stand ${p.takeoffAt ? 'stand-lift' : ''}`}>
        <h3>Signal</h3>
        {sig.lower == null ? (
          <p className="stand-value stand-none">Nothing sent yet</p>
        ) : (
          <p className="stand-value">
            {percent(sig.lower)}
            <span className="dd-of"> at least</span>
          </p>
        )}
        <p className="stand-why">{sig.text}</p>
        {sig.lower != null && (
          <div className="signal-bar" role="img" aria-label={`Cautious rate ${percent(sig.lower)}, observed rate ${percent(sig.rate)}, takeoff bar ${percent(bar)}`}>
            <span className="signal-range" style={{ left: `${lowerAt}%`, width: `${Math.max(0.5, rateAt - lowerAt)}%` }} />
            <span className="signal-low" style={{ left: `${lowerAt}%` }} />
            <span className="signal-mark" style={{ left: `${(bar / scale) * 100}%` }}>
              <span>takeoff at {percent(bar)}</span>
            </span>
          </div>
        )}
        <p className="muted">
          {p.takeoffAt
            ? `Took off ${timeAgo(p.takeoffAt)}. It is served ahead of every other test.`
            : sig.lower == null
              ? `A positive response is a positive reply or a sign-up. Takeoff is ${percent(bar)} or more, cautiously, after at least ${p.takeoffRule.minSent} sent.`
              : enough
                ? `The cautious figure is the low end of what ${count(sig.sent)} sends can support. Takeoff is ${percent(bar)} or more.`
                : `Too few sent to call it: takeoff needs at least ${p.takeoffRule.minSent} sent and ${percent(bar)} or more, cautiously.`}
        </p>
      </div>

      <div className="stand stand-next">
        <h3>{t.status === 'concluded' ? 'Finished' : 'What happens next'}</h3>
        {t.status === 'concluded' ? (
          <p className="stand-why">This test is concluded. Nothing more will run.</p>
        ) : (
          <>
            <p className="stand-value stand-when">
              {d.job ? (d.job.status === 'running' ? 'Running now' : new Date(d.job.runAt).getTime() > Date.now() + 5000 ? `Next run ${until(d.job.runAt)}` : 'Queued to run') : 'Nothing queued'}
            </p>
            {/* The reason a test is paused is already above, next to Resume. */}
            <p className="stand-why">{t.status === 'paused' && t.pause_reason && d.waiting?.includes(t.pause_reason) ? 'Paused for the reason above. Resume it to continue.' : d.waiting}</p>
            {d.job && (
              <p className="muted">
                {d.job.status === 'queued' && new Date(d.job.runAt).getTime() > Date.now() + 5000 ? `${dateTime(d.job.runAt)}. ` : ''}
                Attempt {Math.max(1, d.job.attempts + (d.job.status === 'queued' ? 1 : 0))} of {d.job.maxAttempts}.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ---------- graduate ----------

function Graduate({ d }: { d: Detail }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<{ dir: string; files: string[] } | null>(null);
  const action = useAction();
  return (
    <div className="graduate">
      {!open && !done && (
        <button className="btn" onClick={() => setOpen(true)}>
          Graduate into a company
        </button>
      )}
      {open && !done && (
        <div className="controls-panel controls-panel-col">
          <p>
            Graduating writes this test out as a folder that can become its own company: the brief, the customer profile, the research, the landing page as a site, the outreach, and the contacts in a private subfolder. It only
            writes files on the machine running Pivot. Nothing is bought, deployed or sent.
          </p>
          <div className="decide-buttons">
            <button
              className="btn btn-primary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  setDone(await post<{ dir: string; files: string[] }>(`/tests/${d.test.id}/graduate`));
                })
              }
            >
              {action.busy ? 'Writing…' : 'Write the company folder'}
            </button>
            <button className="btn" disabled={action.busy} onClick={() => setOpen(false)}>
              Not now
            </button>
          </div>
          <Problem error={action.error} />
        </div>
      )}
      {done && (
        <div className="controls-panel controls-panel-col" role="status">
          <p>
            <b>Graduated.</b> {plural(done.files.length, 'file')} written to:
          </p>
          <p className="mono path">{done.dir}</p>
          <p className="muted">Contacts and replies are in its private folder, which git ignores. Next, attach a domain below.</p>
        </div>
      )}
    </div>
  );
}

// ---------- custom domains ----------

function Domains({ d, reload }: { d: Detail; reload: () => void }) {
  const [host, setHost] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);
  const action = useAction();
  const go = (fn: () => Promise<unknown>) =>
    action.run(async () => {
      await fn();
      reload();
    });
  return (
    <>
      <p className="lede">
        Serve this test's landing page on a domain of its own. Attaching a name only records it. Point the name's DNS at Pivot's public address first, then mark it active: from then on, visitors to that name see this page.
      </p>
      {d.domains.length > 0 && (
        <ul className="domains">
          {d.domains.map((x) => (
            <li key={x.hostname} className="domain">
              <b className="mono">{x.hostname}</b>
              <span className={`tag ${x.status === 'active' ? 'tag-pull' : 'tag-quiet'}`}>{x.status === 'active' ? 'Active' : 'Pending'}</span>
              <span className="muted domain-note">{x.status === 'active' ? 'The page is served on this name.' : 'Recorded. Nothing is served on it yet.'}</span>
              <span className="domain-actions">
                {x.status === 'pending' &&
                  (confirming === x.hostname ? (
                    <>
                      <button
                        className="btn btn-primary btn-small"
                        disabled={action.busy}
                        onClick={() =>
                          void go(async () => {
                            await post(`/tests/${d.test.id}/domains/${encodeURIComponent(x.hostname)}/activate`);
                            setConfirming(null);
                          })
                        }
                      >
                        Its DNS points here: mark active
                      </button>
                      <button className="btn btn-small" onClick={() => setConfirming(null)}>
                        Not yet
                      </button>
                    </>
                  ) : (
                    <button className="btn btn-small" onClick={() => setConfirming(x.hostname)}>
                      Mark active
                    </button>
                  ))}
                <button className="btn btn-small" disabled={action.busy} onClick={() => void go(() => del(`/tests/${d.test.id}/domains/${encodeURIComponent(x.hostname)}`))}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form
        className="domain-add"
        onSubmit={(e) => {
          e.preventDefault();
          void go(async () => {
            await post(`/tests/${d.test.id}/domains`, { hostname: host });
            setHost('');
          });
        }}
      >
        <label className="field">
          <span>Host name</span>
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="www.example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        </label>
        <button className="btn" type="submit" disabled={action.busy || !host.trim()}>
          Attach domain
        </button>
      </form>
      <Problem error={action.error} />
    </>
  );
}

// ---------- hypothesis ----------

function Chips({ items }: { items: string[] | undefined }) {
  if (!items?.length) return <span className="muted">Not specified</span>;
  return (
    <span className="chips">
      {items.map((x, i) => (
        <span key={i} className="chip">
          {x}
        </span>
      ))}
    </span>
  );
}

const sizeLabel = (s: string) => {
  const [a, b] = s.split(',');
  return b ? `${a} to ${b} people` : `${a}+ people`;
};

function HypothesisCard({ h }: { h: Hypothesis }) {
  return (
    <div className="hyp">
      <p className="hyp-customer">{h.icp?.summary || 'No customer described yet.'}</p>
      <div className="hyp-grid">
        <div>
          <h3>What hurts</h3>
          <p>{h.pain}</p>
        </div>
        <div>
          <h3>What we would offer</h3>
          <p>{h.offer}</p>
        </div>
        <div className="crit crit-win">
          <h3>Proves it</h3>
          <p>{h.success_criteria}</p>
        </div>
        <div className="crit crit-kill">
          <h3>Kills it</h3>
          <p>{h.kill_criteria}</p>
        </div>
      </div>
      <dl className="facts">
        <dt>Titles</dt>
        <dd>
          <Chips items={h.icp?.titles} />
        </dd>
        <dt>Industries</dt>
        <dd>
          <Chips items={h.icp?.industries} />
        </dd>
        <dt>Company size</dt>
        <dd>
          <Chips items={h.icp?.companySizes?.map(sizeLabel)} />
        </dd>
        <dt>Where</dt>
        <dd>
          <Chips items={h.icp?.locations} />
        </dd>
      </dl>
      {h.angles?.length > 0 && (
        <>
          <h3>Pitch angles</h3>
          <ul className="angles">
            {h.angles.map((a, i) => (
              <li key={i}>
                <b>{a.name}</b>
                <span>{a.pitch}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

const HYP_STATUS: Record<string, string> = { active: 'Current', kept: 'Kept', pivoted: 'Replaced', killed: 'Killed' };

function changed(prev: Hypothesis | undefined, h: Hypothesis): { field: string; from: string; to: string }[] {
  if (!prev) return [];
  const out: { field: string; from: string; to: string }[] = [];
  const cmp = (field: string, a: string | undefined, b: string | undefined) => {
    if ((a ?? '').trim() !== (b ?? '').trim()) out.push({ field, from: a ?? '', to: b ?? '' });
  };
  cmp('Customer', prev.icp?.summary, h.icp?.summary);
  cmp('What hurts', prev.pain, h.pain);
  cmp('Offer', prev.offer, h.offer);
  cmp('Kills it', prev.kill_criteria, h.kill_criteria);
  return out;
}

function Lineage({ hyps }: { hyps: Hypothesis[] }) {
  const byId = new Map(hyps.map((h) => [h.id, h]));
  return (
    <ol className="lineage">
      {hyps.map((h, i) => {
        const prev = h.parent_id ? byId.get(h.parent_id) : undefined;
        const diffs = changed(prev, h);
        return (
          <li key={h.id} className={`lin lin-${h.status}`}>
            <div className="lin-head">
              <b>Version {h.version}</b>
              <span className={`tag tag-hyp-${h.status}`}>{HYP_STATUS[h.status] ?? h.status}</span>
              <span className="muted">{dateTime(h.created_at)}</span>
            </div>
            <p className="lin-why-label">{prev ? `Why it changed from version ${prev.version}` : i === 0 ? 'Why this hypothesis' : 'Why'}</p>
            <p className="lin-why">{h.rationale}</p>
            {diffs.length > 0 && (
              <dl className="lin-diffs">
                {diffs.map((d) => (
                  <div key={d.field}>
                    <dt>{d.field}</dt>
                    <dd>
                      <span className="was">{d.from || '(empty)'}</span>
                      <span className="now">{d.to || '(empty)'}</span>
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {!prev && <p className="lin-icp">{h.icp?.summary}</p>}
          </li>
        );
      })}
    </ol>
  );
}

// ---------- research ----------

const KIND_NAME: Record<string, string> = {
  competitor: 'Competitors',
  trend: 'Trends',
  pain: 'Pains people describe',
  technology: 'Technology',
  buyer: 'Buyers',
  other: 'Other',
};

function Research({ d }: { d: Detail }) {
  const kinds = Object.keys(KIND_NAME).filter((k) => d.notes.some((n) => n.kind === k));
  const guesses = d.notes.filter((n) => n.confidence !== 'sourced').length;
  return (
    <>
      <p className="muted">
        {d.notes.length - guesses} from pages Pivot read, {guesses} marked as a guess.
      </p>
      <div className="notes">
        {kinds.map((k) => (
          <div key={k} className="note-group">
            <h3>{KIND_NAME[k]}</h3>
            <ul>
              {d.notes
                .filter((n) => n.kind === k)
                .map((n) => {
                  const href = n.confidence === 'sourced' ? safeHref(n.source_url) : null;
                  return (
                    <li key={n.id} className={href ? 'note' : 'note note-guess'}>
                      <p>{n.claim}</p>
                      {href ? (
                        <p className="note-source">
                          Source: <ExternalLink href={href}>{n.source_title || hostOf(href)}</ExternalLink>
                          {n.source_title && <span className="muted"> ({hostOf(href)})</span>}
                        </p>
                      ) : (
                        <p className="note-source">
                          <span className="guess-mark">Guess</span> Pivot's own reasoning, not read from a source.
                        </p>
                      )}
                    </li>
                  );
                })}
            </ul>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------- landing page ----------

function PagePreview({ d }: { d: Detail }) {
  const page = d.page!;
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    let off = false;
    setHtml(null);
    setFailed(false);
    api<{ html: string }>(`/tests/${d.test.id}/page`)
      .then((p) => !off && setHtml(p.html))
      .catch(() => !off && setFailed(true));
    return () => {
      off = true;
    };
  }, [d.test.id, page.id]);

  return (
    <>
      <div className="page-bar">
        <div>
          <b>{page.title}</b> <span className={`tag ${page.status === 'live' ? 'tag-running' : 'tag-quiet'}`}>{page.status}</span>
          <p className="page-url">
            <ExternalLink href={page.url}>{page.url}</ExternalLink>
          </p>
        </div>
        <div className="seg-control" role="group" aria-label="Preview width">
          <button type="button" aria-pressed={!narrow} onClick={() => setNarrow(false)}>
            Wide
          </button>
          <button type="button" aria-pressed={narrow} onClick={() => setNarrow(true)}>
            Phone
          </button>
        </div>
      </div>
      <div className={`frame ${narrow ? 'frame-narrow' : ''}`}>
        {html !== null ? (
          // No allow-* tokens: the page cannot run scripts, submit forms or reach this dashboard.
          <iframe title={`Preview of ${page.title}`} sandbox="" srcDoc={html} loading="lazy" referrerPolicy="no-referrer" />
        ) : (
          <p className="muted frame-wait">{failed ? 'The preview could not be loaded. Open the link above instead.' : 'Loading preview…'}</p>
        )}
      </div>
      <p className="muted">The preview is static. Opening the link counts as a page view; the preview does not.</p>
    </>
  );
}

// ---------- prospects ----------

function Prospects({ d }: { d: Detail }) {
  const [all, setAll] = useState(false);
  const rows = all ? d.prospects : d.prospects.slice(0, 10);
  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Title</th>
              <th>Company</th>
              <th>Status</th>
              <th>Found via</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>
                  {safeHref(p.linkedin_url) ? <ExternalLink href={p.linkedin_url}>{p.name || '(no name)'}</ExternalLink> : p.name || '(no name)'}
                  {p.email && <span className="sub">{p.email}</span>}
                </td>
                <td>{p.title}</td>
                <td>
                  {p.company}
                  {p.country && <span className="sub">{p.country}</span>}
                </td>
                <td>
                  <span className={`tag tag-p-${p.status}`}>{p.status}</span>
                </td>
                <td>{p.source}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.prospects.length > 10 && (
        <button className="btn btn-small" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${d.prospects.length}`}
        </button>
      )}
    </>
  );
}

// ---------- variants ----------

const rate = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '');

function Variants({ d }: { d: Detail }) {
  const best = Math.max(0, ...d.variants.map((v) => v.metrics?.positive ?? 0));
  return (
    <div className="variants">
      {d.variants.map((v) => {
        const m = v.metrics;
        const sent = m ? m.sent : 0;
        const leading = !!m && best > 0 && m.positive === best && d.variants.filter((x) => (x.metrics?.positive ?? 0) === best).length === 1;
        return (
          <article key={v.id} className={`variant ${leading ? 'variant-lead' : ''} ${v.status === 'retired' ? 'variant-retired' : ''}`}>
            <header>
              <span className="variant-letter">{v.label}</span>
              <div>
                <b>{v.angle}</b>
                <span className="muted">
                  {v.status}
                  {leading ? ', most positive replies' : ''}
                </span>
              </div>
            </header>
            {m && (
              <dl className="vnums">
                <div>
                  <dt>Sent</dt>
                  <dd>{m.sent}</dd>
                  {m.dryRun > 0 && <span className="sub">{m.dryRun} dry run</span>}
                </div>
                <div>
                  <dt>Replies</dt>
                  <dd>{m.replies}</dd>
                  <span className="sub">{rate(m.replies, sent)}</span>
                </div>
                <div className={m.positive > 0 ? 'good' : ''}>
                  <dt>Positive</dt>
                  <dd>{m.positive}</dd>
                  <span className="sub">{rate(m.positive, sent)}</span>
                </div>
                <div>
                  <dt>Clicks</dt>
                  <dd>{m.linkClicks}</dd>
                </div>
                <div className={m.signups > 0 ? 'good' : ''}>
                  <dt>Sign-ups</dt>
                  <dd>{m.signups}</dd>
                </div>
              </dl>
            )}
            <EmailPreview to={<span className="muted">Each matching prospect</span>} subject={v.subject} body={v.body} />
          </article>
        );
      })}
    </div>
  );
}

// ---------- replies and messages ----------

const CLASS_NAME: Record<string, string> = {
  positive: 'Positive',
  neutral: 'Neutral',
  negative: 'Negative',
  unsubscribe: 'Unsubscribe',
  auto_reply: 'Auto-reply',
  bounce: 'Bounce',
};

function who(m: Detail['messages'][number]): ReactNode {
  const p = m.prospect;
  if (!p) return <span className="muted">Unknown sender</span>;
  return (
    <>
      <b>{p.name || p.email || 'Unknown'}</b>
      {(p.title || p.company) && <span>, {[p.title, p.company].filter(Boolean).join(' at ')}</span>}
    </>
  );
}

function Messages({ d }: { d: Detail }) {
  const inbound = d.messages.filter((m) => m.direction === 'in');
  const outbound = d.messages.filter((m) => m.direction === 'out');
  const signups = d.events.recent.filter((e) => e.kind === 'signup');
  const count = (s: string) => outbound.filter((m) => m.status === s).length;
  const outSummary = (['sent', 'dry_run', 'held', 'failed', 'cancelled'] as const)
    .filter((s) => count(s) > 0)
    .map((s) => `${count(s)} ${s.replace('_', ' ')}`)
    .join(', ');

  return (
    <>
      {inbound.length === 0 ? (
        <p className="muted">No replies yet.</p>
      ) : (
        <ul className="replies">
          {inbound.map((m) => (
            <li key={m.id} className={`reply reply-${m.classification ?? 'none'}`}>
              <div className="reply-head">
                <span className={`tag tag-c-${m.classification ?? 'none'}`}>{CLASS_NAME[m.classification ?? ''] ?? 'Unsorted'}</span>
                <span className="reply-who">{who(m)}</span>
                {m.variantLabel && <span className="muted">answering variant {m.variantLabel}</span>}
                <span className="muted reply-when">{timeAgo(m.created_at)}</span>
              </div>
              <p className="reply-body">{m.body}</p>
            </li>
          ))}
        </ul>
      )}

      {signups.length > 0 && (
        <>
          <h3>Sign-ups on the page</h3>
          <ul className="signups">
            {signups.map((e) => (
              <li key={e.id}>
                <span>{typeof e.data?.email === 'string' ? e.data.email : 'Someone signed up'}</span>
                <span className="muted">{timeAgo(e.created_at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {outbound.length > 0 && (
        <details className="fold">
          <summary>
            Outgoing email <span className="muted">{outSummary}</span>
          </summary>
          <ol className="emails">
            {outbound.map((m) => (
              <li key={m.id}>
                <EmailPreview
                  to={who(m)}
                  subject={m.subject}
                  body={m.body}
                  meta={
                    <>
                      <span className={`tag tag-o-${m.status}`}>{m.status.replace('_', ' ')}</span>
                      {m.variantLabel && <span className="variant-chip">Variant {m.variantLabel}</span>}
                      {m.sent_at && <span className="muted">{dateTime(m.sent_at)}</span>}
                      {m.error && <span className="problem-inline">{m.error}</span>}
                    </>
                  }
                />
              </li>
            ))}
          </ol>
        </details>
      )}
    </>
  );
}

// ---------- runs ----------

function duration(a: string, b: string | null): string {
  if (!b) return '';
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function Runs({ d }: { d: Detail }) {
  const total = d.runs.reduce((sum, r) => sum + r.cost_usd, 0);
  return (
    <>
      <p className="muted">
        {d.runs.length} run{d.runs.length === 1 ? '' : 's'}, {money(total)} in total. Newest first.
      </p>
      <ul className="runs">
        {d.runs.map((r) => (
          <li key={r.id} className={`run run-${r.status}`}>
            <details>
              <summary>
                <span className="run-stage">{STAGE_NAME[r.stage] ?? r.stage}</span>
                <span className={`tag tag-r-${r.status}`}>{r.status === 'ok' ? 'Done' : r.status === 'failed' ? 'Failed' : r.status === 'abandoned' ? 'Taken over' : 'Running'}</span>
                <span className="run-what">{r.error || r.summary || (r.status === 'running' ? 'In progress' : '')}</span>
                <span className="run-meta">
                  <span>{dateTime(r.started_at)}</span>
                  <span>{duration(r.started_at, r.ended_at)}</span>
                  <b>{money(r.cost_usd)}</b>
                </span>
              </summary>
              {(r.summary || r.error) && <p className="run-full">{r.error || r.summary}</p>}
              <pre className="log">{r.log || 'This run wrote no log lines.'}</pre>
            </details>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------- the view ----------

function Section({ id, title, count, children }: { id: string; title: string; count?: number; children: ReactNode }) {
  return (
    <section className="block" id={id} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>
        {title}
        {count !== undefined && <span className="h-count">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

/** Ideas started in this session, by slug: lets a new test's page open on its idea at once. */
const started = new Map<string, string>();
export const rememberStarted = (slug: string, idea: string) => void started.set(slug, idea);

const TABS: Tab[] = ['overview', 'desk', 'discovery', 'hypothesis', 'outreach', 'page', 'people', 'research', 'activity', 'company'];

/** The open tab is part of the address (#/tests/slug/outreach), so it can be linked to and Back works. */
export function TestDetailView({ id, tab: asked }: { id: string; tab: string; status: Status | null }) {
  const { data: d, error, reload } = usePoll<Detail>(`/tests/${encodeURIComponent(id)}`, 3000);
  // A desk check opens on its report: that is the thing the person came to read.
  const home: Tab = d && (d.origin?.deskOnly || d.test.stage === 'desk_done') ? 'desk' : 'overview';
  const tab: Tab = (TABS as string[]).includes(asked) ? (asked as Tab) : home;
  const setTab = (next: Tab) => {
    window.location.hash = `#/tests/${encodeURIComponent(id)}${next === home ? '' : `/${next}`}`;
  };

  if (!d) {
    // Straight after "Start test" the idea is already known, so the page opens on it while the first answer loads.
    const idea = started.get(id);
    return (
      <main className="page">
        <a className="back" href="#/tests">
          All tests
        </a>
        {idea && !error ? (
          <header className="test-head">
            <div className="test-state">
              <span className="tag tag-running">Creating its sandbox</span>
            </div>
            <h1 className="idea-title">{idea}</h1>
          </header>
        ) : error ? (
          <Problem error={error} />
        ) : (
          <p className="muted">Loading…</p>
        )}
      </main>
    );
  }

  const t = d.test;
  const m = d.metrics;
  const p = d.portfolio;
  const current = [...d.hypotheses].reverse().find((h) => h.status === 'active') ?? d.hypotheses[d.hypotheses.length - 1];
  const replies = d.messages.filter((x) => x.direction === 'in').length;
  const unknown = d.effects.filter((e) => e.uncertain).length;

  const discovery = t.kind === 'discovery';
  const deskTab = { key: 'desk' as Tab, label: 'Desk report' };
  const tabs: { key: Tab; label: string; count?: number }[] = [
    ...(home === 'desk' ? [deskTab] : []),
    { key: 'overview', label: 'Overview' },
    // A discovery test has no idea to check from the desk and no page: it has questions, and the ideas that come back.
    ...(discovery ? [{ key: 'discovery' as Tab, label: 'Questions and ideas', count: d.candidates.length || undefined }] : home === 'desk' ? [] : [deskTab]),
    { key: 'hypothesis', label: discovery ? 'Who is asked' : 'Hypothesis', count: d.hypotheses.length > 1 ? d.hypotheses.length : undefined },
    { key: 'outreach', label: 'Outreach', count: replies > 0 ? replies : undefined },
    ...(discovery ? [] : [{ key: 'page' as Tab, label: 'Page' }]),
    { key: 'people', label: 'People', count: d.prospects.length || undefined },
    { key: 'research', label: 'Research', count: d.notes.length || undefined },
    { key: 'activity', label: 'Activity', count: d.runs.length || undefined },
    { key: 'company', label: 'Company' },
  ];

  return (
    <main className="page">
      <a className="back" href="#/tests">
        All tests
      </a>
      <header className="test-head">
        <div className="test-state">
          {t.takeoff_at && <TakeoffTag />}
          <StateTag test={t} />
          <span className="muted">
            Cycle {t.cycle}, started {timeAgo(t.created_at)}
          </span>
        </div>
        <h1 className="idea-title">{t.idea}</h1>
        <OriginLine d={d} />
        {t.status !== 'concluded' && <SendsFromLine sf={d.sendsFrom} />}
        {t.status === 'concluded' && t.verdict_reason && <p className={`verdict verdict-${t.verdict ?? 'inconclusive'}`}>{t.verdict_reason}</p>}
        {t.status === 'paused' && t.pause_reason && <p className="verdict verdict-paused">{t.pause_reason}</p>}
        <Controls d={d} reload={reload} go={setTab} />
      </header>

      <div className="tabs" role="tablist" aria-label="Parts of this test">
        {tabs.map((x) => (
          <button key={x.key} type="button" role="tab" id={`tab-${x.key}`} aria-selected={tab === x.key} aria-controls="tab-panel" onClick={() => setTab(x.key)}>
            {x.label}
            {x.count !== undefined && <span className="tab-count">{count(x.count)}</span>}
          </button>
        ))}
      </div>

      <div className="tab-panel" id="tab-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'overview' && (
          <>
            {unknown > 0 && (
              <Section id="actions" title="Outside actions" count={d.effects.length}>
                <p className="lede">Pivot started an action and does not know whether it went through. It stopped this test rather than risk doing it twice. Check, record what you found, then resume.</p>
                <EffectList effects={d.effects} onChange={reload} />
              </Section>
            )}

            <Sandbox d={d} go={setTab} />

            <Standing d={d} />

            <ProjectsView d={d} />

            <dl className="numbers">
              <div>
                <dt>People found</dt>
                <dd>{count(m.prospects)}</dd>
              </div>
              <div>
                <dt>Sent</dt>
                <dd>{count(m.sent)}</dd>
                {m.dryRun > 0 && <span className="sub">{count(m.dryRun)} dry run</span>}
              </div>
              <div>
                <dt>Replies</dt>
                <dd>{count(m.replies)}</dd>
              </div>
              <div className={m.positive > 0 ? 'good' : ''}>
                <dt>Positive</dt>
                <dd>{count(m.positive)}</dd>
              </div>
              <div>
                <dt>Clicks</dt>
                <dd>{count(m.linkClicks)}</dd>
              </div>
              <div className={m.signups > 0 ? 'good' : ''}>
                <dt>Sign-ups</dt>
                <dd>{count(m.signups)}</dd>
              </div>
              <div className="numbers-spend">
                <dt>Spend</dt>
                <dd>
                  <Spend spent={t.spent_usd} budget={t.budget_usd} />
                </dd>
              </div>
            </dl>

            <Section id="customer" title={current ? `Who it is for, version ${current.version}` : 'Who it is for'}>
              {current ? (
                <div className="hyp hyp-brief">
                  <p className="hyp-customer">{current.icp?.summary || 'No customer described yet.'}</p>
                  <div className="hyp-grid">
                    <div className="crit crit-win">
                      <h3>Proves it</h3>
                      <p>{current.success_criteria}</p>
                    </div>
                    <div className="crit crit-kill">
                      <h3>Kills it</h3>
                      <p>{current.kill_criteria}</p>
                    </div>
                  </div>
                  <div>
                    <button type="button" className="btn btn-small" onClick={() => setTab('hypothesis')}>
                      Read the full hypothesis
                    </button>
                  </div>
                </div>
              ) : (
                <Empty title="No hypothesis yet">Pivot writes one after it has researched the space.</Empty>
              )}
            </Section>

            <Section id="desk" title="Desk score">
              {p.deskScore == null ? (
                <p className="muted">Not scored yet. Pivot scores an idea from research alone, before it may use a place in the market.</p>
              ) : (
                <DeskScore score={p.deskScore} reason={p.deskScoreReason} />
              )}
              {d.panel && !discovery && (
                <p className="syn-pointer">
                  <SyntheticStamp />
                  <span>
                    A synthetic panel of {plural(d.panel.size, 'made-up respondent')} scored it {d.panel.score == null ? 'without a number' : `${Math.round(d.panel.score)} of 100`}. Not market evidence.
                  </span>
                  <button type="button" className="linklike" onClick={() => setTab('desk')}>
                    Read the desk report
                  </button>
                </p>
              )}
            </Section>
          </>
        )}

        {tab === 'desk' && <DeskReportView d={d} reload={reload} />}

        {tab === 'discovery' && <DiscoveryView d={d} current={current} reload={reload} />}

        {tab === 'hypothesis' && (
          <>
            <Section id="hypothesis" title={current ? `Hypothesis, version ${current.version}` : 'Hypothesis'}>
              {current ? <HypothesisCard h={current} /> : <Empty title="No hypothesis yet">Pivot writes one after it has researched the space.</Empty>}
            </Section>
            {d.hypotheses.length > 0 && (
              <Section id="lineage" title="How the hypothesis changed" count={d.hypotheses.length}>
                <Lineage hyps={d.hypotheses} />
              </Section>
            )}
          </>
        )}

        {tab === 'outreach' && (
          <>
            {d.sendsFrom && (
              <Section id="sends-from" title="Sends from">
                <SendsFromPanel testId={t.id} sf={d.sendsFrom} concluded={t.status === 'concluded'} reload={reload} />
              </Section>
            )}
            <Section id="replies" title="Replies" count={replies}>
              <Messages d={d} />
            </Section>
            <Section id="variants" title="Pitches being compared" count={d.variants.length}>
              {d.variants.length ? <Variants d={d} /> : <Empty title="No outreach drafted yet">Pivot drafts a few different pitches once it has found people to write to.</Empty>}
            </Section>
          </>
        )}

        {tab === 'page' && (
          <Section id="page" title="Landing page">
            {d.page ? <PagePreview d={d} /> : <Empty title="No page built yet">Pivot builds one when the test gets a place in the market.</Empty>}
          </Section>
        )}

        {tab === 'people' && (
          <Section id="prospects" title="People" count={d.prospects.length}>
            {d.prospects.length ? <Prospects d={d} /> : <Empty title="No one found yet">Pivot looks for people who match the hypothesis after the page is built.</Empty>}
          </Section>
        )}

        {tab === 'research' && (
          <>
            {d.learnings.length > 0 && (
              <Section id="learned" title="Learned from this test" count={d.learnings.length}>
                <ul className="learned">
                  {d.learnings.map((l) => (
                    <li key={l.id}>
                      <p>{l.text}</p>
                      {l.evidence && <p className="evidence">{l.evidence}</p>}
                    </li>
                  ))}
                </ul>
              </Section>
            )}
            <Section id="research" title="Research notes" count={d.notes.length}>
              {d.notes.length ? <Research d={d} /> : <Empty title="No research notes yet">Research is the first thing Pivot does for a new test.</Empty>}
            </Section>
          </>
        )}

        {tab === 'activity' && (
          <>
            <Section id="runs" title="Run history" count={d.runs.length}>
              {d.runs.length ? <Runs d={d} /> : <p className="muted">Nothing has run yet.</p>}
            </Section>
            <Section id="ledger" title="Outside actions" count={d.effects.length}>
              {d.effects.length ? (
                <>
                  <p className="muted">Everything Pivot did outside for this test: searches, lookups, campaigns, sends. Each is recorded before it happens, so nothing is done twice.</p>
                  <EffectList effects={d.effects} onChange={reload} />
                </>
              ) : (
                <p className="muted">Pivot has not called any outside service for this test yet.</p>
              )}
            </Section>
          </>
        )}

        {tab === 'company' && (
          <>
            <Section id="company" title="Make it a company">
              <Graduate d={d} />
            </Section>
            <Section id="domains" title="Custom domains">
              <Domains d={d} reload={reload} />
            </Section>
          </>
        )}
      </div>
    </main>
  );
}
