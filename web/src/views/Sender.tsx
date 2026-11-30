// Who outreach is written as. The facts here are the owner's own true
// statements; an email may repeat them as written and may claim nothing about
// the sender that is not here. Only a person enters them.
import { useEffect, useState } from 'react';
import { put, usePoll } from '../api';
import type { SenderAnswer, SenderProfile } from '../api';
import { Problem, useAction } from '../ui';

export function SenderSection() {
  const { data, error, reload } = usePoll<SenderAnswer>('/sender', 60000, true);
  const [draft, setDraft] = useState<SenderProfile | null>(null);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const maxFacts = data?.limits?.maxFacts ?? 8;
  const maxChars = data?.limits?.maxFactChars ?? 200;

  // The form starts from what is stored, once, and is then the person's to edit.
  useEffect(() => {
    if (data && draft === null) setDraft(data.profile ?? { name: '', role: '', company: '', facts: [''] });
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data || !draft) {
    return (
      <section className="block" aria-labelledby="sys-sender-h">
        <h2 id="sys-sender-h">Sender profile</h2>
        {error ? <Problem error={error} /> : <p className="muted">Loading…</p>}
      </section>
    );
  }

  const set = (patch: Partial<SenderProfile>) => {
    setSaved(false);
    setDraft({ ...draft, ...patch });
  };
  const setFact = (i: number, value: string) => set({ facts: draft.facts.map((f, j) => (j === i ? value : f)) });
  const facts = draft.facts.map((f) => f.trim()).filter(Boolean);
  const tooLong = draft.facts.findIndex((f) => f.trim().length > maxChars);
  const ready = draft.name.trim() && draft.role.trim() && tooLong < 0 && !action.busy;
  const stored = data.profile;

  return (
    <section className="block" aria-labelledby="sys-sender-h">
      <h2 id="sys-sender-h">Sender profile</h2>
      <p className="lede">
        Who outreach is written as. Each fact is your own true statement about yourself. An email may repeat a fact as you wrote it, and may say nothing about you that is not here: no employer, customer, school or result gets made up.
        {stored ? '' : ' Until you set one, emails can say nothing about who is asking, which matters most for a discovery test.'}
      </p>
      <form
        className="sender"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          void action.run(async () => {
            const r = await put<SenderAnswer>('/sender', { name: draft.name, role: draft.role, company: draft.company, facts });
            setDraft(r.profile ? { ...r.profile, facts: r.profile.facts.length ? r.profile.facts : [''] } : draft);
            setSaved(true);
            reload();
          });
        }}
      >
        <div className="sender-who">
          <label className="field">
            <span>Your name</span>
            <input type="text" value={draft.name} onChange={(e) => set({ name: e.target.value })} autoComplete="name" />
          </label>
          <label className="field">
            <span>Your role</span>
            <input type="text" value={draft.role} onChange={(e) => set({ role: e.target.value })} placeholder="Founder" />
          </label>
          <label className="field">
            <span>Company, if it has a name yet</span>
            <input type="text" value={draft.company} onChange={(e) => set({ company: e.target.value })} />
          </label>
        </div>
        <fieldset className="sender-facts">
          <legend>True facts about you, one sentence each. Up to {maxFacts}.</legend>
          <ol>
            {draft.facts.map((f, i) => (
              <li key={i}>
                <label className="sr-only" htmlFor={`fact-${i}`}>
                  Fact {i + 1}
                </label>
                <textarea id={`fact-${i}`} rows={2} value={f} onChange={(e) => setFact(i, e.target.value)} placeholder={i === 0 ? 'I ran dispatch at a regional freight broker for six years.' : ''} />
                <button type="button" className="linklike" onClick={() => set({ facts: draft.facts.length > 1 ? draft.facts.filter((_, j) => j !== i) : [''] })}>
                  Remove
                </button>
                {f.trim().length > maxChars && <span className="problem-inline">This is longer than {maxChars} characters. Make it one short sentence.</span>}
              </li>
            ))}
          </ol>
          {draft.facts.length < maxFacts && (
            <div>
              <button type="button" className="btn btn-small" onClick={() => set({ facts: [...draft.facts, ''] })}>
                Add a fact
              </button>
            </div>
          )}
        </fieldset>
        <div className="sender-foot">
          <button className="btn btn-primary" type="submit" disabled={!ready}>
            {action.busy ? 'Saving…' : 'Save sender profile'}
          </button>
          <p className="muted">Saving means every fact above may be repeated to strangers as true. Plain text only: no links.</p>
        </div>
        {saved && (
          <p className="said" role="status">
            Saved. Outreach drafted from now on is written as {draft.name}, {draft.role}
            {draft.company ? ` at ${draft.company}` : ''}, with {facts.length === 1 ? 'one fact' : `${facts.length} facts`}.
          </p>
        )}
        <Problem error={action.error} />
      </form>
    </section>
  );
}
