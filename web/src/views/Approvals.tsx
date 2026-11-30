import { useMemo, useState } from 'react';
import { post, usePoll } from '../api';
import type { ApprovalDetail, BatchMessage, Status } from '../api';
import { EmailPreview, Empty, ExternalLink, Problem, timeAgo, useAction } from '../ui';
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

/** Line diff by longest common subsequence. Playbooks are short, so the simple table is fine. */
function diffLines(before: string, after: string): { kind: 'same' | 'add' | 'del'; text: string }[] {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  if (a.length * b.length > 4_000_000) return [...a.map((text) => ({ kind: 'del' as const, text })), ...b.map((text) => ({ kind: 'add' as const, text }))];
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out: { kind: 'same' | 'add' | 'del'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) out.push({ kind: 'same', text: a[i++] }), j++;
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ kind: 'del', text: a[i++] });
    else out.push({ kind: 'add', text: b[j++] });
  }
  while (i < a.length) out.push({ kind: 'del', text: a[i++] });
  while (j < b.length) out.push({ kind: 'add', text: b[j++] });
  return out;
}

function PlaybookDiff({ before, after }: { before: string; after: string }) {
  const [mode, setMode] = useState<'changes' | 'before' | 'after'>('changes');
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const added = lines.filter((l) => l.kind === 'add').length;
  const removed = lines.filter((l) => l.kind === 'del').length;
  return (
    <div className="diff">
      <div className="diff-bar">
        <div className="seg-control" role="group" aria-label="What to show">
          {(['changes', 'before', 'after'] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
              {m === 'changes' ? 'Changes' : m === 'before' ? 'Now' : 'Proposed'}
            </button>
          ))}
        </div>
        <span className="muted">
          {added} line{added === 1 ? '' : 's'} added, {removed} removed
        </span>
      </div>
      {mode === 'changes' ? (
        <pre className="diff-body">
          {lines.map((l, i) => (
            <span key={i} className={`diff-line diff-${l.kind}`}>
              <span className="diff-sign" aria-hidden="true">
                {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}
              </span>
              <span className="sr-only">{l.kind === 'add' ? 'Added: ' : l.kind === 'del' ? 'Removed: ' : ''}</span>
              {l.text || ' '}
              {'\n'}
            </span>
          ))}
        </pre>
      ) : (
        <pre className="diff-body">{(mode === 'before' ? before : after) || (mode === 'before' ? 'This playbook does not exist yet.' : '')}</pre>
      )}
    </div>
  );
}

function ApprovalItem({ a, live, onDecided }: { a: ApprovalDetail; live: boolean; onDecided: () => void }) {
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [variant, setVariant] = useState<string>('all');
  const action = useAction();
  const batch = a.batch;
  const held = batch?.heldCount ?? 0;
  const reallySends = live && !!batch;

  const decide = (what: 'approve' | 'reject') =>
    action.run(async () => {
      await post(`/approvals/${a.id}/${what}`, { note: note.trim() || undefined });
      onDecided();
    });

  const approveLabel = batch
    ? reallySends
      ? `Approve and send ${held} real email${held === 1 ? '' : 's'}`
      : 'Approve dry run'
    : 'Approve change';

  const shown = batch ? batch.messages.filter((m) => variant === 'all' || m.variant?.id === variant) : [];

  return (
    <article className={`approval ${reallySends ? 'approval-live' : ''}`}>
      <header className="approval-head">
        <p className="approval-kind">{batch ? 'Send a batch of email' : 'Change a playbook'}</p>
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
              <p className="problem">This was drafted before the test had a mailbox of its own. It holds {batch.senderNow} now, and approving sends from that mailbox.</p>
            ) : (
              <p className="problem">
                This test has no sending mailbox of its own. Approving sends nothing until it has one; the emails stay held. Give it one in System, Sending mailboxes, or with <code>pivot senders assign {a.test?.slug ?? '<test>'}</code>.
              </p>
            ))}
          {batch.sender && batch.senderNow && batch.senderNow !== batch.sender.email && (
            <p className="problem">
              Drafted to go from {batch.sender.email}, but the test now holds {batch.senderNow}. It will not be sent from another mailbox than the one approved: give it back, or reject this batch to redraft.
            </p>
          )}

          {batch.variants.length > 1 && (
            <div className="seg-control seg-wrap" role="group" aria-label="Show emails for">
              <button type="button" aria-pressed={variant === 'all'} onClick={() => setVariant('all')}>
                All {batch.messages.length}
              </button>
              {batch.variants.map((v) => (
                <button key={v.id} type="button" aria-pressed={variant === v.id} onClick={() => setVariant(v.id)}>
                  {v.label}: {v.angle} ({batch.messages.filter((m) => m.variant?.id === v.id).length})
                </button>
              ))}
            </div>
          )}

          <ol className="emails">
            {shown.map((m) => (
              <li key={m.id}>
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

      {a.playbookChange && (
        <>
          <div className="reason">
            <span className="fact-label">Why Pivot wants this</span>
            <p>{a.playbookChange.reason || 'No reason was given.'}</p>
          </div>
          <p className="muted">
            File: playbooks/{a.playbookChange.playbook}.md. This is the prompt Pivot follows for that stage in every test from now on.
          </p>
          <PlaybookDiff before={a.playbookChange.before} after={a.playbookChange.after} />
        </>
      )}

      <footer className="decide">
        {batch && (
          <p className={`mode-line ${reallySends ? 'is-live' : 'is-dry'}`}>
            {reallySends
              ? `Live sending is on. Approving sends these ${held} email${held === 1 ? '' : 's'} to real people.`
              : 'Dry run. Approving records these emails as a dry run. Nothing is sent to anyone.'}
          </p>
        )}
        <label className="field">
          <span>Note (optional). If you reject, Pivot reads this before redrafting.</span>
          <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={4000} />
        </label>
        <div className="decide-buttons">
          {confirming ? (
            <>
              <button className="btn btn-danger" disabled={action.busy} onClick={() => void decide('approve')}>
                {action.busy ? 'Approving…' : `Yes, send ${held} real email${held === 1 ? '' : 's'}`}
              </button>
              <button className="btn" disabled={action.busy} onClick={() => setConfirming(false)}>
                Go back
              </button>
            </>
          ) : (
            <>
              <button
                className={`btn ${reallySends ? 'btn-danger' : 'btn-primary'}`}
                disabled={action.busy || (!!batch && held === 0)}
                onClick={() => (reallySends ? setConfirming(true) : void decide('approve'))}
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
        <span>
          {live
            ? 'Approving a batch here sends real email to real people.'
            : 'Approving a batch here sends nothing. Pivot records what it would have sent.'}
        </span>
      </div>

      <div className="section-head">
        <h1>Approvals</h1>
        {data && count > 0 && (
          <p className="tally">
            <span>{count} waiting</span>
          </p>
        )}
      </div>
      {!data && error && <Problem error={error} />}
      {data && count === 0 && <Empty title="Nothing is waiting for you">Pivot asks here before it emails anyone or changes one of its own playbooks.</Empty>}
      <div className="approvals">{data?.approvals.map((a) => <ApprovalItem key={a.id} a={a} live={live} onDecided={reload} />)}</div>
    </main>
  );
}
