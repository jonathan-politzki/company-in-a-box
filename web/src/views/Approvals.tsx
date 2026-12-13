import { useMemo, useState } from 'react';
import { post, usePoll } from '../api';
import type { ApprovalDetail, BatchMessage, Status } from '../api';
import { EmailPreview, Empty, ExternalLink, plural, Problem, Seg, timeAgo, useAction } from '../ui';
import { senderText } from './Mailboxes';

function recipientLine(m: BatchMessage) {
  const r = m.recipient;
  if (!r) return <span className="muted">Unknown recipient</span>;
  const role = [r.title, r.company].filter(Boolean).join(' at ');
  return (
    <>
      <b>{r.name || '(no name)'}</b>
      {role && <span>, {role}</span>}
      {r.email && <span className="email-addr"> &lt;{r.email}&gt;</span>}
    </>
  );
}

type Line = { kind: 'same' | 'add' | 'del'; text: string };

/** Line diff by longest common subsequence. Playbooks are short, so the simple table is fine. */
function diffLines(before: string, after: string): Line[] {
  const split = (s: string) => (s === '' ? [] : s.replace(/\n$/, '').split('\n'));
  const a = split(before);
  const b = split(after);
  const del = (text: string): Line => ({ kind: 'del', text });
  const add = (text: string): Line => ({ kind: 'add', text });
  if (a.length * b.length > 4_000_000) return [...a.map(del), ...b.map(add)];
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out: Line[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) out.push({ kind: 'same', text: a[i++] }), j++;
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push(del(a[i++]));
    else out.push(add(b[j++]));
  }
  return [...out, ...a.slice(i).map(del), ...b.slice(j).map(add)];
}

const SIGN = { add: ['+', 'Added: '], del: ['−', 'Removed: '], same: [' ', ''] } as const;

function PlaybookDiff({ before, after }: { before: string; after: string }) {
  const [mode, setMode] = useState<'changes' | 'before' | 'after'>('changes');
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const added = lines.filter((l) => l.kind === 'add').length;
  const removed = lines.filter((l) => l.kind === 'del').length;
  return (
    <div className="diff">
      <div className="diff-bar">
        <Seg label="What to show" value={mode} set={setMode} options={[['changes', 'Changes'], ['before', 'Now'], ['after', 'Proposed']]} />
        <span className="muted">{added} line{added === 1 ? '' : 's'} added, {removed} removed</span>
      </div>
      {mode === 'changes' ? (
        <pre className="diff-body">
          {lines.map((l, i) => (
            <span key={i} className={`diff-line diff-${l.kind}`}>
              <span className="diff-sign" aria-hidden="true">{SIGN[l.kind][0]}</span>
              <span className="sr-only">{SIGN[l.kind][1]}</span>
              {l.text || ' '}
              {'\n'}
            </span>
          ))}
        </pre>
      ) : (
        <pre className="diff-body">{mode === 'before' ? before || 'This playbook does not exist yet.' : after}</pre>
      )}
    </div>
  );
}

export function ApprovalItem({ a, live, onDecided, initialChoice='' }: { initialChoice?: ''|'approve'|'reject'; a: ApprovalDetail; live: boolean; onDecided: () => void }) {
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(initialChoice==='approve');
  const [rejecting, setRejecting] = useState(initialChoice==='reject');
  const [variant, setVariant] = useState<string>('all');
  const action = useAction(onDecided);
  const batch = a.batch;
  const held = batch?.heldCount ?? 0;
  const reallySends = live && !!batch;
  const emails = plural(held, 'real email');

  const decide = (what: 'approve' | 'reject') => action.run(() => post(`/approvals/${a.id}/${what}`, { note: note.trim() || undefined }));
  const approveLabel = a.spend ? `Approve up to $${(a.spend.maxSpendMinor / 100).toFixed(2)}` : batch ? (reallySends ? `Approve and send ${emails}` : 'Approve dry run') : 'Approve change';
  const shown = batch ? batch.messages.filter((m) => variant === 'all' || m.variant?.id === variant) : [];

  return (
    <article className={`approval ${reallySends ? 'approval-live' : ''}`}>
      <header className="approval-head">
        <p className="approval-kind">{a.spend ? 'Recruit people through Jean' : batch ? 'Send a batch of email' : 'Change a playbook'}</p>
        <h2>{a.summary}</h2>
        <p className="approval-meta">
          {a.test ? (
            <>
              For the test <a href={`#/tests/${a.test.slug}`}>{a.test.idea}</a>
            </>
          ) : (
            'Applies to every test'
          )}
          <span className="muted"> Asked {timeAgo(a.created_at)}.</span>
        </p>
      </header>

      {batch && (
        <>
          <div className="approval-facts">
            <div>
              <span className="fact-label">Emails</span>
              <b>{held}</b>
            </div>
            <div>
              <span className="fact-label">Variants</span>
              <b>{batch.variants.length}</b>
            </div>
            <div className="fact-wide">
              <span className="fact-label">Sends from</span>
              {batch.sender ? <b>{senderText(batch.sender)}</b> : <b className="problem-inline">No sending mailbox</b>}
            </div>
            <div className="fact-wide">
              <span className="fact-label">Links to</span>
              {batch.page ? <ExternalLink href={batch.page.url}>{batch.page.title || batch.page.url}</ExternalLink> : <span className="muted">No page</span>}
            </div>
          </div>

          {!batch.sender &&
            (batch.senderNow ? (
              <p className="problem">
                This was drafted before the test had a mailbox of its own. It holds {batch.senderNow} now, and approving sends from that mailbox.
              </p>
            ) : (
              <p className="problem">
                This test has no sending mailbox of its own. Approving sends nothing until it has one; the emails stay held. Give it one in System, Sending
                mailboxes, or with <code>pivot senders assign {a.test?.slug ?? '<test>'}</code>.
              </p>
            ))}
          {batch.sender && batch.senderNow && batch.senderNow !== batch.sender.email && (
            <p className="problem">
              Drafted to go from {batch.sender.email}, but the test now holds {batch.senderNow}. It will not be sent from another mailbox than the one approved:
              give it back, or reject this batch to redraft.
            </p>
          )}

          {batch.variants.length > 1 && (
            <Seg
              label="Show emails for"
              wrap
              value={variant}
              set={setVariant}
              options={[
                ['all', `All ${batch.messages.length}`],
                ...batch.variants.map(
                  (v) => [v.id, `${v.label}: ${v.angle} (${batch.messages.filter((m) => m.variant?.id === v.id).length})`] as const,
                ),
              ]}
            />
          )}

          <ol className="emails">
            {shown.map((m) => (
              <li key={m.id}>
                {m.source && <div className="notice">
                  <a href={m.source.url} rel="noreferrer" target="_blank">{m.source.domain} · {m.source.published.slice(0,10)}</a>
                  <p>“{m.source.quote}”</p>
                  <strong>Proposed pilot</strong><p>{m.source.action}</p>
                </div>}
                <EmailPreview
                  to={recipientLine(m)}
                  subject={m.subject}
                  body={m.body}
                  meta={
                    <>
                      {m.variant && (
                        <span className="variant-chip">
                          Variant {m.variant.label}
                          <span className="muted"> {m.variant.angle}</span>
                        </span>
                      )}
                      {m.status !== 'held' && <span className="tag tag-quiet">{m.status.replace('_', ' ')}</span>}
                    </>
                  }
                />
              </li>
            ))}
          </ol>
          {batch.messages.length === 0 && <p className="muted">This batch has no messages.</p>}
        </>
      )}

      {a.spend && <div className="stack">
        <p className="mode-line is-live">This spends Jean credit separately from the test budget, even in email dry run.</p>
        <h3>Who qualifies</h3>
        {a.spend.screener.map((s,i) => <p key={i}>{s.text} · {s.options.filter(o=>o.qualifies).map(o=>o.label).join(', ')}</p>)}
        <h3>Interview questions</h3>
        {a.spend.questions.map((q,i) => <p key={i}>{i+1}. {q}</p>)}
      </div>}
      {a.playbookChange && (
        <>
          <div className="reason">
            <span className="fact-label">Why Company in a Box wants this</span>
            <p>{a.playbookChange.reason || 'No reason was given.'}</p>
          </div>
          <p className="muted">File: playbooks/{a.playbookChange.playbook}.md. This is the prompt Company in a Box follows for that stage in every test from now on.</p>
          <PlaybookDiff before={a.playbookChange.before} after={a.playbookChange.after} />
        </>
      )}

      <footer className="decide">
        {batch && (
          <p className={`mode-line ${reallySends ? 'is-live' : 'is-dry'}`}>
            {reallySends
              ? `Live sending is on. Approving sends these ${plural(held, 'email')} to real people.`
              : 'Dry run. Approving records these emails as a dry run. Nothing is sent to anyone.'}
          </p>
        )}
        <label className="field">
          <span>Note (optional). If you reject, Company in a Box reads this before redrafting.</span>
          <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={4000} />
        </label>
        <div className="decide-buttons">
          {rejecting ? <>
            <button className="btn btn-danger" disabled={action.busy} onClick={()=>void decide('reject')}>Confirm rejection</button>
            <button className="btn" onClick={()=>setRejecting(false)}>Go back</button>
          </> : confirming ? (
            <>
              <button className="btn btn-danger" disabled={action.busy} onClick={() => void decide('approve')}>
                {action.busy ? 'Approving…' : a.spend ? 'Confirm recruitment and spend' : reallySends ? `Yes, send ${emails}` : approveLabel}
              </button>
              <button className="btn" disabled={action.busy} onClick={() => setConfirming(false)}>Go back</button>
            </>
          ) : (
            <>
              <button
                className={`btn ${reallySends ? 'btn-danger' : 'btn-primary'}`}
                disabled={action.busy || (!!batch && held === 0)}
                onClick={() => ((reallySends || a.spend) ? setConfirming(true) : void decide('approve'))}
              >
                {action.busy ? 'Working…' : approveLabel}
              </button>
              <button className="btn" disabled={action.busy} onClick={() => void decide('reject')}>
                {batch ? 'Reject and cancel these emails' : 'Reject change'}
              </button>
            </>
          )}
        </div>
        <Problem error={action.error} />
      </footer>
    </article>
  );
}

export function Approvals({ status }: { status: Status | null }) {
  const { data, error, reload } = usePoll<{ approvals: ApprovalDetail[]; live: boolean }>('/approvals', 4000);
  const live = data?.live ?? status?.live ?? false;
  const count = data?.approvals.length ?? 0;

  return (
    <main className="page">
      <div className={`mode-banner ${live ? 'is-live' : 'is-dry'}`} role="status">
        <strong>{live ? 'Live sending is on' : 'Dry run'}</strong>
        <span>{live ? 'Approving a batch here sends real email to real people.' : 'Approving a batch here sends nothing. Company in a Box records what it would have sent.'}</span>
      </div>

      <div className="section-head">
        <h1>Approvals</h1>
        {data && count > 0 && <p className="tally"><span>{count} waiting</span></p>}
      </div>
      {!data && error && <Problem error={error} />}
      {data && count === 0 && <Empty title="Nothing is waiting for you">Company in a Box asks here before it emails anyone or changes one of its own playbooks.</Empty>}
      <div className="approvals">{data?.approvals.map((a) => <ApprovalItem key={a.id} a={a} live={live} onDecided={reload} />)}</div>
    </main>
  );
}
