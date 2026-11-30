// Jean: research studies with real people. An AI interviewer talks with each
// person who passes a screener, one at a time, and Jean codes what they said
// into themes with exact quotes.
//
// The public REST API of Jean's study app, /api/v1 on JEAN_API_URL, with a
// workspace key (jean_sk_...) or an OAuth token as a bearer token. Errors are
// application/problem+json. The key fixes the workspace.
//
// What costs money (Jean's own rules, platform/study src/lib/tools):
//   - creating, checking and launching a study: free;
//   - a pilot or a run of synthetic respondents: from credit when billing is on
//     ($0.50 a respondent by default);
//   - recruiting people: Prolific's price plus Jean's fee, from credit. It takes
//     two calls: the first quotes and returns a confirmation code (good for 30
//     minutes, tied to the exact terms); only the second, with the code, spends.
//
// Every call goes through request() (provider 'jean'). Reads are not written
// to the effects ledger; src/studies.ts wraps every write in effect().

import { HttpError, request } from '../http';

export const JEAN_PROVIDER = 'jean';

/** A study design in Jean's shape (src/lib/design/schema.ts there). Only the fields Pivot writes. */
export interface JeanDesign {
  title: string;
  participantTitle?: string;
  hypothesis: string;
  audience: { people: number; country: string; description: string; assumed: boolean };
  screener: { text: string; options: { label: string; qualifies: boolean }[] }[];
  questions: JeanQuestion[];
  lastId: number;
  participation?: { answers: 'any' | 'typed' | 'spoken' | 'camera' };
}

export interface JeanQuestion {
  id: string;
  kind: 'open' | 'single';
  text: string;
  origin: 'assistant';
  options: string[];
  followups: number;
  goal?: string;
}

export interface JeanCredit {
  billingOn: boolean;
  /** US cents the workspace can spend now. */
  availableMinor: number;
  heldMinor: number;
  spentThisMonthMinor: number;
  spendLimitMinor: number | null;
}

export interface JeanStudy {
  id: string;
  title: string;
  status: 'draft' | 'running' | 'finished';
  interviewLink: string | null;
  url: string | null;
}

export interface JeanCheck {
  /** Problems as Jean words them, most serious first. */
  problems: { severity: string; text: string }[];
  stopsLaunch: number;
  shouldFix: number;
  /** Minutes an interview is expected to take. */
  minutes: number | null;
}

export interface JeanEstimate {
  places: number;
  /** What recruiting these people would cost, in US cents. Null when Jean cannot say. */
  priceMinor: number | null;
  basis: string;
}

export interface JeanQuote {
  outcome: string;
  confirmationCode: string | null;
  totalMinor: number;
  fromCreditMinor: number;
  creditCovers: boolean;
  availableMinor: number | null;
}

export interface JeanProgressKind {
  started: number;
  finished: number;
  passed: number;
  held: number;
  inProgress: number;
  screenedOut: number;
}

export interface JeanProgress {
  people: JeanProgressKind;
  synthetic: JeanProgressKind;
}

export interface JeanTheme {
  title: string;
  description: string;
  count: number | null;
  of: number | null;
  quotes: { text: string; interviewId: string | null }[];
}

export interface JeanResults {
  status: 'draft' | 'running' | 'finished';
  /** Whose interviews the themes were written from. Only "people" is real. */
  from: 'people' | 'synthetic' | null;
  themes: JeanTheme[];
  builtAt: string | null;
  counts: { finished: number; passed: number; synthetic: number };
}

/** One answer of one interview (read_interviews, view=data). */
export interface JeanAnswerRow {
  interviewId: string;
  kind: string;
  passed: boolean;
  questionId: string;
  question: string;
  answer: string;
}

export interface JeanClient {
  credit(): Promise<JeanCredit>;
  createFromDesign(design: JeanDesign, idempotencyKey: string): Promise<JeanStudy>;
  getStudy(studyId: string): Promise<JeanStudy>;
  check(studyId: string): Promise<JeanCheck>;
  estimate(studyId: string, places: number): Promise<JeanEstimate>;
  /** Free and cannot be undone: the study takes interviews from then on (through its link, or people recruited). */
  launch(studyId: string, idempotencyKey: string): Promise<{ launched: boolean; interviewLink: string | null; problems: string[] }>;
  /** Recruitment, call one: a quote and a confirmation code. Spends nothing. */
  quoteRecruiting(studyId: string, opts: { places: number }): Promise<JeanQuote>;
  /** Recruitment, call two: SPENDS the quoted credit. Same terms as the quote, plus its code. */
  confirmRecruiting(studyId: string, opts: { places: number; confirmationCode: string }, idempotencyKey: string): Promise<JeanQuote>;
  progress(studyId: string): Promise<JeanProgress>;
  results(studyId: string): Promise<JeanResults>;
  /** Every answer of one kind of respondent, all pages. */
  answers(studyId: string, kind: 'people' | 'synthetic'): Promise<JeanAnswerRow[]>;
}

/** Jean refused for want of credit. Nothing was started or charged. */
export class JeanCreditError extends Error {
  definite = true;
  constructor(
    public priceMinor: number,
    public availableMinor: number,
  ) {
    super(`Jean has too little credit: this costs $${(priceMinor / 100).toFixed(2)} and $${(availableMinor / 100).toFixed(2)} is available. Nothing was started or charged.`);
  }
}

export interface JeanDeps {
  apiKey?: string;
  /** The study app's address, with or without /api/v1. */
  baseUrl?: string;
  timeoutMs?: number;
}

/** "https://app.x.com" or "https://app.x.com/api/v1/" -> "https://app.x.com/api/v1". */
export function apiBase(url: string): string {
  const u = url.trim().replace(/\/+$/, '');
  return /\/api\/v1$/.test(u) ? u : `${u}/api/v1`;
}

/** Why the client cannot be used, or null. Names only; never a value. */
export function jeanConfigProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const missing = ['JEAN_API_KEY', 'JEAN_API_URL'].filter((n) => !env[n]?.trim());
  if (missing.length) return `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set`;
  return null;
}

const int = (v: unknown, fallback = 0): number => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const status = (v: unknown): JeanStudy['status'] => (v === 'running' || v === 'finished' ? v : 'draft');

const shapeStudy = (s: any): JeanStudy => ({
  id: str(s?.id ?? s?.studyId),
  title: str(s?.title),
  status: status(s?.status),
  interviewLink: strOrNull(s?.interviewLink),
  url: strOrNull(s?.url ?? s?.consoleUrl),
});

const shapeQuote = (q: any): JeanQuote => ({
  outcome: str(q?.outcome),
  confirmationCode: strOrNull(q?.confirmationCode),
  totalMinor: int(q?.totalMinor),
  fromCreditMinor: int(q?.fromCreditMinor ?? q?.totalMinor),
  creditCovers: q?.credit?.coversThis !== false,
  availableMinor: q?.credit?.availableMinor == null ? null : int(q.credit.availableMinor),
});

const kindCounts = (k: any): JeanProgressKind => ({
  started: int(k?.started),
  finished: int(k?.finished),
  passed: int(k?.passed),
  held: int(k?.held),
  inProgress: int(k?.inProgress),
  screenedOut: int(k?.screenedOut),
});

/** Jean's word for whose interviews results came from, as real or synthetic. Test scripts (SIM) are neither, so null. */
export function resultsSource(kind: unknown): 'people' | 'synthetic' | null {
  if (kind === 'people') return 'people';
  if (kind === 'synthetic respondents' || kind === 'synthetic respondents and test-script interviews') return 'synthetic';
  return null;
}

const MAX_ANSWER_PAGES = 100;

export function makeJean(deps: JeanDeps = {}): JeanClient {
  function auth() {
    const apiKey = deps.apiKey ?? process.env.JEAN_API_KEY?.trim();
    const baseUrl = deps.baseUrl ?? process.env.JEAN_API_URL?.trim();
    if (!apiKey || !baseUrl) throw new Error(`Jean is not set up: ${jeanConfigProblem({ JEAN_API_KEY: apiKey, JEAN_API_URL: baseUrl }) ?? 'missing settings'}`);
    return { apiKey, base: apiBase(baseUrl) };
  }

  async function call<T = any>(method: 'GET' | 'POST', path: string, opts: { body?: unknown; query?: Record<string, string | number | undefined>; idempotencyKey?: string; label: string }): Promise<T> {
    const { apiKey, base } = auth();
    try {
      return (await request<T>(JEAN_PROVIDER, `${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${apiKey}`, ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey.slice(0, 200) } : {}) },
        body: opts.body,
        query: opts.query,
        // Reads repeat on a 5xx; a write is never repeated here (the ledger decides).
        retries: method === 'GET' ? 2 : 0,
        timeoutMs: deps.timeoutMs ?? 60_000,
        label: opts.label,
      })) as T;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        let p: any = null;
        try {
          p = JSON.parse(e.body ?? '');
        } catch {
          /* not JSON */
        }
        if (p?.code === 'insufficient_credit') throw new JeanCreditError(int(p.priceMinor), int(p.availableMinor));
      }
      if (e instanceof HttpError && e.status >= 400) {
        let detail = (e.body ?? '').slice(0, 300);
        try {
          const p = JSON.parse(e.body ?? '');
          detail = [p.title, p.detail, ...(Array.isArray(p.errors) ? p.errors.slice(0, 3).map((x: any) => `${x.path}: ${x.message}`) : [])].filter(Boolean).join('; ');
        } catch {
          /* not JSON */
        }
        const err = new Error(`Jean ${opts.label} answered ${e.status}: ${detail}`, { cause: e }) as Error & { definite?: boolean; status?: number };
        err.definite = e.definite;
        err.status = e.status;
        throw err;
      }
      throw e;
    }
  }

  return {
    async credit() {
      const c = await call('GET', '/credit', { label: 'GET /credit' });
      return {
        billingOn: c?.billingOn !== false,
        availableMinor: int(c?.availableMinor),
        heldMinor: int(c?.heldMinor),
        spentThisMonthMinor: int(c?.spentThisMonthMinor),
        spendLimitMinor: c?.spendLimitMinor == null ? null : int(c.spendLimitMinor),
      };
    },

    async createFromDesign(design, idempotencyKey) {
      const r = await call('POST', '/studies/from-design', { body: { design }, idempotencyKey, label: 'POST /studies/from-design' });
      const study = shapeStudy(r?.study ?? r);
      if (!study.id) study.id = str(r?.studyId);
      if (!study.id) throw new Error('Jean made a study but did not say its id');
      return study;
    },

    async getStudy(studyId) {
      return shapeStudy(await call('GET', `/studies/${encodeURIComponent(studyId)}`, { label: 'GET /studies/{id}' }));
    },

    async check(studyId) {
      const r = await call('GET', `/studies/${encodeURIComponent(studyId)}/check`, { label: 'GET /studies/{id}/check' });
      const problems = (Array.isArray(r?.problems) ? r.problems : []).map((p: any) => ({
        severity: str(p?.severity),
        text: [str(p?.place), str(p?.problem), str(p?.todo)].filter(Boolean).join(': ') || JSON.stringify(p).slice(0, 300),
      }));
      return {
        problems,
        stopsLaunch: int(r?.counts?.['stops-launch']),
        shouldFix: int(r?.counts?.['should-fix']),
        minutes: r?.length?.minutes == null ? null : Number(r.length.minutes),
      };
    },

    async estimate(studyId, places) {
      const r = await call('GET', `/studies/${encodeURIComponent(studyId)}/estimate`, { query: { source: 'recruited', places }, label: 'GET /studies/{id}/estimate' });
      // options[]: { label: "if Jean recruits" | "if you send the link yourself", places, rewardMinor, lines, totalMinor, fromCreditMinor, notPriced }
      const recruited = (Array.isArray(r?.options) ? r.options : []).find((o: any) => o?.label === 'if Jean recruits');
      const value = recruited?.fromCreditMinor ?? recruited?.totalMinor;
      const notPriced = Array.isArray(recruited?.notPriced) && recruited.notPriced.length ? ` Not priced: ${recruited.notPriced.map(str).join('; ')}.` : '';
      return {
        places: int(recruited?.places ?? r?.estimate?.places, places),
        priceMinor: value == null || !Number.isFinite(Number(value)) ? null : int(value),
        basis: recruited ? `Jean's estimate if Jean recruits ${int(recruited.places, places)} people${recruited.rewardMinor != null ? ` at $${(int(recruited.rewardMinor) / 100).toFixed(2)} each` : ''}.${notPriced}` : str(r?.recruitingNote) || 'Jean gave no recruiting price',
      };
    },

    async launch(studyId, idempotencyKey) {
      const r = await call('POST', `/studies/${encodeURIComponent(studyId)}/launch`, { idempotencyKey, label: 'POST /studies/{id}/launch' });
      return {
        launched: r?.launched === true,
        interviewLink: strOrNull(r?.interviewLink),
        problems: (Array.isArray(r?.problems) ? r.problems : []).map((p: any) => (typeof p === 'string' ? p : str(p?.problem ?? p?.text ?? p?.message) || JSON.stringify(p).slice(0, 200))),
      };
    },

    async quoteRecruiting(studyId, opts) {
      return shapeQuote(await call('POST', `/studies/${encodeURIComponent(studyId)}/recruiting`, { body: { places: opts.places }, label: 'POST /studies/{id}/recruiting (quote)' }));
    },

    async confirmRecruiting(studyId, opts, idempotencyKey) {
      return shapeQuote(
        await call('POST', `/studies/${encodeURIComponent(studyId)}/recruiting`, {
          body: { places: opts.places, confirm: opts.confirmationCode },
          idempotencyKey,
          label: 'POST /studies/{id}/recruiting (confirm)',
        }),
      );
    },

    async progress(studyId) {
      const r = await call('GET', `/studies/${encodeURIComponent(studyId)}/progress`, { label: 'GET /studies/{id}/progress' });
      return { people: kindCounts(r?.byKind?.people), synthetic: kindCounts(r?.byKind?.synthetic) };
    },

    async results(studyId) {
      const r = await call('GET', `/studies/${encodeURIComponent(studyId)}/results`, { label: 'GET /studies/{id}/results' });
      const res = r?.results;
      return {
        status: status(r?.status),
        from: res ? resultsSource(r?.resultsFrom?.kind) : null,
        themes: (Array.isArray(res?.themes) ? res.themes : []).map(
          (t: any): JeanTheme => ({
            title: str(t?.title),
            description: str(t?.description),
            count: t?.count == null ? null : int(t.count),
            of: t?.of == null ? null : int(t.of),
            quotes: (Array.isArray(t?.quotes) ? t.quotes : []).map((q: any) => ({ text: str(q?.text), interviewId: strOrNull(q?.interviewId) })).filter((q: { text: string }) => q.text),
          }),
        ),
        builtAt: strOrNull(res?.builtAt),
        counts: { finished: int(r?.counts?.finished), passed: int(r?.counts?.passed), synthetic: int(r?.counts?.synthetic) },
      };
    },

    async answers(studyId, kind) {
      const out: JeanAnswerRow[] = [];
      let offset: number | null = 0;
      for (let page = 0; offset !== null && page < MAX_ANSWER_PAGES; page++) {
        const r: any = await call('GET', `/studies/${encodeURIComponent(studyId)}/interviews`, { query: { view: 'data', kind, offset }, label: 'GET /studies/{id}/interviews' });
        // Jean falls back to another kind when none of the asked kind exists; never take rows of a kind not asked for.
        if (r?.dataKind && r.dataKind !== kind) break;
        for (const row of Array.isArray(r?.rows) ? r.rows : []) {
          if (!row?.interviewId || !row?.questionId) continue;
          out.push({ interviewId: str(row.interviewId), kind: str(row.kind) || kind, passed: row.passed !== false, questionId: str(row.questionId), question: str(row.question), answer: str(row.answer) });
        }
        offset = r?.nextOffset == null ? null : int(r.nextOffset);
      }
      return out;
    },
  };
}

export const jean = makeJean();
