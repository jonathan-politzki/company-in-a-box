import { useState } from 'react';
import { usePoll } from '../api';
import type { LearningRow } from '../api';
import { Block, Empty, Problem, Seg, timeAgo } from '../ui';

const TOPIC: Record<string, string> = {
  icp: 'Who the customer is',
  sourcing: 'Finding people',
  messaging: 'Messaging',
  page: 'Landing pages',
  process: 'How Company in a Box works',
  market: 'Markets',
};

export function Learnings() {
  const { data, error } = usePoll<{ learnings: LearningRow[] }>('/learnings', 8000);
  const [scope, setScope] = useState<'all' | 'global' | 'test'>('all');
  const rows = data?.learnings.filter((l) => scope === 'all' || l.scope === scope) ?? [];
  const groups: [string, string, LearningRow[]][] = [
    ...Object.entries(TOPIC).map(([k, title]): [string, string, LearningRow[]] => [k, title, rows.filter((l) => l.topic === k)]),
    ['other', 'Other', rows.filter((l) => !(l.topic in TOPIC))],
  ];

  return (
    <main className="page">
      <div className="section-head">
        <h1>Learnings</h1>
        {data && data.learnings.length > 0 && (
          <Seg
            label="Which learnings"
            value={scope}
            set={setScope}
            options={[['all', `All ${data.learnings.length}`], ['global', 'Used in every test'], ['test', 'From one test']]}
          />
        )}
      </div>
      <p className="lede">
        What Company in a Box has written down after reading the results, with the numbers or quotes behind each one. It reads the shared ones before running the next
        test.
      </p>

      {!data && error && <Problem error={error} />}
      {data && data.learnings.length === 0 && <Empty title="Nothing learned yet">Company in a Box writes learnings when a test finishes a cycle of outreach.</Empty>}

      {groups
        .filter(([, , items]) => items.length > 0)
        .map(([k, title, items]) => (
          <Block key={k} id={`topic-${k}`} title={title} n={items.length}>
            <ul className="learned learned-wide">
              {items.map((l) => (
                <li key={l.id}>
                  <p>{l.text}</p>
                  {l.evidence ? <p className="evidence">{l.evidence}</p> : <p className="evidence evidence-none">No evidence was recorded for this one.</p>}
                  <p className="learned-from">
                    {l.scope === 'global' ? <span className="tag tag-running">Used in every test</span> : <span className="tag tag-quiet">One test</span>}
                    {l.test_slug && <span>From <a href={`#/tests/${l.test_slug}`}>{l.test_idea ?? l.test_slug}</a></span>}
                    <span className="muted">{timeAgo(l.created_at)}</span>
                  </p>
                </li>
              ))}
            </ul>
          </Block>
        ))}
    </main>
  );
}
