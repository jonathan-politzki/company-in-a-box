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
import type { DeskReport, Hypothesis, PanelView, SourcedClaim, TestDetail } from '../api';
import { KIND_NAME, RepoFacts, RepoName, Source, SyntheticQuote, SyntheticStamp, SyntheticTallies } from '../paths';
import { Block, count, criteria, Empty, Grid, Loading, Need, plural, Problem, Stat, useAction } from '../ui';
import { IdeaCard } from './Ideas';

// ---------- where it came from ----------

/** One line under the title: the kind of test and what it was started from, with links. */
export function OriginLine({ d }: { d: TestDetail }) {
  const o = d.origin;
  if (!o || (o.kind === 'idea' && !o.deskOnly && !o.parent && !o.candidate && !o.repo)) return null;
  return (
    <p className="origin">
      <span className={`tag tag-kind tag-kind-${o.kind}`}>{o.deskOnly && o.kind === 'idea' ? 'Desk check' : (KIND_NAME[o.kind] ?? o.kind)}</span>
      {o.kind === 'discovery' && <span>A discovery test: it asks these people what their problems are. There is no idea yet.</span>}
      {o.kind === 'repo' && o.repo && (
        <span>
          Takes the open-source project <RepoName repo={{ ...o.repo, description: null }} /> to market. Independent of the project and its maintainers.
        </span>
      )}
      {o.parent ? (
        <span>
          Came out of the discovery test <a href={`#/tests/${o.parent.slug}/discovery`}>{o.parent.idea}</a>
          {o.candidate && (
            <>
              , from the problem people named: <b>{o.candidate.title}</b>
            </>
          )}
          .
        </span>
      ) : (
        o.candidate &&
        o.kind !== 'repo' && <span>Started from the idea <a href="#/ideas">{o.candidate.title}</a>.</span>
      )}
      {o.deskOnly && <span>A desk check: it stops after the report and sends nothing.</span>}
    </p>
  );
}

// ---------- the synthetic panel ----------

const PAIN_NAME = { yes: 'Has the pain', somewhat: 'Somewhat', no: 'Does not' } as const;
const REPLY_NAME = { yes: 'Would reply', maybe: 'Might reply', no: 'Would not reply' } as const;
const persona = (...parts: (string | null)[]) => parts.filter(Boolean).join(', ');

function SyntheticFrame({ score, size, children }: { score: number | null; size: number; children: ReactNode }) {
  return (
    <section className="syn" aria-label="Synthetic panel: made-up respondents, not market evidence">
      <header className="syn-head">
        <div>
          <h2>Synthetic panel <SyntheticStamp /></h2>
          <p className="syn-warning">
            {size > 0 ? `${plural(size, 'made-up respondent')} who fit the customer profile, played by a model.` : 'Made-up respondents who fit the customer profile, played by a model.'}{' '}
            A fast first read. It is not market evidence, and it never counts towards the signal score or the verdict.
          </p>
        </div>
        <div className="syn-score">
          <span className="syn-score-value">{score == null ? '–' : Math.round(score)}</span>
          <span className="syn-score-label">{score == null ? 'not scored' : 'of 100'} <SyntheticStamp /></span>
        </div>
      </header>
      {children}
    </section>
  );
}

function PanelSeats({ panel }: { panel: PanelView }) {
  return (
    <ul className="syn-seats">
      {panel.responses.map((r) => (
        <li key={r.id}>
          <SyntheticQuote text={r.quote} who={persona(r.persona.name, r.persona.title, r.persona.company)}>
            <dl className="syn-facts">
              <Stat label="Pain" value={PAIN_NAME[r.hasPain] ?? r.hasPain} />
              <Stat label="Cold email" value={REPLY_NAME[r.wouldReply] ?? r.wouldReply} />
              {r.currentSolution && <Stat label="Uses today" value={r.currentSolution} />}
              {r.objection && <Stat label="Objection" value={r.objection} />}
            </dl>
          </SyntheticQuote>
        </li>
      ))}
    </ul>
  );
}

// ---------- the desk report ----------

const VERDICT_SAYS: Record<string, string> = {
  promising: 'Worth real outreach. Promote it to find out what real people say.',
  unclear: 'The desk cannot settle it. Only a market test would.',
  shoot_down: 'The evidence gathered does not support spending real outreach on this.',
};

function Promote({ d, reload }: { d: TestDetail; reload: () => void }) {
  const action = useAction(reload);
  const t = d.test;
  if (t.stage !== 'desk_done' || t.status === 'concluded') return null;
  return (
    <div className="promote">
      <div>
        <button type="button" className="btn btn-primary btn-big" disabled={action.busy} onClick={() => void action.run(() => post(`/tests/${t.id}/promote`))}>
          {action.busy ? 'Promoting…' : 'Promote to market'}
        </button>
      </div>
      <p>
        Nothing has been sent. Promoting puts it in line for a place in the market: a page, real people, and outreach that waits for your approval. To drop it
        instead, use Conclude above.
      </p>
      <Problem error={action.error} />
    </div>
  );
}

function Claims({ items }: { items: (SourcedClaim & { charges?: string | null })[] }) {
  return (
    <ul className="dr-claims">
      {items.map((c, i) => (
        <li key={i} className={c.guess ? 'is-guess' : ''}>
          <span>
            {c.claim}
            {c.charges && <b className="dr-charges"> Charges: {c.charges}</b>}
          </span>
          <Source url={c.url} title={c.sourceTitle} guess={c.guess} />
        </li>
      ))}
    </ul>
  );
}

export function DeskReportView({ d, reload }: { d: TestDetail; reload: () => void }) {
  const t = d.test;
  // The report changes only when the test moves; ask again when it does.
  const { data, error } = usePoll<{ report: DeskReport }>(`/tests/${t.id}/desk?at=${encodeURIComponent(t.stage)}`, 15000, true);
  const r = data?.report;
  if (!r) return <Loading error={error} text="Reading the desk report…" />;
  const p = r.panel;
  const b = r.buyer;

  return (
    <div className="desk-report">
      <section className={`dv dv-${r.verdict ?? 'none'}`} aria-labelledby="dv-h">
        <p className="dv-kicker">Desk verdict{r.finished ? '' : ', so far'}</p>
        <h2 id="dv-h" className="dv-word">{r.verdict ? r.verdictName : r.finished ? 'No verdict' : 'Still checking'}</h2>
        <p className="dv-says">
          {r.verdict
            ? VERDICT_SAYS[r.verdict]
            : r.finished
              ? 'The report could not be read, so there is no verdict to show.'
              : 'The desk check has not finished. What is known so far is below.'}
        </p>
        <p className="dv-note">From sourced research and a synthetic panel. No real person has been asked, so this is not the test&apos;s verdict.</p>
        <Promote d={d} reload={reload} />
      </section>

      {!r.available && r.unavailableReason && (
        <p className="problem" role="status">{r.unavailableReason} Below is what the stored research and panel answers say on their own.</p>
      )}

      {r.reasons.length > 0 && (
        <Block id="dr-why" title="Why"><ol className="dr-reasons">{r.reasons.map((x, i) => <li key={i}>{x}</li>)}</ol></Block>
      )}

      <Block id="dr-score" title="Desk score">
        <div className="dr-score">
          <p className="dr-score-value">
            <b>{r.desk.score == null ? '–' : Math.round(r.desk.score)}</b>
            <span>{r.desk.score == null ? 'not scored yet' : 'of 100, from research'}</span>
          </p>
          {r.desk.summary && <p className="dr-score-summary">{r.desk.summary}</p>}
          {r.desk.factors.length > 0 && (
            <dl className="dr-factors">
              {r.desk.factors.map((f) => (
                <Stat
                  key={f.factor}
                  label={
                    <>
                      {f.factor.charAt(0).toUpperCase() + f.factor.slice(1)}{' '}
                      <span>{f.rating} of {f.max}</span>
                    </>
                  }
                  value={f.reason}
                />
              ))}
            </dl>
          )}
          {!r.desk.forActiveHypothesis && <p className="muted">This score was written for an earlier version of the hypothesis.</p>}
        </div>
      </Block>

      {b && (
        <Block id="dr-buyer" title="The buyer">
          <div className="hyp hyp-brief">
            <p className="hyp-customer">{b.summary ?? 'No customer described yet.'}</p>
            {(b.pain || b.offer) && (
              <Grid items={[b.pain ? ['What hurts', b.pain] : null, b.offer ? ['What we would offer', b.offer] : null]} />
            )}
            {(b.titles.length > 0 || b.industries.length > 0) && (
              <p className="muted">{[b.titles.join(', '), b.industries.join(', ')].filter(Boolean).join(' in ')}</p>
            )}
            {b.notes.length > 0 && <Claims items={b.notes} />}
          </div>
        </Block>
      )}

      <Block id="dr-comp" title="What it is up against" n={count(r.competitors.length)}>
        {r.competitors.length === 0 ? (
          <p className="muted">Research found no competitor or substitute. That is rare, and more often means the search missed them.</p>
        ) : (
          <Claims items={r.competitors} />
        )}
      </Block>

      {p ? (
        <SyntheticFrame score={p.score} size={p.size}>
          <SyntheticTallies of={p.size} hasPain={p.hasPain} wouldReply={p.wouldReply} />
          {p.angles.length > 0 && (
            <p className="syn-line">
              <SyntheticStamp /> The pitch angle that landed: {p.angles.map((a) => `${a.angle} (${a.count} of ${p.size})`).join(', ')}.
            </p>
          )}
          {p.objections.length > 0 && (
            <div className="syn-block">
              <h3>Objections <SyntheticStamp /></h3>
              <ul className="syn-objections">
                {p.objections.map((o, i) => (
                  <li key={i}>
                    {o.label && <b>{o.label} <span className="muted">{o.count} of {p.size}</span></b>}
                    {o.example && <span className="syn-example">{o.example}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {p.quotes.length > 0 && (
            <div className="syn-block">
              <h3>In their words <SyntheticStamp>Synthetic, written by a model</SyntheticStamp></h3>
              <ul className="syn-seats syn-seats-few">
                {p.quotes.map((q, i) => <li key={i}><SyntheticQuote text={q.text} who={persona(q.name, q.title, q.company)} /></li>)}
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
        <Block id="dr-panel" title="Synthetic panel"><p className="muted">No synthetic panel was asked about this hypothesis.</p></Block>
      )}

      {r.marketTest && (
        <Block id="dr-market" title="What a real market test would have to show">
          <Grid items={criteria(r.marketTest.successCriteria ?? 'Not written yet.', r.marketTest.killCriteria ?? 'Not written yet.')} />
          <p className="muted">{r.marketTest.note}</p>
        </Block>
      )}
    </div>
  );
}

// ---------- discovery ----------

/** What a discovery test asked, and the ideas that came out of what people answered. */
export function DiscoveryView({ d, current, reload }: { d: TestDetail; current: Hypothesis | undefined; reload: () => void }) {
  const questions = current?.angles ?? [];
  const fresh = d.candidates.filter((c) => c.status === 'new').length;
  return (
    <>
      <Block id="dq" title="Questions asked" n={count(questions.length)}>
        {current && (
          <p className="lede">
            Asked of {current.icp?.summary || 'the people described above'}. One email per question, so the answers show which question people respond to.
          </p>
        )}
        {questions.length === 0 ? (
          <Empty title="No questions yet">Company in a Box first turns who to ask into a searchable set of people and two or three questions.</Empty>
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
      </Block>

      <Block id="dc" title="Ideas it produced" n={count(d.candidates.length)}>
        {d.candidates.length === 0 ? (
          <Empty title="No ideas yet">When real people reply and name a problem, each problem is filed here as an idea, with their words as the evidence.</Empty>
        ) : (
          <>
            <p className="lede">
              {fresh > 0 ? `${plural(fresh, 'idea')} not yet started or dismissed.` : 'Every idea has been started or dismissed.'} Each rests on what real people
              wrote back.
            </p>
            <ul className="cands">{d.candidates.map((c) => <IdeaCard key={c.id} idea={c} onChange={reload} showSource={false} />)}</ul>
          </>
        )}
      </Block>

      {d.children.length > 0 && (
        <Block id="dt" title="Tests started from it" n={count(d.children.length)}>
          <ul className="needs-list">
            {d.children.map((c) => (
              <Need key={c.id} href={`#/tests/${c.slug}`} button="Open test"><a href={`#/tests/${c.slug}`}><b>{c.idea}</b></a></Need>
            ))}
          </ul>
        </Block>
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
  const card = (x: (typeof d.repos)[number]) => (
    <li key={`${x.relation}-${x.repo.id}`} className="project">
      <RepoName repo={x.repo} />
      {x.reason && <p className="project-why">{x.reason}</p>}
      <RepoFacts repo={x.repo} full />
    </li>
  );
  return (
    <>
      {selling.length > 0 && (
        <Block id="pj-s" title="The project being sold">
          <p className="lede">This test is independent of the project and its maintainers, and every email says so. The licence decides what may be offered.</p>
          <ul className="projects">{selling.map(card)}</ul>
        </Block>
      )}
      {foundations.length > 0 && (
        <Block id="pj-f" title="Could be built on" n={count(foundations.length)}>
          <p className="lede">
            Open-source projects research found that this idea could start from instead of from nothing. A restricted or missing licence means a person reads it
            first.
          </p>
          <ul className="projects">{foundations.map(card)}</ul>
        </Block>
      )}
    </>
  );
}
