// The decision memo: the call, the seven questions anyone must answer before
// putting time into an idea, the best form of the idea, and the next step
// with what would prove or kill it. Every answer points at the notes it rests
// on. It is a recommendation from the desk, and says so.
import type { Memo, MemoAnswer } from '../../../src/market/memo';
import { post } from '../api';
import type { TestDetail } from '../api';
import { Block, ExternalLink, hostOf, Problem, useAction } from '../ui';

const CALL: Record<Memo['recommendation'], { word: string; says: string }> = {
  go: { word: 'Go', says: 'Test it in the market as it stands.' },
  reshape: { word: 'Reshape', says: 'The idea has a better form than the one written. Test that.' },
  kill: { word: 'Kill', says: 'Stop here.' },
};
const STATE: Record<MemoAnswer['state'], string> = { answered: 'Answered', partly: 'Partly', open: 'Open' };

/** Note ids as links to the sources list at the foot of the memo. */
function Cites({ ids }: { ids: string[] }) {
  if (!ids.length) return null;
  return (
    <span className="memo-cites">
      {ids.map((id) => (
        <a key={id} href={`#memo-src-${id}`} onClick={(e) => (e.preventDefault(), document.getElementById(`memo-src-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }))}>
          {id}
        </a>
      ))}
    </span>
  );
}

/** What a person can do with the call, while the test is still at the desk. */
function Act({ d, memo, reload }: { d: TestDetail; memo: Memo; reload: () => void }) {
  const action = useAction(reload);
  const t = d.test;
  const atDesk = t.status === 'active' && (t.stage === 'desk_done' || t.stage === 'awaiting_capacity');
  if (!atDesk) return null;
  const go = (path: string) => void action.run(() => post(`/tests/${t.id}/${path}`, {}));
  return (
    <div className="memo-act">
      <div className="memo-act-buttons">
        {memo.recommendation === 'reshape' && (
          <button type="button" className="btn btn-primary btn-big" disabled={action.busy} onClick={() => go('reshape')}>
            {action.busy ? 'Working…' : 'Reshape to the strongest version'}
          </button>
        )}
        {t.stage === 'desk_done' && (
          <button type="button" className={`btn ${memo.recommendation === 'go' ? 'btn-primary btn-big' : ''}`} disabled={action.busy} onClick={() => go('promote')}>
            {memo.recommendation === 'go' ? 'Promote to market' : 'Promote it as it stands'}
          </button>
        )}
      </div>
      <p>
        {memo.recommendation === 'reshape'
          ? 'Reshaping retires this hypothesis and writes the one described below, then asks the panel, scores it and writes a new memo. It costs cents and sends nothing.'
          : memo.recommendation === 'kill'
            ? 'To stop here, use Conclude above. Nothing has been sent.'
            : 'Promoting puts it in line for a place in the market: a page, real people, and outreach that waits for your approval.'}
      </p>
      <Problem error={action.error} />
    </div>
  );
}

export function MemoView({ d, reload }: { d: TestDetail; reload: () => void }) {
  const m = d.memo;
  const action = useAction(reload);
  if (!m) {
    const can = d.test.desk_score != null && d.hypotheses.length > 0;
    return (
      <section className="memo-empty">
        <h2>No memo yet</h2>
        <p className="lede">
          {can
            ? 'This test was scored before Company in a Box wrote memos. Writing one reads the research again and costs a few cents.'
            : 'The memo is written once the research is done, a hypothesis exists and the idea has been scored from the desk.'}
        </p>
        {can && (
          <button className="btn btn-primary" type="button" disabled={action.busy} onClick={() => void action.run(() => post(`/tests/${d.test.id}/memo`, {}))}>
            {action.busy ? 'Writing the memo…' : 'Write the memo'}
          </button>
        )}
        <Problem error={action.error} />
      </section>
    );
  }
  const call = CALL[m.recommendation];
  const s = m.strongest_version;

  return (
    <div className="memo">
      <section className={`memo-call memo-call-${m.recommendation}`} aria-labelledby="memo-h">
        <p className="memo-kicker">Recommendation, from the desk</p>
        <h2 id="memo-h" className="memo-word">{call.word}</h2>
        <p className="memo-headline">{m.headline}</p>
        <p className="memo-why">{m.why}</p>
        <dl className="memo-ledger" aria-label="How much of the ramp is answered">
          <div><dt>Answered</dt><dd>{m.ledger.answered}</dd></div>
          <div><dt>Partly</dt><dd>{m.ledger.partly}</dd></div>
          <div><dt>Open</dt><dd>{m.ledger.open}</dd></div>
        </dl>
        <p className="memo-standing">{m.standing}</p>
        <Act d={d} memo={m} reload={reload} />
      </section>

      <Block id="memo-q" title="The seven questions">
        <ol className="memo-answers">
          {m.answers.map((a, i) => (
            <li key={a.key} className={`memo-a memo-a-${a.state}`}>
              <span className="memo-n" aria-hidden="true">{i + 1}</span>
              <div className="memo-a-body">
                <h3>
                  {a.question}
                  <span className={`memo-state memo-state-${a.state}`}>{STATE[a.state]}</span>
                </h3>
                <p>
                  {a.answer} <Cites ids={a.notes} />
                </p>
                {!a.sourced && a.state !== 'open' && <p className="memo-guess">Rests on guesses: no cited note was read on a page.</p>}
                {a.still_open && (
                  <p className="memo-open">
                    <b>Still open.</b> {a.still_open}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      </Block>

      <div className="memo-pair">
        <Block id="memo-best" title="The strongest version">
          {s.differs_from_hypothesis && <p className="memo-differs">Differs from the hypothesis now in force.</p>}
          <dl className="memo-dl">
            <div><dt>For</dt><dd>{s.customer}</dd></div>
            <div><dt>Offer</dt><dd>{s.offer}</dd></div>
            <div><dt>Why this one</dt><dd>{s.why_this_one} <Cites ids={s.notes} /></dd></div>
          </dl>
        </Block>
        <Block id="memo-next" title="The next step">
          <p className="memo-do">{m.next_step.do}</p>
          <dl className="memo-dl">
            <div className="memo-proves"><dt>Proves it</dt><dd>{m.next_step.proves_it}</dd></div>
            <div className="memo-kills"><dt>Kills it</dt><dd>{m.next_step.kills_it}</dd></div>
          </dl>
        </Block>
      </div>

      {m.risks.length > 0 && (
        <Block id="memo-risks" title="What is most likely to make it fail">
          <ol className="memo-risks">
            {m.risks.map((r, i) => (
              <li key={i}>
                {r.risk} <Cites ids={r.notes} />
              </li>
            ))}
          </ol>
        </Block>
      )}

      {m.sources.length > 0 && (
        <Block id="memo-sources" title="What it rests on" n={m.sources.length}>
          <ol className="memo-sources">
            {m.sources.map((src) => (
              <li key={src.id} id={`memo-src-${src.id}`}>
                <span className="memo-src-id">{src.id}</span>
                <span>
                  {src.claim}{' '}
                  {src.guess || !src.url ? (
                    <span className="memo-src-guess">A guess, not read on a page.</span>
                  ) : (
                    <ExternalLink href={src.url}>{src.title || hostOf(src.url)}</ExternalLink>
                  )}
                </span>
              </li>
            ))}
          </ol>
        </Block>
      )}
    </div>
  );
}
