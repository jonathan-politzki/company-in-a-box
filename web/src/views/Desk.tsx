// What a test page shows for the newer ways in: where the test came from, the
// desk report with its verdict, the synthetic panel, the questions a discovery
// test asked and the ideas it produced, and the open-source project being sold.
//
// Everything from the synthetic panel sits inside a hatched, dashed frame and
// carries the word "Synthetic", so it can never be mistaken for a reply from a
// real person. All text here came from models, the web or GitHub and is
// rendered as text.
import type { ReactNode } from 'react';
import { post, usePoll } from '../api';
import type { DeskReport, Hypothesis, PanelView, TestDetail } from '../api';
import { KIND_NAME, Licence, RepoName, Sells, Source, starsPerDay, SyntheticQuote, SyntheticStamp, SyntheticTally } from '../paths';
import { count, Empty, plural, Problem, useAction } from '../ui';
import { IdeaCard } from './Ideas';

// ---------- where it came from ----------

/** One line under the title: the kind of test and what it was started from, with links. */
export function OriginLine({ d }: { d: TestDetail }) {
  const o = d.origin;
  if (!o || (o.kind === 'idea' && !o.deskOnly && !o.parent && !o.candidate && !o.repo)) return null;
  const bits: ReactNode[] = [];
  if (o.kind === 'discovery') bits.push(<span key="k">A discovery test: it asks these people what their problems are. There is no idea yet.</span>);
  if (o.kind === 'repo' && o.repo) {
    bits.push(
      <span key="k">
        Takes the open-source project <RepoName repo={{ ...o.repo, description: null }} /> to market. Independent of the project and its maintainers.
      </span>,
    );
  }
  if (o.parent) {
    bits.push(
      <span key="p">
        Came out of the discovery test <a href={`#/tests/${o.parent.slug}/discovery`}>{o.parent.idea}</a>
        {o.candidate ? (
          <>
            , from the problem people named: <b>{o.candidate.title}</b>
          </>
        ) : null}
        .
      </span>,
    );
  } else if (o.candidate && o.kind !== 'repo') {
    bits.push(
      <span key="c">
        Started from the idea <a href="#/ideas">{o.candidate.title}</a>.
      </span>,
    );
  }
  if (o.deskOnly) bits.push(<span key="d">A desk check: it stops after the report and sends nothing.</span>);
  return (
    <p className="origin">
      <span className={`tag tag-kind tag-kind-${o.kind}`}>{o.deskOnly && o.kind === 'idea' ? 'Desk check' : KIND_NAME[o.kind] ?? o.kind}</span>
      {bits}
    </p>
  );
}

// ---------- the synthetic panel ----------

const PAIN_NAME = { yes: 'Has the pain', somewhat: 'Somewhat', no: 'Does not' } as const;
const REPLY_NAME = { yes: 'Would reply', maybe: 'Might reply', no: 'Would not reply' } as const;

function SyntheticFrame({ title, score, size, children }: { title: string; score: number | null; size: number; children: ReactNode }) {
  return (
    <section className="syn" aria-label="Synthetic panel: made-up respondents, not market evidence">
      <header className="syn-head">
        <div>
          <h2>
            {title} <SyntheticStamp />
          </h2>
          <p className="syn-warning">
            {size > 0 ? `${plural(size, 'made-up respondent')} who fit the customer profile, played by a model.` : 'Made-up respondents who fit the customer profile, played by a model.'} A fast first read. It is not market evidence, and it never counts towards the signal score or the verdict.
          </p>
        </div>
        <div className="syn-score">
          <span className="syn-score-value">{score == null ? '–' : Math.round(score)}</span>
          <span className="syn-score-label">
            {score == null ? 'not scored' : 'of 100'} <SyntheticStamp />
          </span>
        </div>
      </header>
      {children}
    </section>
  );
}

/** Every seat of the panel, in full. */
export function PanelSection({ panel }: { panel: PanelView | null }) {
  if (!panel) {
    return (
      <Empty title="No synthetic panel yet">Once there is a hypothesis, Pivot asks a handful of made-up members of the customer profile what they make of it. It is a first read only, never evidence.</Empty>
    );
  }
  const n = panel.size;
  return (
    <SyntheticFrame title="Synthetic panel" score={panel.score} size={n}>
      {n > 0 && (
        <div className="syn-tallies">
          <SyntheticTally label="Do they have the pain?" of={n} parts={[{ name: 'yes', n: panel.hasPain.yes }, { name: 'somewhat', n: panel.hasPain.somewhat }, { name: 'no', n: panel.hasPain.no }]} />
          <SyntheticTally label="Would they reply to a cold email?" of={n} parts={[{ name: 'yes', n: panel.wouldReply.yes }, { name: 'maybe', n: panel.wouldReply.maybe }, { name: 'no', n: panel.wouldReply.no }]} />
        </div>
      )}
      {panel.angles.length > 0 && (
        <p className="syn-line">
          <SyntheticStamp /> The pitch angle that landed: {panel.angles.map((a) => `${a.name} (${a.count} of ${n})`).join(', ')}.
        </p>
      )}
      {panel.responses.length > 0 && <PanelSeats panel={panel} />}
    </SyntheticFrame>
  );
}

// ---------- the desk report ----------

const VERDICT_SAYS: Record<string, string> = {
  promising: 'Worth real outreach. Promote it to find out what real people say.',
  unclear: 'The desk cannot settle it. Only a market test would.',
  shoot_down: 'The evidence gathered does not support spending real outreach on this.',
};

function Promote({ d, reload }: { d: TestDetail; reload: () => void }) {
  const action = useAction();
  const t = d.test;
  if (t.stage !== 'desk_done' || t.status === 'concluded') return null;
  return (
    <div className="promote">
      <div>
        <button
          type="button"
          className="btn btn-primary btn-big"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await post(`/tests/${t.id}/promote`);
              reload();
            })
          }
        >
          {action.busy ? 'Promoting…' : 'Promote to market'}
        </button>
      </div>
      <p>
        Nothing has been sent. Promoting puts it in line for a place in the market: a page, real people, and outreach that waits for your approval. To drop it instead, use Conclude above.
      </p>
      <Problem error={action.error} />
    </div>
  );
}

export function DeskReportView({ d, reload }: { d: TestDetail; reload: () => void }) {
  const t = d.test;
  // The report changes only when the test moves; ask again when it does.
  const { data, error } = usePoll<{ report: DeskReport }>(`/tests/${t.id}/desk?at=${encodeURIComponent(t.stage)}`, 15000, true);
  const r = data?.report;
  if (!r) return error ? <Problem error={error} /> : <p className="muted">Reading the desk report…</p>;
  const p = r.panel;

  return (
    <div className="desk-report">
      <section className={`dv dv-${r.verdict ?? 'none'}`} aria-labelledby="dv-h">
        <p className="dv-kicker">Desk verdict{r.finished ? '' : ', so far'}</p>
        <h2 id="dv-h" className="dv-word">
          {r.verdict ? r.verdictName : r.finished ? 'No verdict' : 'Still checking'}
        </h2>
        <p className="dv-says">
          {r.verdict ? VERDICT_SAYS[r.verdict] : r.finished ? 'The report could not be read, so there is no verdict to show.' : 'The desk check has not finished. What is known so far is below.'}
        </p>
        <p className="dv-note">From sourced research and a synthetic panel. No real person has been asked, so this is not the test&apos;s verdict.</p>
        <Promote d={d} reload={reload} />
      </section>

      {!r.available && r.unavailableReason && (
        <p className="problem" role="status">
          {r.unavailableReason} Below is what the stored research and panel answers say on their own.
        </p>
      )}

      {r.reasons.length > 0 && (
        <section className="block" aria-labelledby="dr-why">
          <h2 id="dr-why">Why</h2>
          <ol className="dr-reasons">
            {r.reasons.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ol>
        </section>
      )}

      <section className="block" aria-labelledby="dr-score">
        <h2 id="dr-score">Desk score</h2>
        <div className="dr-score">
          <p className="dr-score-value">
            <b>{r.desk.score == null ? '–' : Math.round(r.desk.score)}</b>
            <span>{r.desk.score == null ? 'not scored yet' : 'of 100, from research'}</span>
          </p>
          {r.desk.summary && <p className="dr-score-summary">{r.desk.summary}</p>}
          {r.desk.factors.length > 0 && (
            <dl className="dr-factors">
              {r.desk.factors.map((f) => (
                <div key={f.factor}>
                  <dt>
                    {f.factor.charAt(0).toUpperCase() + f.factor.slice(1)}{' '}
                    <span>
                      {f.rating} of {f.max}
                    </span>
                  </dt>
                  <dd>{f.reason}</dd>
                </div>
              ))}
            </dl>
          )}
          {!r.desk.forActiveHypothesis && <p className="muted">This score was written for an earlier version of the hypothesis.</p>}
        </div>
      </section>

      {r.buyer && (
        <section className="block" aria-labelledby="dr-buyer">
          <h2 id="dr-buyer">The buyer</h2>
          <div className="hyp hyp-brief">
            <p className="hyp-customer">{r.buyer.summary ?? 'No customer described yet.'}</p>
            {(r.buyer.pain || r.buyer.offer) && (
              <div className="hyp-grid">
                {r.buyer.pain && (
                  <div>
                    <h3>What hurts</h3>
                    <p>{r.buyer.pain}</p>
                  </div>
                )}
                {r.buyer.offer && (
                  <div>
                    <h3>What we would offer</h3>
                    <p>{r.buyer.offer}</p>
                  </div>
                )}
              </div>
            )}
            {(r.buyer.titles.length > 0 || r.buyer.industries.length > 0) && (
              <p className="muted">{[r.buyer.titles.join(', '), r.buyer.industries.join(', ')].filter(Boolean).join(' in ')}</p>
            )}
            {r.buyer.notes.length > 0 && (
              <ul className="dr-claims">
                {r.buyer.notes.map((n, i) => (
                  <li key={i} className={n.guess ? 'is-guess' : ''}>
                    <span>{n.claim}</span>
                    <Source url={n.url} title={n.sourceTitle} guess={n.guess} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      <section className="block" aria-labelledby="dr-comp">
        <h2 id="dr-comp">
          What it is up against
          <span className="h-count">{count(r.competitors.length)}</span>
        </h2>
        {r.competitors.length === 0 ? (
          <p className="muted">Research found no competitor or substitute. That is rare, and more often means the search missed them.</p>
        ) : (
          <ul className="dr-claims">
            {r.competitors.map((c, i) => (
              <li key={i} className={c.guess ? 'is-guess' : ''}>
                <span>
                  {c.claim}
                  {c.charges && <b className="dr-charges"> Charges: {c.charges}</b>}
                </span>
                <Source url={c.url} title={c.sourceTitle} guess={c.guess} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {p ? (
        <SyntheticFrame title="Synthetic panel" score={p.score} size={p.size}>
          <div className="syn-tallies">
            <SyntheticTally label="Do they have the pain?" of={p.size} parts={[{ name: 'yes', n: p.hasPain.yes }, { name: 'somewhat', n: p.hasPain.somewhat }, { name: 'no', n: p.hasPain.no }]} />
            <SyntheticTally label="Would they reply to a cold email?" of={p.size} parts={[{ name: 'yes', n: p.wouldReply.yes }, { name: 'maybe', n: p.wouldReply.maybe }, { name: 'no', n: p.wouldReply.no }]} />
          </div>
          {p.angles.length > 0 && (
            <p className="syn-line">
              <SyntheticStamp /> The pitch angle that landed: {p.angles.map((a) => `${a.angle} (${a.count} of ${p.size})`).join(', ')}.
            </p>
          )}
          {p.objections.length > 0 && (
            <div className="syn-block">
              <h3>
                Objections <SyntheticStamp />
              </h3>
              <ul className="syn-objections">
                {p.objections.map((o, i) => (
                  <li key={i}>
                    {o.label && (
                      <b>
                        {o.label} <span className="muted">{o.count} of {p.size}</span>
                      </b>
                    )}
                    {o.example && <span className="syn-example">{o.example}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {p.quotes.length > 0 && (
            <div className="syn-block">
              <h3>
                In their words <SyntheticStamp>Synthetic, written by a model</SyntheticStamp>
              </h3>
              <ul className="syn-seats syn-seats-few">
                {p.quotes.map((q, i) => (
                  <li key={i}>
                    <SyntheticQuote text={q.text} who={[q.name, q.title, q.company].filter(Boolean).join(', ')} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {d.panel && d.panel.responses.length > p.quotes.length && (
            <details className="fold">
              <summary>Read all {count(d.panel.responses.length)} synthetic answers</summary>
              <PanelSeats panel={d.panel} />
            </details>
          )}
        </SyntheticFrame>
      ) : (
        <section className="block" aria-labelledby="dr-panel">
          <h2 id="dr-panel">Synthetic panel</h2>
          <p className="muted">No synthetic panel was asked about this hypothesis.</p>
        </section>
      )}

      {r.marketTest && (
        <section className="block" aria-labelledby="dr-market">
          <h2 id="dr-market">What a real market test would have to show</h2>
          <div className="hyp-grid">
            <div className="crit crit-win">
              <h3>Proves it</h3>
              <p>{r.marketTest.successCriteria ?? 'Not written yet.'}</p>
            </div>
            <div className="crit crit-kill">
              <h3>Kills it</h3>
              <p>{r.marketTest.killCriteria ?? 'Not written yet.'}</p>
            </div>
          </div>
          <p className="muted">{r.marketTest.note}</p>
        </section>
      )}
    </div>
  );
}

function PanelSeats({ panel }: { panel: PanelView }) {
  return (
    <ul className="syn-seats">
      {panel.responses.map((r) => (
        <li key={r.id}>
          <SyntheticQuote text={r.quote} who={[r.persona.name, r.persona.title, r.persona.company].filter(Boolean).join(', ')}>
            <dl className="syn-facts">
              <div>
                <dt>Pain</dt>
                <dd>{PAIN_NAME[r.hasPain] ?? r.hasPain}</dd>
              </div>
              <div>
                <dt>Cold email</dt>
                <dd>{REPLY_NAME[r.wouldReply] ?? r.wouldReply}</dd>
              </div>
              {r.currentSolution && (
                <div>
                  <dt>Uses today</dt>
                  <dd>{r.currentSolution}</dd>
                </div>
              )}
              {r.objection && (
                <div>
                  <dt>Objection</dt>
                  <dd>{r.objection}</dd>
                </div>
              )}
            </dl>
          </SyntheticQuote>
        </li>
      ))}
    </ul>
  );
}

// ---------- discovery ----------

/** What a discovery test asked, and the ideas that came out of what people answered. */
export function DiscoveryView({ d, current, reload }: { d: TestDetail; current: Hypothesis | undefined; reload: () => void }) {
  const questions = current?.angles ?? [];
  const fresh = d.candidates.filter((c) => c.status === 'new').length;
  return (
    <>
      <section className="block" aria-labelledby="dq-h">
        <h2 id="dq-h">
          Questions asked
          <span className="h-count">{count(questions.length)}</span>
        </h2>
        {current && <p className="lede">Asked of {current.icp?.summary || 'the people described above'}. One email per question, so the answers show which question people respond to.</p>}
        {questions.length === 0 ? (
          <Empty title="No questions yet">Pivot first turns who to ask into a searchable set of people and two or three questions.</Empty>
        ) : (
          <ol className="questions">
            {questions.map((q, i) => (
              <li key={i}>
                <span className="question-name">{q.name}</span>
                <p>{q.pitch}</p>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="block" aria-labelledby="dc-h">
        <h2 id="dc-h">
          Ideas it produced
          <span className="h-count">{count(d.candidates.length)}</span>
        </h2>
        {d.candidates.length === 0 ? (
          <Empty title="No ideas yet">When real people reply and name a problem, each problem is filed here as an idea, with their words as the evidence.</Empty>
        ) : (
          <>
            <p className="lede">
              {fresh > 0 ? `${plural(fresh, 'idea')} not yet started or dismissed.` : 'Every idea has been started or dismissed.'} Each rests on what real people wrote back.
            </p>
            <ul className="cands">
              {d.candidates.map((c) => (
                <IdeaCard key={c.id} idea={c} onChange={reload} showSource={false} />
              ))}
            </ul>
          </>
        )}
      </section>

      {d.children.length > 0 && (
        <section className="block" aria-labelledby="dt-h">
          <h2 id="dt-h">
            Tests started from it
            <span className="h-count">{count(d.children.length)}</span>
          </h2>
          <ul className="needs-list">
            {d.children.map((c) => (
              <li key={c.id} className="need">
                <div className="need-what">
                  <a href={`#/tests/${c.slug}`}>
                    <b>{c.idea}</b>
                  </a>
                </div>
                <a className="btn btn-small" href={`#/tests/${c.slug}`}>
                  Open test
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

// ---------- projects ----------

/** The open-source projects attached to a test: the one being sold, and ones the idea could be built on. */
export function ProjectsView({ d }: { d: TestDetail }) {
  // The project named on the test itself is always shown, even before the study stage attached it.
  const subject = d.repos.filter((r) => r.relation === 'subject');
  const foundations = d.repos.filter((r) => r.relation === 'foundation');
  const own = d.origin.repo && !subject.some((s) => s.repo.id === d.origin.repo!.id) ? [{ relation: 'subject' as const, reason: null, repo: d.origin.repo }] : [];
  const selling = [...own, ...subject];
  if (!selling.length && !foundations.length) return null;
  const card = (x: (typeof d.repos)[number]) => (
    <li key={`${x.relation}-${x.repo.id}`} className="project">
      <RepoName repo={x.repo} />
      {x.reason && <p className="project-why">{x.reason}</p>}
      <dl className="repo-facts">
        <div>
          <dt>Licence</dt>
          <dd>
            <Licence repo={x.repo} meaning />
          </dd>
        </div>
        <div>
          <dt>Stars</dt>
          <dd>
            {count(x.repo.stars)}
            {x.repo.stars_per_day != null && <span className="muted">, {starsPerDay(x.repo.stars_per_day)} a day</span>}
          </dd>
        </div>
        <div>
          <dt>Commercial offering</dt>
          <dd>
            <Sells value={x.repo.has_commercial_offering} />
          </dd>
        </div>
        {x.repo.gtm_gap_score != null && (
          <div>
            <dt>Gap between pull and go-to-market</dt>
            <dd>
              <b>{Math.round(x.repo.gtm_gap_score)}</b> of 100{x.repo.gtm_gap_reason ? `. ${x.repo.gtm_gap_reason}` : ''}
            </dd>
          </div>
        )}
      </dl>
    </li>
  );
  return (
    <>
      {selling.length > 0 && (
        <section className="block" aria-labelledby="pj-s">
          <h2 id="pj-s">The project being sold</h2>
          <p className="lede">This test is independent of the project and its maintainers, and every email says so. The licence decides what may be offered.</p>
          <ul className="projects">{selling.map(card)}</ul>
        </section>
      )}
      {foundations.length > 0 && (
        <section className="block" aria-labelledby="pj-f">
          <h2 id="pj-f">
            Could be built on
            <span className="h-count">{count(foundations.length)}</span>
          </h2>
          <p className="lede">Open-source projects research found that this idea could start from instead of from nothing. A restricted or missing licence means a person reads it first.</p>
          <ul className="projects">{foundations.map(card)}</ul>
        </section>
      )}
    </>
  );
}
