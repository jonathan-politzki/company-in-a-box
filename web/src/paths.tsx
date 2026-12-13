// Shared pieces for the ways into Company in a Box beyond "I have an idea": desk checks,
// the synthetic panel, ideas from the market and open-source projects.
//
// One rule runs through this file: anything a model made up is drawn hatched,
// dashed and grey, with the word "Synthetic" on it, and never in the green
// that means a real person said yes. Text from models, the web, GitHub and
// strangers is always rendered as React text children, never as HTML.
import type { ReactNode } from 'react';
import type { LicenseClass, RepoView, SenderProfile } from './api';
import { count, ExternalLink, hostOf, Stat } from './ui';

export const KIND_NAME: Record<string, string> = { population: 'Population', idea: 'Idea', discovery: 'Discovery', repo: 'Open source' };

/** How a test started. An ordinary idea carries no tag: it is the default. */
export function KindTag({ kind, deskOnly }: { kind: string; deskOnly?: boolean | number }) {
  return (
    <>
      {kind !== 'idea' && <span className={`tag tag-kind tag-kind-${kind}`}>{KIND_NAME[kind] ?? kind}</span>}
      {!!deskOnly && <span className="tag tag-kind">Desk check</span>}
    </>
  );
}

// ---------- synthetic ----------

/** The stamp that goes on every synthetic number and quote. */
export const SyntheticStamp = ({ children = 'Synthetic' }: { children?: ReactNode }) => <span className="syn-stamp">{children}</span>;

/** A panel answer as three counts out of n, drawn as hatched bars so it cannot be read as a real reply rate. */
export function SyntheticTally({ label, parts, of }: { label: string; parts: { name: string; n: number }[]; of: number }) {
  return (
    <div className="syn-tally">
      <p className="syn-tally-label">{label} <SyntheticStamp /></p>
      <div className="syn-bar" role="img" aria-label={`Synthetic: ${parts.map((p) => `${p.name} ${p.n}`).join(', ')} of ${of}`}>
        {parts.map((p, i) => (p.n > 0 ? <span key={p.name} className={`syn-bar-part syn-bar-${i}`} style={{ flexGrow: p.n }} /> : null))}
      </div>
      <ul className="syn-tally-parts">
        {parts.map((p, i) => (
          <li key={p.name}>
            <span className={`syn-key syn-bar-${i}`} aria-hidden="true" />
            <b>{count(p.n)}</b> {p.name}
          </li>
        ))}
        <li className="muted">of {count(of)} made-up respondents</li>
      </ul>
    </div>
  );
}

/** The panel's two questions, as tallies of n made-up respondents. */
export function SyntheticTallies({ of, hasPain, wouldReply }: { of: number; hasPain: Record<string, number>; wouldReply: Record<string, number> }) {
  const parts = (t: Record<string, number>, names: string[]) => names.map((name) => ({ name, n: t[name] }));
  return (
    <div className="syn-tallies">
      <SyntheticTally label="Do they have the pain?" of={of} parts={parts(hasPain, ['yes', 'somewhat', 'no'])} />
      <SyntheticTally label="Would they reply to a cold email?" of={of} parts={parts(wouldReply, ['yes', 'maybe', 'no'])} />
    </div>
  );
}

/** Something a made-up respondent "said". Italic, hatched, attributed to a persona that is named as synthetic. */
export function SyntheticQuote({ text, who, children }: { text: string; who: string | null; children?: ReactNode }) {
  return (
    <figure className="syn-quote">
      <blockquote>{text}</blockquote>
      <figcaption>
        <SyntheticStamp />
        <span>{who || 'A made-up respondent'}</span>
      </figcaption>
      {children}
    </figure>
  );
}

// ---------- open-source projects ----------

const LICENCE_SHORT: Record<LicenseClass, string> = { permissive: 'May be sold', restricted: 'Read the licence first', none: 'No licence: cannot be used' };

/** The licence as GitHub reports it, with its class said in plain words. */
export function Licence({ repo, meaning = false }: { repo: Pick<RepoView, 'license_spdx' | 'license_class' | 'licenseMeaning'>; meaning?: boolean }) {
  return (
    <span className={`licence licence-${repo.license_class}`}>
      <span className="licence-id">{repo.license_spdx ?? 'No licence'}</span>
      <span className="licence-class">{LICENCE_SHORT[repo.license_class] ?? repo.license_class}</span>
      {meaning && <span className="licence-meaning">{repo.licenseMeaning}</span>}
    </span>
  );
}

export const starsPerDay = (n: number | null): string => (n == null ? '' : n >= 10 ? count(Math.round(n)) : String(Number(n.toFixed(1))));

/** A project's name as a link to GitHub, with its one-line description. Both are GitHub's text. */
export function RepoName({ repo }: { repo: Pick<RepoView, 'full_name' | 'url' | 'description'> }) {
  return (
    <span className="repo-name">
      <ExternalLink href={repo.url}>{repo.full_name}</ExternalLink>
      {repo.description && <span className="repo-desc">{repo.description}</span>}
    </span>
  );
}

/** Whether the project already sells something. Unknown is said as unknown. */
export function Sells({ value }: { value: number | null }) {
  if (value == null) return <span className="muted">Not known</span>;
  return value ? <span>Already sells something</span> : <b>Nothing for sale yet</b>;
}

/** Licence and commercial offering; `full` adds stars and the go-to-market gap. */
export function RepoFacts({ repo, full = false }: { repo: RepoView; full?: boolean }) {
  return (
    <dl className="repo-facts">
      <Stat label="Licence" value={<Licence repo={repo} meaning />} />
      {full && (
        <Stat
          label="Stars"
          value={
            <>
              {count(repo.stars)}
              {repo.stars_per_day != null && <span className="muted">, {starsPerDay(repo.stars_per_day)} a day</span>}
            </>
          }
        />
      )}
      <Stat label="Commercial offering" value={<Sells value={repo.has_commercial_offering} />} />
      {full && repo.gtm_gap_score != null && (
        <Stat
          label="Gap between pull and go-to-market"
          value={
            <>
              <b>{Math.round(repo.gtm_gap_score)}</b> of 100{repo.gtm_gap_reason ? `. ${repo.gtm_gap_reason}` : ''}
            </>
          }
        />
      )}
    </dl>
  );
}

/** What starting as a desk check does, for a button's title. */
export const DESK_CHECK_TITLE = 'Research, hypothesis, synthetic panel and score. Costs cents, sends nothing.';

/** A restricted licence needs a person to say they read it before a test may start. */
export function LicenceReviewed({ checked, set }: { checked: boolean; set: (v: boolean) => void }) {
  return (
    <label className="choice repo-reviewed">
      <input type="checkbox" checked={checked} onChange={(e) => set(e.target.checked)} />
      <span>I have read the licence and what I would offer fits it</span>
    </label>
  );
}

// ---------- sources ----------

/** A claim's source: a link to the page it was read on, or a plain mark that it is a guess. */
export function Source({ url, title, guess }: { url: string | null; title?: string | null; guess: boolean }) {
  if (guess || !url) return <span className="guess-mark">Guess, no source</span>;
  return <span className="note-source"><ExternalLink href={url}>{title || hostOf(url)}</ExternalLink></span>;
}

// ---------- the sender ----------

/** Who outreach is written as, in one line, or a prompt to say who. */
export function SenderLine({ profile }: { profile: SenderProfile | null }) {
  if (!profile) {
    return (
      <p className="sender-line sender-missing">
        No sender profile yet, so the emails can say nothing about who is asking. <a href="#/system">Set one in System</a> with true facts about you.
      </p>
    );
  }
  return (
    <p className="sender-line">
      Written as{' '}
      <b>
        {profile.name}, {profile.role}
        {profile.company ? ` at ${profile.company}` : ''}
      </b>
      , using only the {profile.facts.length === 1 ? 'one fact' : `${profile.facts.length} facts`} you entered. <a href="#/system">Change</a>
    </p>
  );
}
