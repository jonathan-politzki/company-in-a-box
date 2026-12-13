import { useRef, useState } from 'react';
import { Explorations } from './Explorations';
import { companyYaml, readPlan, planSchema, type CompanyPlan } from '../../../src/company/runs/company-plan';
import type { companies } from '../../../src/company/runs/companies';
import type { StudyEvidence } from '../../../src/market/studies';
import chicago from '../../../examples/chicago.json';
import { post, usePoll, type Status } from '../api';
import { Form, Meter, Problem, stageName, useAction } from '../ui';
import './companies.css';

type Portfolio = Awaited<ReturnType<typeof companies>>;
type Run = Portfolio['runs'][number];
const empty = (): CompanyPlan => ({ version: 1, idea: '', name: '', targetCalls: 3, days: 7, prototype: 'none' });
const usd = (n: number) => '$' + n.toFixed(2);
const date = (s: string) => new Date(s).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function Studio({ initial, budget, done }: { initial: CompanyPlan; budget: number; done: () => void }) {
  const [plans, setPlans] = useState([initial]);
  const [index, select] = useState(0);
  const [amount, setAmount] = useState(String(budget));
  const [deskOnly, desk] = useState(true);
  const file = useRef<HTMLInputElement>(null);
  const p = plans[index];
  const update = (patch: Partial<CompanyPlan>) => setPlans(plans.map((plan, i) => (i === index ? { ...plan, ...patch } : plan)));
  const action = useAction();
  const add = (plan: CompanyPlan) => {
    if (!p.name && !p.idea) return update(plan);
    if (plans.length >= 10) throw new Error('Start this group before adding another company.');
    setPlans([...plans, plan]);
    select(plans.length);
  };
  const load = (input: File) =>
    action.run(async () => {
      if (input.size > 100000) throw new Error('Plan files must be smaller than 100 KB.');
      const parsed = planSchema.safeParse(readPlan(await input.text()));
      if (!parsed.success) throw new Error('Choose a version 1 Company in a Box plan. Check the example for the supported fields.');
      add(parsed.data);
      desk(true);
    });
  const named = plans.map((plan) => ({ ...plan, name: plan.name.trim() || plan.idea.trim().split(/\s+/).slice(0, 5).join(' ').slice(0, 80) }));
  const invalid = named.findIndex((plan) => !planSchema.safeParse(plan).success);
  const submit = () =>
    action.run(async () => {
      if (invalid >= 0) {
        select(invalid);
        throw new Error('Add an idea, 1–30 days and a target of 1–1,000 calls for company ' + (invalid + 1) + '.');
      }
      await post('/companies', { plans: named, budgetUsd: Number(amount), deskOnly });
      done();
    });
  return (
    <Form className="co-studio" onSubmit={submit}>
      <div className="co-editor">
        <div className="co-bar">
          <h2>Company plan</h2>
          <button type="button" className="linklike" onClick={() => add(planSchema.parse(chicago))} disabled={plans.length >= 10}>
            Try Chicago example
          </button>
          <button type="button" className="btn btn-small" onClick={() => file.current?.click()} disabled={plans.length >= 10}>
            Import plan
          </button>
          <input
            hidden
            type="file"
            ref={file}
            accept=".yaml,.yml,.json,application/json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void load(f);
              e.target.value = '';
            }}
          />
        </div>
        {plans.length > 1 && (
          <div className="co-bar">
            {plans.map((plan, i) => (
              <button type="button" key={i} className="btn btn-small" aria-pressed={i === index} onClick={() => select(i)}>
                {i + 1} · {plan.name.slice(0, 18) || 'Untitled'}
              </button>
            ))}
            <button
              type="button"
              className="linklike"
              onClick={() => {
                setPlans(plans.filter((_, i) => i !== index));
                select(Math.max(0, index - 1));
              }}
            >
              Remove current
            </button>
          </div>
        )}
        <label className="field">
          <span>What are you thinking about?</span>
          <textarea
            rows={6}
            maxLength={12000}
            value={p.idea}
            onChange={(e) => update({ idea: e.target.value })}
            placeholder="I keep seeing Chicago businesses do hours of manual work. What if we rebuilt one process around AI? Here’s what I noticed…"
          />
        </label>
        <div className="co-bar">
          <span className="sub">Paste a transcript, notes or links. Multiple lines stay together.</span>
          <span className="sub">{p.idea.length.toLocaleString()} / 12,000</span>
        </div>
        <div className="co-fields">
          <label className="field">
            <span>Name (optional)</span>
            <input value={p.name} maxLength={80} placeholder="Use first five words" onChange={(e) => update({ name: e.target.value })} />
          </label>
          <label className="field">
            <span>Prototype on the page</span>
            <select value={p.prototype} onChange={(e) => update({ prototype: e.target.value as CompanyPlan['prototype'] })}>
              <option value="none">No prototype</option>
              <option value="time-estimator">Time savings calculator</option>
            </select>
          </label>
          <label className="field">
            <span>Call target</span>
            <input
              type="number"
              required
              min={1}
              max={1000}
              value={p.targetCalls || ''}
              onChange={(e) => update({ targetCalls: Number(e.target.value) })}
            />
          </label>
          <label className="field">
            <span>Days</span>
            <input type="number" required min={1} max={30} value={p.days || ''} onChange={(e) => update({ days: Number(e.target.value) })} />
          </label>
        </div>
        <div>
          <button type="button" className="btn" disabled={!p.idea.trim() || plans.length >= 10} onClick={() => add(empty())}>
            + Add another company
          </button>
        </div>
      </div>
      <aside>
        <h2>Run settings</h2>
        <label className="field">
          <span>Budget per company (USD)</span>
          <input type="number" step="0.01" min="0.01" max="10000" required value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <fieldset className="stack">
          <label>
            <input type="radio" checked={deskOnly} onChange={() => desk(true)} /> Research first
          </label>
          <p className="sub">Stop after the synthetic panel and memo. Review or run a Jean study before outreach.</p>
          <label>
            <input type="radio" checked={!deskOnly} onChange={() => desk(false)} /> Prepare outreach
          </label>
          <p className="sub">Continue to a private page, prospects and email drafts. Review before publishing or sending.</p>
        </fieldset>
        <div className="co-total">
          <strong>{usd(Number(amount) * plans.length)} combined</strong>
          <p className="sub">The clock starts now. Model and data calls can cost money. Jean recruitment is a separate approval.</p>
        </div>
        <button type="submit" className="btn btn-primary btn-big" disabled={action.busy}>
          {action.busy ? 'Working…' : plans.length > 1 ? 'Start ' + plans.length + ' runs' : 'Start run →'}
        </button>
        <Problem error={action.error} />
      </aside>
    </Form>
  );
}

function Publication({ r, data, reload }: { r: Run; data: Portfolio; reload: () => void }) {
  const [google, useGoogle] = useState(!!r.booking_url?.startsWith('/book/'));
  const [stripeLink, setStripe] = useState(r.stripe_link ?? '');
  const [booking, url] = useState(r.booking_url ?? '');
  const [eventType, event] = useState(r.event_type ?? '');
  const [checkout, payment] = useState(r.checkout_url ?? '');
  const action = useAction(reload);
  const path = '/companies/' + r.id;
  return (
    <Form
      className="stack"
      onSubmit={() =>
        void action.run(() =>
          post(path + '/publish', {
            booking: google ? 'google' : booking,
            eventType: google ? null : eventType,
            checkout: checkout || null,
            stripeLink: (checkout && stripeLink) || undefined,
            pageId: r.page_id,
          }),
        )
      }
    >
      <p>
        <a href={'#/tests/' + r.id + '/page'}>Review this page</a> before making it public. Use a dedicated event type for each company.
      </p>
      {data.nativeReady && !r.event_type && (
        <label>
          <input type="checkbox" checked={google} onChange={(e) => useGoogle(e.target.checked)} /> Allow visitors to book directly on my primary
          Google Calendar and receive Meet invites (weekdays 9–5 Chicago, 4 per day).
        </label>
      )}
      {!google && (
        <>
          <div className="co-fields">
            <label className="field">
              <span>Cal.com event link</span>
              <input type="url" required placeholder="https://cal.com/name/intro" value={booking} onChange={(e) => url(e.target.value)} />
            </label>
            <label className="field">
              <span>Event type ID</span>
              <input
                inputMode="numeric"
                pattern="[1-9][0-9]*"
                required
                readOnly={!!r.event_type}
                value={eventType}
                onChange={(e) => event(e.target.value)}
              />
            </label>
          </div>
          <p className="sub">
            {data.calendarReady ? 'Webhook secret configured.' : 'Bookings cannot be counted until PIVOT_CAL_WEBHOOK_SECRET is configured.'} Send
            signed booking, rescheduling and cancellation events to <code>{data.webhook}</code>.
          </p>
        </>
      )}
      <label className="field">
        <span>Optional Stripe link for a paid consultation you offer today</span>
        <input type="url" placeholder="https://buy.stripe.com/…" value={checkout} onChange={(e) => payment(e.target.value)} />
      </label>
      {checkout && (
        <label className="field">
          <span>Dedicated Stripe Payment Link ID for tracking (optional)</span>
          <input value={stripeLink} readOnly={!!r.stripe_link} onChange={(e) => setStripe(e.target.value)} placeholder="plink_…" />
          <small>{data.stripeReady ? 'Counts live USD payments only.' : 'Set STRIPE_WEBHOOK_SECRET to track payments.'}</small>
        </label>
      )}
      <div className="co-bar">
        <button className="btn btn-primary" disabled={action.busy}>
          {r.live ? 'Publish changes' : 'Publish page and links'}
        </button>
        {r.live && (
          <>
            <a href={r.page!} target="_blank" rel="noreferrer">
              View live page ↗
            </a>
            <button className="btn" type="button" disabled={action.busy} onClick={() => void action.run(() => post(path + '/unpublish'))}>
              Unpublish
            </button>
          </>
        )}
      </div>
      <Problem error={action.error} />
    </Form>
  );
}

function Research({ r, data, reload }: { r: Run; data: Portfolio; reload: () => void }) {
  const path = '/companies/' + r.id + '/study';
  const { data: read, error } = usePoll<{ evidence: StudyEvidence | null }>(r.study_status ? path : null, 15000);
  const action = useAction(reload);
  const drafting = r.study_job === 'running' || r.study_job === 'queued';
  return (
    <div className="stack">
      <p>
        Jean interviews real people who meet your criteria. Drafting shares the study with Jean and uses model tokens. Recruitment requires a separate
        spend approval.
      </p>
      {!data.jeanReady && <p className="sub">Connect Jean with JEAN_API_URL and JEAN_API_KEY.</p>}
      {!data.recruitmentLive && <p className="sub">Live recruitment is off.</p>}
      {r.study_job === 'dead' && <p>Drafting stopped. Check the worker log and Jean settings before retrying.</p>}
      {r.study_status && (
        <p>
          Study · {r.study_status.replaceAll('_', ' ')} · {r.real} real responses · {r.synthetic} synthetic responses
        </p>
      )}
      {r.study_status === 'awaiting_spend' && <a href="#/approvals">Review recruitment</a>}
      {[read?.evidence?.real, read?.evidence?.synthetic].map(
        (s) =>
          s && (
            <div key={s.source}>
              <h3>{s.label}</h3>
              <p>{s.summary}</p>
              {s.themes.map((t, i) => (
                <p key={i}>
                  <strong>{t.title}</strong> {t.description}
                </p>
              ))}
            </div>
          ),
      )}
      {!r.expired && r.status === 'active' && (!r.study_status || ['designed', 'draft', 'failed'].includes(r.study_status)) && (
        <div>
          <button
            className="btn"
            disabled={!data.jeanReady || !r.hypothesis || drafting || action.busy}
            onClick={() => void action.run(() => post(path))}
          >
            {!r.hypothesis ? 'Waiting for a hypothesis' : drafting ? 'Drafting…' : 'Draft study and request quote'}
          </button>
        </div>
      )}
      <Problem error={action.error ?? error} />
    </div>
  );
}

function Company({ r, data, reload, fork }: { r: Run; data: Portfolio; reload: () => void; fork: (plan: CompanyPlan) => void }) {
  const [show, set] = useState<'publish' | 'research' | 'fork' | null>(null);
  const toggle = (v: typeof show) => set(show === v ? null : v);
  const root = '#/tests/' + r.id;
  const over = r.expired || r.status === 'concluded';
  return (
    <article className="co-run">
      <div className="co-row">
        <div>
          <span className="sub">
            {over ? 'Closed' : r.status === 'paused' ? 'Paused' : stageName(r.stage)} · {over ? 'Deadline' : 'Ends'} {date(r.ends_at)}
          </span>
          <h2>
            <a href={root}>{r.plan.name}</a>
          </h2>
          {!!r.viewed && <p className="co-good">{r.viewed} pilot briefs opened</p>}
          {!!r.paid && (
            <p className="co-good">
              {usd(r.gross / 100)} gross · {r.paid} paid
            </p>
          )}
          {r.next_call && <p className="co-good">Next call · {date(r.next_call)}</p>}
        </div>
        <div>
          <span>Sent</span>
          <b>{r.sent}</b>
        </div>
        <div>
          <span>Positive</span>
          <b>{r.positive}</b>
        </div>
        <div>
          <span>Spent</span>
          <b>{usd(r.spent_usd)}</b>
          <small>of {usd(r.budget_usd)}</small>
        </div>
        <div className={r.calls >= r.plan.targetCalls ? 'co-good' : ''}>
          <span>Calls booked</span>
          <b>
            {r.calls} / {r.plan.targetCalls}
          </b>
          <Meter value={r.calls} of={r.plan.targetCalls} wide />
        </div>
      </div>
      {r.pause_reason && <p>{r.pause_reason}</p>}
      <div className="co-bar">
        {r.stage === 'desk_done' && !over && (
          <a className="btn btn-needs" href={root + '/desk'}>
            Read desk report
          </a>
        )}
        {r.page && !over && (
          <button className="btn" onClick={() => toggle('publish')}>
            {r.live ? 'Live page settings' : 'Review & publish'}
          </button>
        )}
        {r.stage === 'awaiting_approval' && <a href="#/approvals">Review emails</a>}
        <button className="linklike" onClick={() => toggle('research')}>
          Jean study
        </button>
        <a href={root + '/outreach'}>Compare pitches</a>
        <a href={root + '/company'}>Domain & export</a>
        <button className="btn btn-small" onClick={() => toggle('fork')}>
          Fork plan
        </button>
      </div>
      {show === 'publish' && !over && r.page && <Publication key={r.page_id} r={r} data={data} reload={reload} />}
      {show === 'research' && <Research r={r} data={data} reload={reload} />}
      {show === 'fork' && (
        <div className="stack">
          <p>The file includes your original note and links. Remove private details before sharing. Accounts, permissions and results stay here.</p>
          <pre>{companyYaml(r.plan)}</pre>
          <div className="co-bar">
            <button className="btn btn-primary" onClick={() => fork(r.plan)}>
              Edit a copy
            </button>
            <a download="company.yaml" href={'data:text/yaml;charset=utf-8,' + encodeURIComponent(companyYaml(r.plan))}>
              Download plan
            </a>
          </div>
        </div>
      )}
    </article>
  );
}

export function Companies({ status }: { status: Status | null }) {
  const { data, error, reload } = usePoll<Portfolio>(status?.operator ? '/companies' : null, 5000);
  const [draft, setDraft] = useState<CompanyPlan | null>(null);
  const [revision, setRevision] = useState(0);
  const start = (p: CompanyPlan) => {
    setRevision((v) => v + 1);
    setDraft(p);
    window.scrollTo(0, 0);
  };
  if (status && !status.operator)
    return (
      <main className="page">
        <h1>Companies</h1>
        <p>Sign in as the operator to manage plans and accounts.</p>
      </main>
    );
  const runs = data?.runs ?? [];
  return (
    <main className="page co">
      <header className="co-bar">
        <div>
          <h1>Companies</h1>
          <a href="#/review">Daily review →</a>
          <p className="lede">Test an offer, compare pitches and see who booked time.</p>
        </div>
        {!!runs.length && (
          <button className="btn btn-primary" onClick={() => (draft ? setDraft(null) : start(empty()))}>
            {draft ? 'Close editor' : '+ New run'}
          </button>
        )}
      </header>
      <Problem error={error} />
      {data && !status?.demo && <Explorations done={reload} />}
      {data && (draft || !runs.length) && (
        <Studio
          key={revision}
          initial={draft ?? empty()}
          budget={status?.limits.testBudgetUsd ?? 5}
          done={() => {
            setDraft(null);
            setRevision((v) => v + 1);
            reload();
          }}
        />
      )}
      {data && !!runs.length && (
        <section className="co-list">
          <div className="co-bar">
            <h2>Runs by calls booked</h2>
            <span className="muted">
              {runs.filter((r) => !r.expired && r.status === 'active').length} active · {runs.reduce((n, r) => n + r.calls, 0)} confirmed bookings
            </span>
          </div>
          {runs.map((r) => (
            <Company key={r.id} r={r} data={data} reload={reload} fork={start} />
          ))}
        </section>
      )}
    </main>
  );
}
