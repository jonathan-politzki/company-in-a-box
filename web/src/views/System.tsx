// The machinery: is work flowing, is any provider failing, did anything
// happen that Company in a Box is not sure about, how much has gone out and been spent.
// And the one control that matters when something looks wrong: stop all sending.
import { useState } from 'react';
import { post, usePoll } from '../api';
import type { Status, SystemReport } from '../api';
import { SenderSection } from './Sender';
import { MailboxesSection } from './Mailboxes';
import { Block, count, dateTime, EffectList, Empty, Form, Loading, Meter, money, plural, Problem, span, Stat, Table, timeAgo, until, useAction } from '../ui';

type Campaigns = { paused: number; failed: string[] };

function StopSwitch({ s, reload }: { s: SystemReport; reload: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [campaigns, setCampaigns] = useState<Campaigns | null>(null);
  const action = useAction(reload);

  if (s.stop.stopped) {
    return (
      <section className="stop stop-on" aria-labelledby="stop-h">
        <h2 id="stop-h">All sending is stopped</h2>
        <p className="stop-reason">{s.stop.reason}</p>
        <p>No send stage runs on any worker. A test that reaches its send stage is paused with this reason. Nothing is lost.</p>
        {campaigns && (
          <div className="stop-campaigns" role="status">
            <p>Campaigns already running at the sending provider: <b>{plural(campaigns.paused, 'campaign')} paused</b>.</p>
            {campaigns.failed.length > 0 && (
              <>
                <p>
                  <b>
                    {plural(campaigns.failed.length, 'campaign')} could not be paused. Pause {campaigns.failed.length === 1 ? 'it' : 'them'} at the provider by
                    hand, now:
                  </b>
                </p>
                <ul className="stop-failed">{campaigns.failed.map((f, i) => <li key={i}>{f}</li>)}</ul>
              </>
            )}
          </div>
        )}
        {!s.operator ? (
          <p className="muted">Only the operator of this Company in a Box can allow sending again.</p>
        ) : confirming ? (
          <div className="stop-confirm">
            <p>
              Allowing sending does not resume anything by itself. Tests paused by the stop stay paused until you resume each one.
              {s.sends.live ? ' Live sending is on: approved batches will go to real people again.' : ''}
            </p>
            <div className="decide-buttons">
              <button
                className="btn btn-primary"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await post('/system/sending/allow');
                    setConfirming(false);
                  })
                }
              >
                {action.busy ? 'Allowing…' : 'Yes, allow sending again'}
              </button>
              <button className="btn" disabled={action.busy} onClick={() => setConfirming(false)}>Keep it stopped</button>
            </div>
          </div>
        ) : (
          <div><button className="btn" onClick={() => setConfirming(true)}>Allow sending again</button></div>
        )}
        <Problem error={action.error} />
      </section>
    );
  }

  const stop = () =>
    action.run(async () => {
      setCampaigns((await post<{ campaigns: Campaigns }>('/system/sending/stop', { reason: reason.trim() })).campaigns);
      setConfirming(false);
      setReason('');
    });
  return (
    <section className="stop" aria-labelledby="stop-h">
      <div className="stop-row">
        <div>
          <h2 id="stop-h">Sending is allowed</h2>
          <p className="muted">
            {s.sends.live ? 'Live sending is on. Approved batches go to real people.' : 'Dry run. Approved batches are recorded and nothing is sent.'} If
            something looks wrong, stop everything first and look second.
          </p>
        </div>
        {s.operator && !confirming && (
          <button className="btn btn-danger btn-big" onClick={() => setConfirming(true)}>Stop all sending</button>
        )}
      </div>
      {confirming && (
        <Form className="stop-confirm" onSubmit={() => reason.trim() && void stop()}>
          <p>
            This stops every send stage on every worker, for every test, at once, and pauses the campaigns already running at the sending provider. Tests keep
            their place; each one that reaches its send stage is paused with your reason, and you resume them one by one afterwards.
          </p>
          <label className="field">
            <span>Why (shown on every view and on each paused test)</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus placeholder="Bounce rate looks wrong" />
          </label>
          <div className="decide-buttons">
            <button className="btn btn-danger" type="submit" disabled={action.busy || !reason.trim()}>
              {action.busy ? 'Stopping…' : 'Yes, stop all sending now'}
            </button>
            <button className="btn" type="button" disabled={action.busy} onClick={() => setConfirming(false)}>Go back</button>
          </div>
        </Form>
      )}
      <Problem error={action.error} />
    </section>
  );
}

// ---------- playbooks ----------

interface PlaybookSummary {
  name: string;
  changes: number;
  current: { id: string; createdAt: string | null; note: string | null; hash: string };
  asShipped: boolean;
}
interface PlaybookVersions {
  name: string;
  versions: { id: string; createdAt: string | null; note: string | null; approvalId: string | null; hash: string; inForce: boolean; content: string }[];
}

function PlaybookHistory({ name, onChange }: { name: string; onChange: () => void }) {
  const at = `/system/playbooks/${encodeURIComponent(name)}`;
  const { data, error, reload } = usePoll<PlaybookVersions>(at, 15000);
  const [confirming, setConfirming] = useState<string | null>(null);
  const action = useAction(() => {
    reload();
    onChange();
  });
  if (!data) return <Loading error={error} />;
  return (
    <ol className="versions">
      {data.versions.map((v) => (
        <li key={v.id} className={v.inForce ? 'version version-on' : 'version'}>
          <div className="version-head">
            <b>{v.id === 'shipped' ? 'As shipped' : v.createdAt ? dateTime(v.createdAt) : v.id}</b>
            {v.inForce && <span className="tag tag-running">In force</span>}
            <span className="muted">{v.id === 'shipped' ? 'The file in playbooks/' : v.note || 'No note'}</span>
            {!v.inForce && (
              <span className="version-actions">
                {confirming === v.id ? (
                  <>
                    <button
                      className="btn btn-primary btn-small"
                      disabled={action.busy}
                      onClick={() =>
                        void action.run(async () => {
                          await post(`${at}/rollback`, { to: v.id });
                          setConfirming(null);
                        })
                      }
                    >
                      Yes, put this text back in force
                    </button>
                    <button className="btn btn-small" onClick={() => setConfirming(null)}>Go back</button>
                  </>
                ) : (
                  <button className="btn btn-small" onClick={() => setConfirming(v.id)}>Roll back to this</button>
                )}
              </span>
            )}
          </div>
          {confirming === v.id && (
            <p className="muted">Every test, in every workspace, follows this text from its next stage on. The version in force now stays in the history.</p>
          )}
          <details className="fold">
            <summary>Read it ({v.content.split('\n').length} lines)</summary>
            <pre className="log">{v.content}</pre>
          </details>
        </li>
      ))}
      <Problem error={action.error} />
    </ol>
  );
}

function Playbooks() {
  const { data, error, reload } = usePoll<{ playbooks: PlaybookSummary[] }>('/system/playbooks', 15000);
  const [open, setOpen] = useState<string | null>(null);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <p className="lede">
        A playbook is the prompt Company in a Box follows for one stage, in every test. Company in a Box may propose a change; it takes effect only when you approve it, and every
        earlier version is kept here so you can go back.
      </p>
      <ul className="playbooks">
        {data.playbooks.map((p) => (
          <li key={p.name} className="playbook">
            <button type="button" className="playbook-head" aria-expanded={open === p.name} onClick={() => setOpen(open === p.name ? null : p.name)}>
              <b>{p.name}</b>
              {p.changes === 0 ? (
                <span className="muted">As shipped. Never changed.</span>
              ) : (
                <span>
                  {plural(p.changes, 'change')}
                  {p.current.createdAt ? `, the last ${timeAgo(p.current.createdAt)}` : ''}
                  {p.asShipped ? '. Back to the shipped text.' : '.'}
                </span>
              )}
              <span className="playbook-open">{open === p.name ? 'Hide history' : 'History'}</span>
            </button>
            {open === p.name && <PlaybookHistory name={p.name} onChange={reload} />}
          </li>
        ))}
      </ul>
    </>
  );
}

function Breakers({ s, reload }: { s: SystemReport; reload: () => void }) {
  const action = useAction(reload);
  const list = s.breakers ?? [];
  if (!list.length) return <p className="muted">No provider has failed recently. Calls to every provider are allowed.</p>;
  return (
    <>
      <ul className="breakers">
        {list.map((b) => (
          <li key={b.provider} className={b.open ? 'breaker breaker-open' : 'breaker'}>
            <b className="breaker-name">{b.provider}</b>
            {b.open ? (
              <span>
                <span className="tag tag-r-failed">Calls paused</span> It failed three times in ten minutes. Company in a Box tries it again{' '}
                {b.openUntil ? until(b.openUntil) : 'soon'}.
              </span>
            ) : (
              <span className="muted">Calls allowed. {plural(b.recentFailures, 'recent failure')}, last {timeAgo(b.updatedAt)}.</span>
            )}
            <button
              className="btn btn-small"
              disabled={action.busy}
              onClick={() => void action.run(() => post(`/system/breakers/${encodeURIComponent(b.provider)}/reset`))}
            >
              {b.open ? 'Allow calls now' : 'Forget failures'}
            </button>
          </li>
        ))}
      </ul>
      <p className="muted">
        Allow calls only after fixing the cause (a key, a quota, an outage that is over). Otherwise the breaker opens again after three more failures.
      </p>
      <Problem error={action.error} />
    </>
  );
}

export function System({ status }: { status: Status | null }) {
  const { data: s, error, reload } = usePoll<SystemReport>('/system', 4000);

  if (!s) {
    return (
      <main className="page">
        <h1>System</h1>
        <Loading error={error} />
      </main>
    );
  }
  const q = s.queue;
  const stuck = !!q && q.due > 0 && q.oldestDueSeconds > 120;

  return (
    <main className="page">
      <div className="section-head">
        <h1>System</h1>
        <p className="tally">
          <span>Workspace {status?.workspace ?? ''}</span>
          <span>as of {dateTime(s.time)}</span>
        </p>
      </div>

      <StopSwitch s={s} reload={reload} />

      <Block id="sys-out" title="Sends and spend">
        <dl className="numbers numbers-4">
          <Stat
            label="Sent today"
            value={
              <>
                {count(s.sends.today)} <span className="dd-of">of {count(s.sends.cap)}</span>
              </>
            }
            sub={s.sends.live ? 'Live sending' : 'Dry run: nothing real is sent'}
          >
            <Meter value={s.sends.today} of={s.sends.cap} wide />
          </Stat>
          <Stat label="Spent today" value={money(s.spend.todayUsd)} sub="by stages started today (UTC)" />
          <Stat label="Spent in total" value={money(s.spend.totalUsd)} sub={`of ${money(s.spend.budgetUsd)} budgeted across tests`} />
          <Stat
            label="Model calls"
            value={count(s.llm.calls)}
            sub={`${money(s.llm.costUsd)} in total, ${count(s.llm.callsToday)} today${s.llm.failed > 0 ? `, ${count(s.llm.failed)} failed` : ''}`}
          />
        </dl>
      </Block>

      <MailboxesSection operator={s.operator} />

      <SenderSection />

      <Block id="sys-unc" title="Unknown outcomes" n={s.uncertain.length}>
        {s.uncertain.length === 0 ? (
          <p className="muted">
            Every outside action is accounted for: {count(s.effects.done ?? 0)} done, {count(s.effects.failed ?? 0)} refused or failed cleanly,{' '}
            {count(s.effects.pending ?? 0)} in progress.
          </p>
        ) : (
          <>
            <p className="lede">
              Company in a Box started each of these and does not know whether it went through (a timeout, or a worker that stopped mid-call). It will not repeat a send or
              a purchase on a guess, so each test waits until you have looked.
            </p>
            <EffectList effects={s.uncertain} onChange={reload} showTest />
          </>
        )}
      </Block>

      {q ? (
        <Block id="sys-q" title="Queue">
          <dl className="numbers numbers-4">
            <Stat label="Waiting" value={count(q.queued)} sub={`${count(q.due)} due now, the rest scheduled`} />
            <Stat label="Running" value={count(q.running)} sub="held by a worker right now" />
            <Stat label="Dead" value={count(q.dead)} sub="used every attempt" className={q.dead > 0 ? 'bad' : ''} />
            <Stat
              label="Oldest wait"
              value={q.due > 0 ? span(q.oldestDueSeconds) : 'none'}
              sub={q.due > 0 ? 'for the job that has been due longest' : 'nothing is due'}
              className={stuck ? 'bad' : ''}
            />
          </dl>
          {stuck && (
            <p className="problem">
              Jobs are due and nothing has picked them up for {span(q.oldestDueSeconds)}. Check that a worker is running: <code>pivot worker</code>, or{' '}
              <code>pivot serve</code> for everything in one process.
            </p>
          )}

          {s.deadJobs && s.deadJobs.length > 0 && (
            <>
              <h3>Dead jobs. Each one stopped its test; resume the test to try again.</h3>
              <Table head={['Test', 'Last error', 'Attempts', 'Died']}>
                {s.deadJobs.map((j) => (
                  <tr key={j.id}>
                    <td>{j.test?.slug ? <a href={`#/tests/${j.test.slug}`}>{j.test.idea ?? j.test.slug}</a> : <span className="muted">{j.kind}</span>}</td>
                    <td className="cell-error">{j.lastError ?? 'No error was recorded.'}</td>
                    <td>{j.attempts} of {j.maxAttempts}</td>
                    <td>{timeAgo(j.finishedAt)}</td>
                  </tr>
                ))}
              </Table>
            </>
          )}
        </Block>
      ) : (
        <Empty title="The queue and circuit breakers are shared">They belong to whoever operates this Company in a Box, so they are not shown for a workspace token.</Empty>
      )}

      {s.operator && <Block id="sys-p" title="Playbooks"><Playbooks /></Block>}

      {s.breakers && (
        <Block id="sys-b" title="Circuit breakers" n={`${s.breakers.filter((b) => b.open).length} open`}>
          <Breakers s={s} reload={reload} />
        </Block>
      )}
    </main>
  );
}
