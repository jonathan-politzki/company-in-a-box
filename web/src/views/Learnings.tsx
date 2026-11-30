import { useState } from 'react';
import { usePoll } from '../api';
import type { LearningRow } from '../api';
import { Empty, Problem, timeAgo } from '../ui';

const TOPIC: Record<string, string> = {
  icp: 'Who the customer is',
  sourcing: 'Finding people',
  messaging: 'Messaging',
  page: 'Landing pages',
  process: 'How Pivot works',
  market: 'Markets',
};

export function Learnings() {
  const { data, error } = usePoll<{ learnings: LearningRow[] }>('/learnings', 8000);
  const [scope, setScope] = useState<'all' | 'global' | 'test'>('all');
  const rows = data?.learnings.filter((l) => scope === 'all' || l.scope === scope) ?? [];
  const topics = Object.keys(TOPIC).filter((k) => rows.some((l) => l.topic === k));
  const other = rows.filter((l) => !(l.topic in TOPIC));

  return (
    <main className="page">
      <div className="section-head">
        <h1>Learnings</h1>
        {data && data.learnings.length > 0 && (
          <div className="seg-control" role="group" aria-label="Which learnings">
            <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
              All {data.learnings.length}
            </button>
            <button type="button" aria-pressed={scope === 'global'} onClick={() => setScope('global')}>
              Used in every test
            </button>
            <button type="button" aria-pressed={scope === 'test'} onClick={() => setScope('test')}>
              From one test
            </button>
          </div>
        )}
      </div>
      <p className="lede">What Pivot has written down after reading the results, with the numbers or quotes behind each one. It reads the shared ones before running the next test.</p>

      {!data && error && <Problem error={error} />}
      {data && data.learnings.length === 0 && <Empty title="Nothing learned yet">Pivot writes learnings when a test finishes a cycle of outreach.</Empty>}

      {[...topics.map((k) => [TOPIC[k], rows.filter((l) => l.topic === k)] as const), ...(other.length ? [['Other', other] as const] : [])].map(
        ([title, items]) => (
          <section key={title} className="block">
            <h2>
              {title}
              <span className="h-count">{items.length}</span>
            </h2>
            <ul className="learned learned-wide">
              {items.map((l) => (
                <li key={l.id}>
                  <p>{l.text}</p>
                  {l.evidence ? <p className="evidence">{l.evidence}</p> : <p className="evidence evidence-none">No evidence was recorded for this one.</p>}
                  <p className="learned-from">
                    {l.scope === 'global' ? <span className="tag tag-running">Used in every test</span> : <span className="tag tag-quiet">One test</span>}
                    {l.test_slug && (
                      <span>
                        From <a href={`#/tests/${l.test_slug}`}>{l.test_idea ?? l.test_slug}</a>
                      </span>
                    )}
                    <span className="muted">{timeAgo(l.created_at)}</span>
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
    </main>
  );
}
