import { useRef, useState } from 'react';
import { post, usePoll, type Status, type ApprovalDetail } from '../api';
import type { review } from '../../../src/company/runs/review';
import { Problem, useAction } from '../ui';
import { ApprovalItem } from './Approvals';
import './review.css';

type Digest = Awaited<ReturnType<typeof review>>;
const date = (time: string) =>
  new Date(time).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function ReplyDraft({ id }: { id: string }) {
  const [text, setText] = useState('');
  const action = useAction();
  return (
    <div className="stack">
      {text && (
        <label className="field">
          <span>Draft only · Check the reply and availability before sending from your inbox.</span>
          <textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
      )}
      <div>
        <button
          className="btn"
          disabled={action.busy}
          onClick={() => action.run(async () => setText((await post<{ text: string }>('/companies/review/' + id + '/draft')).text))}
        >
          {text ? 'Refresh times' : 'Draft a booking reply'}
        </button>
        {text && (
          <button className="btn" onClick={() => action.run(async () => navigator.clipboard.writeText(text))}>
            Copy draft
          </button>
        )}
      </div>
      <Problem error={action.error} />
    </div>
  );
}
function Deck() {
  const { data, error, reload } = usePoll<{ approvals: ApprovalDetail[]; live: boolean }>('/approvals', 30000);
  const [selected, select] = useState('');
  const [choice, setChoice] = useState<'' | 'approve' | 'reject'>('');
  const start = useRef<{ x: number; y: number; id: string } | null>(null);
  const cards = data?.approvals ?? [];
  const active = cards.find((a) => a.id === selected) ?? cards[0];
  if (!active)
    return (
      <>
        <Problem error={error} />
        {data && <p>No decisions waiting.</p>}
      </>
    );
  const index = cards.indexOf(active);
  const move = (direction: number) => {
    select(cards[(index + direction + cards.length) % cards.length].id);
    setChoice('');
  };
  return (
    <section className="approvals">
      <div className="review-nav">
        <button className="btn" disabled={cards.length < 2} onClick={() => move(-1)}>
          ← Back
        </button>
        <span>
          {index + 1} of {cards.length}
        </span>
        <button disabled={cards.length < 2} className="btn" onClick={() => move(1)}>
          Next →
        </button>
      </div>
      <div
        className="review-swipe"
        onTouchStart={(e) => {
          const t = e.touches[0];
          start.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, id: active.id } : null;
        }}
        onTouchEnd={(e) => {
          const point = start.current;
          start.current = null;
          if (!point || point.id !== active.id) return;
          const t = e.changedTouches[0],
            dx = t.clientX - point.x;
          if (Math.abs(dx) < 90 || Math.abs(t.clientY - point.y) > 45) return;
          select(active.id);
          setChoice(dx > 0 ? 'approve' : 'reject');
        }}
      >
        ← Review rejection · Review approval →
      </div>
      <ApprovalItem
        key={active.id + choice}
        a={active}
        live={!!data?.live}
        onDecided={() => {
          setChoice('');
          select('');
          reload();
        }}
        initialChoice={active.id === selected ? choice : ''}
      />
    </section>
  );
}
export function Review({ status }: { status: Status | null }) {
  const { data, error } = usePoll<Digest>(status?.operator ? '/companies/review' : null, 20000);
  const [tab, select] = useState<'calls' | 'replies' | 'payments' | 'decisions'>('calls');
  if (status && !status.operator)
    return (
      <main className="page">
        <h1>Operator access required</h1>
      </main>
    );
  return (
    <main className="page review">
      <a href="#/companies">← Companies</a>
      <h1>Daily review</h1>
      <p className="muted">Upcoming meetings and the last seven days of buyer activity.</p>
      <div className="review-tabs">
        {(['calls', 'replies', 'payments', 'decisions'] as const).map((k) => (
          <button key={k} className={'btn ' + (tab === k ? 'btn-primary' : '')} aria-pressed={tab === k} onClick={() => select(k)}>
            {k} {k === 'decisions' ? '' : data?.[k].length}
          </button>
        ))}
      </div>
      <Problem error={error} />
      {tab === 'decisions' ? <Deck /> : data && !data[tab].length ? <p>Nothing here yet.</p> : null}
      {tab === 'calls' &&
        data?.calls.map((c, i) => (
          <article className="review-card" key={i}>
            <a href={'#/tests/' + c.test_id}>{c.name}</a>
            <h2>{date(c.starts_at)}</h2>
            <p>{[c.contact, c.role, c.organization].filter(Boolean).join(' · ') || 'Direct booking · See your calendar for attendee details'}</p>
            {c.angle && <p>Pitch · {c.angle}</p>}
            {c.reply && <blockquote>{c.reply}</blockquote>}
            {c.source && (
              <p>
                <a href={c.source} target="_blank" rel="noreferrer">
                  Public request
                </a>{' '}
                · {c.quote}
              </p>
            )}
            <strong>Suggested opener</strong>
            <p>Could you walk me through the last time this came up? What did you try and what did it cost?</p>
            {c.action && <p>Proposed next step · {c.action}</p>}
          </article>
        ))}
      {tab === 'replies' &&
        data?.replies.map((r) => (
          <article key={r.id} className="review-card">
            <a href={'#/tests/' + r.test_id}>{r.name}</a> · {date(r.created_at)}
            <h2>
              {r.contact || r.organization || 'Reply'} · {r.classification}
            </h2>
            <blockquote>{r.body}</blockquote>
            {r.classification === 'positive' && <ReplyDraft id={r.id} />}
          </article>
        ))}
      {tab === 'payments' &&
        data?.payments.map((r, i) => (
          <article key={i} className="review-card">
            <a href={'#/tests/' + r.test_id}>{r.name}</a>
            <h2>USD {(r.cents / 100).toFixed(2)} gross</h2>
            {date(r.paid_at)}
          </article>
        ))}
    </main>
  );
}
