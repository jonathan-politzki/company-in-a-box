// Sending mailboxes. Every test sends from its own mailbox, on a domain no
// other active test uses, so what one idea's outreach earns (bounces,
// complaints) stays on its own domain. The owner's own domains never send.
// Company in a Box never creates a mailbox: a person adds one in Instantly, warms it,
// and syncs.
import { useState } from 'react';
import { del, post, usePoll } from '../api';
import type { BatchSender, Mailbox, MailboxesAnswer, SendsFrom } from '../api';
import { Block, Confirm, count, dateTime, Form, Loading, Meter, Problem, Said, Stat, Table, timeAgo, useAction } from '../ui';

const STATUS_TAG: Record<Mailbox['status'], string> = { ready: 'tag tag-r-ok', warming: 'tag tag-quiet', paused: 'tag tag-paused', retired: 'tag tag-quiet' };
const STATUS_NAME: Record<Mailbox['status'], string> = { ready: 'Ready', warming: 'Warming', paused: 'Paused', retired: 'Retired' };

/** One line: where a batch goes from. */
export function senderText(s: BatchSender | null | undefined): string {
  if (!s) return 'No sending mailbox';
  return s.shared ? `${s.email} (the shared mailbox)` : s.email;
}

function MailboxRow({ m, reload }: { m: Mailbox; reload: () => void }) {
  const action = useAction(reload);
  const [retiring, setRetiring] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <tr>
      <td>
        <b>{m.email}</b>
        {m.pauseReason && <div className="cell-error">Paused by Company in a Box: {m.pauseReason}</div>}
        {m.providerStatus && <div className="muted">{m.providerStatus}</div>}
      </td>
      <td>{m.domain}</td>
      <td>{m.protected ? <span className="tag tag-needs">Protected: never sends</span> : <span className={STATUS_TAG[m.status]}>{STATUS_NAME[m.status]}</span>}</td>
      <td>{m.warmupScore == null ? <span className="muted">none</span> : count(m.warmupScore)}</td>
      <td>
        {count(m.sentToday)} <span className="muted">of {count(m.dailyLimit)}</span>
        <Meter value={m.sentToday} of={m.dailyLimit} />
      </td>
      <td>
        {m.heldBy ? (
          <a href={`#/tests/${encodeURIComponent(m.heldBy.slug)}`}>{m.heldBy.idea || m.heldBy.slug}</a>
        ) : (
          <span className="muted">{m.unavailable ?? 'Free'}</span>
        )}
      </td>
      <td>
        {m.status !== 'retired' &&
          (retiring ? (
            <Form
              className="stop-confirm"
              onSubmit={() =>
                void action.run(async () => {
                  await post('/senders/retire', { email: m.email, reason: reason.trim() || undefined });
                  setRetiring(false);
                })
              }
            >
              <label className="field">
                <span>Why (for example, the domain is burned)</span>
                <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} autoFocus />
              </label>
              <div className="decide-buttons">
                <button className="btn btn-danger btn-small" type="submit" disabled={action.busy}>Retire for good</button>
                <button className="btn btn-small" type="button" onClick={() => setRetiring(false)}>Go back</button>
              </div>
            </Form>
          ) : (
            <span className="version-actions">
              {m.pauseReason && (
                <button className="btn btn-small" disabled={action.busy} onClick={() => void action.run(() => post('/senders/resume', { email: m.email }))}>
                  Lift the pause
                </button>
              )}
              <button className="btn btn-small" onClick={() => setRetiring(true)}>Retire</button>
            </span>
          ))}
        <Problem error={action.error} />
      </td>
    </tr>
  );
}

type Sync = { sync: { added: string[]; updated: number; missing: string[]; ready: number } };

/** The System section: every mailbox, its domain, status, warm-up score, the test holding it, and sends today against its limit. */
export function MailboxesSection({ operator }: { operator: boolean }) {
  const { data, error, reload } = usePoll<MailboxesAnswer>('/senders', 15000, true);
  const action = useAction(reload);
  const [said, setSaid] = useState<string | null>(null);

  if (!data) {
    return <Block id="sys-mail" title="Sending mailboxes"><Loading error={error} /></Block>;
  }
  const r = data.rules;
  const ready = data.mailboxes.filter((m) => m.status === 'ready' && !m.protected).length;
  const sync = () =>
    action.run(async () => {
      const { sync: s } = await post<Sync>('/senders/sync');
      const gone = s.missing.length ? ` ${s.missing.length} no longer there, paused.` : '';
      setSaid(`Read ${s.added.length + s.updated} mailboxes from Instantly: ${s.added.length} new, ${s.ready} ready.${gone} Nothing was changed in Instantly.`);
    });
  return (
    <Block id="sys-mail" title="Sending mailboxes" n={`${ready} ready`}>
      <p className="lede">
        Each test sends from its own mailbox, on a domain no other test uses, so bounces or complaints one idea earns stay on its own domain. A mailbox is ready
        once Instantly says it is active and its warm-up score is at least {r.readyWarmupScore}. When a test that sent lets its mailbox go, the domain rests{' '}
        {r.cooldownDays} days before another test may have it.
      </p>
      {r.protectedDomains.length ? (
        <p className="muted">Never sends: <b>{r.protectedDomains.join(', ')}</b> and every subdomain (PIVOT_PROTECTED_DOMAINS).</p>
      ) : (
        <p className="problem">No protected domains are set. Set PIVOT_PROTECTED_DOMAINS to your own company's domains so no cold email can ever go from them.</p>
      )}
      <p className="muted">
        {r.sharedSender === 'allow'
          ? `A test without its own mailbox falls back to the shared one (PIVOT_SHARED_SENDER=allow)${r.sharedSet ? '' : ', but INSTANTLY_SENDING_ACCOUNT is not set'}.`
          : 'A test without its own mailbox sends nothing: there is no shared fallback.'}
      </p>
      {operator && (
        <div className="controls-row">
          <button className="btn" disabled={action.busy} onClick={() => void sync()}>
            {action.busy ? 'Reading Instantly…' : 'Sync from Instantly'}
          </button>
        </div>
      )}
      <Said text={said} />
      <Problem error={action.error} />
      {data.mailboxes.length === 0 ? (
        <p className="muted">No mailboxes yet. In Instantly, add a mailbox on a domain of its own (never your company's), turn warm-up on, then sync.</p>
      ) : (
        <Table head={['Mailbox', 'Domain', 'Status', 'Warm-up', 'Sent today', 'Held by', '']}>
          {data.mailboxes.map((m) => <MailboxRow key={m.id} m={m} reload={reload} />)}
        </Table>
      )}
    </Block>
  );
}

/** One line under a test's title. */
export function SendsFromLine({ sf }: { sf: SendsFrom | undefined }) {
  if (!sf) return null;
  return (
    <p className={sf.sender && !sf.problem ? 'muted' : 'verdict verdict-paused'}>
      Sends from: {sf.sender ? <b>{senderText(sf.sender)}</b> : <b>no mailbox of its own. Nothing can be sent.</b>}
      {sf.sender && !sf.sender.shared && sf.dailyLimit != null ? ` ${count(sf.sentToday)} of ${count(sf.dailyLimit)} today.` : ''}
      {sf.sender && sf.problem ? ` ${sf.problem}` : ''}
    </p>
  );
}

/** The Outreach tab: the test's mailbox, and how to give it one or take it away. */
export function SendsFromPanel({ testId, sf, concluded, reload }: { testId: string; sf: SendsFrom; concluded: boolean; reload: () => void }) {
  const action = useAction(reload);
  const [picking, setPicking] = useState(false);
  const { data } = usePoll<MailboxesAnswer>(picking ? '/senders' : null, 30000, true);
  const free = (data?.mailboxes ?? []).filter((m) => !m.unavailable);
  const own = sf.sender && !sf.sender.shared;
  const assign = (body: { email?: string }) => action.run(() => post(`/tests/${testId}/sender`, body));

  return (
    <div className="hyp">
      {sf.sender ? (
        <dl className="numbers numbers-4">
          <Stat
            label="Mailbox"
            value={sf.sender.email}
            ddClass="dd-text"
            sub={sf.sender.shared ? 'the shared mailbox (PIVOT_SHARED_SENDER=allow)' : `domain ${sf.sender.domain}, used by this test only`}
          />
          {own && (
            <>
              <Stat label="Status" value={sf.status ? STATUS_NAME[sf.status] : '-'} sub={`warm-up ${sf.warmupScore ?? 'none'}`} />
              <Stat
                label="Sent today"
                value={
                  <>
                    {count(sf.sentToday)} <span className="dd-of">of {count(sf.dailyLimit ?? 0)}</span>
                  </>
                }
              >
                <Meter value={sf.sentToday} of={sf.dailyLimit ?? 0} wide />
              </Stat>
              <Stat label="Since" value={timeAgo(sf.assignedAt)} sub={dateTime(sf.assignedAt)} />
            </>
          )}
        </dl>
      ) : (
        <p className="problem">{sf.problem}</p>
      )}
      {sf.sender && sf.problem && <p className="problem">{sf.problem}</p>}
      {sf.lastRelease && !own && (
        <p className="muted">
          It last sent from {sf.lastRelease.email}, let go {timeAgo(sf.lastRelease.releasedAt)}: {sf.lastRelease.reason}.
        </p>
      )}
      {!concluded && (
        <div className="controls-row">
          {own ? (
            <Confirm
              ask="Take the mailbox away"
              yes="Yes, take it away"
              no="Keep it"
              tone="btn-danger"
              busy={action.busy}
              onYes={() => action.run(() => del(`/tests/${testId}/sender`))}
              note={<span className="muted">The test sends nothing until it has another. If it sent from this domain, the domain rests before another test may have it.</span>}
            />
          ) : (
            <>
              <button className="btn btn-primary" disabled={action.busy} onClick={() => void assign({})}>
                Give it the best free mailbox
              </button>
              <button className="btn" aria-expanded={picking} onClick={() => setPicking(!picking)}>Choose one</button>
            </>
          )}
        </div>
      )}
      {picking && !own && (
        <ul className="domains">
          {free.length === 0 && <li className="muted">No mailbox is ready on a free domain. Add one in Instantly, warm it, and sync in System.</li>}
          {free.map((m) => (
            <li key={m.id}>
              <b>{m.email}</b> <span className="muted">warm-up {m.warmupScore ?? 'none'}, {count(m.dailyLimit)} a day</span>
              <button
                className="btn btn-small"
                disabled={action.busy}
                onClick={() => void assign({ email: m.email }).then((ok) => ok && setPicking(false))}
              >
                Use this one
              </button>
            </li>
          ))}
        </ul>
      )}
      <Problem error={action.error} />
    </div>
  );
}
