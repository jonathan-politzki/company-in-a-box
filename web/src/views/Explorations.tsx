import { useState } from 'react';
import { post, usePoll } from '../api';
import { Form, Problem, useAction } from '../ui';
import type { explorationList } from '../../../src/company/runs/explorations';

type Item = Awaited<ReturnType<typeof explorationList>>[number];

function Results({ item, done }: { item: Item; done: () => void }) {
  const [selected, choose] = useState<number[]>([]);
  const [budget, setBudget] = useState('5');
  const action = useAction(done);
  const start = () =>
    action.run(() => post('/companies/explorations/' + item.id + '/start', { indices: selected, deskOnly: true, budgetUsd: Number(budget) }));
  return (
    <details className="co-result" open={item.status !== 'done' || !!item.proposals.length}>
      <summary>
        {item.kind === 'note' ? 'Idea split' : item.kind === 'population' ? 'Population' : 'Public intent'} ·{' '}
        {new Date(item.created_at).toLocaleString()} · {item.status} · ${item.spent_usd.toFixed(2)}
      </summary>
      {item.status === 'dead' && <p role="alert">Research stopped. Check the worker log and budget before trying again.</p>}
      {item.status === 'done' && !item.proposals.length && <p>No qualifying results. Try a more specific note or population.</p>}
      {item.proposals.map(({ plan, sources }, i) => (
        <section className="co-proposal" key={i}>
          <label>
            <input
              type="checkbox"
              checked={selected.includes(i)}
              onChange={(e) => choose(e.target.checked ? [...selected, i] : selected.filter((v) => v !== i))}
            />{' '}
            <strong>{plan.name}</strong>
          </label>
          <p>{plan.idea}</p>
          {sources.map((s) => (
            <blockquote key={s.domain}>
              <a href={s.url} target="_blank" rel="noreferrer">
                {s.domain} ↗
              </a>{' '}
              · {s.published.slice(0, 10)} · {s.score}/25
              <p>“{s.quote}”</p>
              <p className="sub">Proposed first step · {s.action}</p>
            </blockquote>
          ))}
        </section>
      ))}
      {!!selected.length && (
        <Form className="co-bar" onSubmit={() => void start()}>
          <label>
            USD per company{' '}
            <input required type="number" min=".01" max="10000" step=".01" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </label>
          <span>7 days · 3 calls each</span>
          <button className="btn btn-primary" disabled={action.busy}>
            Start {selected.length} desk checks · ${(selected.length * Number(budget)).toFixed(2)}
          </button>
        </Form>
      )}
      <Problem error={action.error} />
    </details>
  );
}

export function Explorations({ done }: { done: () => void }) {
  const [kind, mode] = useState('note');
  const [prompt, write] = useState('');
  const [budget, setBudget] = useState('1');
  const { data, error, reload } = usePoll<{ items: Item[] }>('/companies/explorations', 5000);
  const action = useAction(reload);
  const submit = () =>
    action.run(async () => {
      await post('/companies/explorations', { kind, prompt, budgetUsd: Number(budget) });
      write('');
    });
  return (
    <details className="co-hunt">
      <summary>Split a long note or look for demand first {data?.items.length ? ' · ' + data.items.length + ' searches' : ''}</summary>
      <Form className="stack" onSubmit={() => void submit()}>
        <div className="co-fields">
          <label className="field">
            <span>Start from</span>
            <select value={kind} onChange={(e) => mode(e.target.value)}>
              <option value="note">Long note → up to ten plans</option>
              <option value="population">Population → unmet needs</option>
              <option value="intent">Recent public requests</option>
            </select>
          </label>
          <label className="field">
            <span>Research budget (USD)</span>
            <input required type="number" step=".01" min=".01" max="50" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>{kind === 'note' ? 'Founder note' : 'Population, domains or purchasing signals'}</span>
          <textarea
            required
            minLength={5}
            maxLength={60000}
            rows={5}
            value={prompt}
            onChange={(e) => write(e.target.value)}
            placeholder={
              kind === 'note'
                ? 'Paste a transcript or several ideas…'
                : 'Chicago logistics operators hiring dispatchers or requesting bids for routing software…'
            }
          />
        </label>
        <p className="sub">
          {kind === 'note'
            ? 'Anthropic drafts plans for review.'
            : 'Up to eight searches. We check quoted text against recent Exa pages. Verify who is speaking and what they need before starting.'}{' '}
          Usage is checked after each call. Starting a company is a separate decision.
        </p>
        <div>
          <button className="btn btn-primary" disabled={action.busy}>
            {kind === 'note' ? 'Extract plans' : 'Search for evidence'}
          </button>
        </div>
      </Form>
      <Problem error={action.error ?? error} />
      {data?.items.map((item) => (
        <Results key={item.id} item={item} done={done} />
      ))}
    </details>
  );
}
