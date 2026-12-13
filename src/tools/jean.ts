// Jean: research studies with real people. An AI interviewer talks with each person who passes a screener, and Jean codes
// what they said into themes with exact quotes. The REST API is /api/v1 on JEAN_API_URL with a workspace key (jean_sk_...)
// as a bearer token; errors are application/problem+json. Creating, checking and launching are free; pilots and synthetic
// runs are charged from credit when billing is on; recruiting spends credit and takes two calls: a quote with a confirmation
// code (30 minutes, tied to the exact terms), and the confirmation that spends. Reads are not written to the effects
// ledger; src/market/studies.ts wraps every write in effect().

import { HttpError, request } from '../core/http';
import { arr } from './shared';

export const JEAN_PROVIDER = 'jean';
/** Public hosted Jean API base URL; override with JEAN_API_URL for staging or self-hosted. */
export const JEAN_DEFAULT_API_URL = 'https://app.jeantechnologies.com';

/** A study design in Jean's shape (src/lib/design/schema.ts there). Only the fields Company in a Box writes. */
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

export interface JeanQuestion { id: string; kind: 'open' | 'single'; text: string; origin: 'assistant'; options: string[]; followups: number; goal?: string }
/** Amounts here and below in US cents ("Minor"). */
export interface JeanCredit { billingOn: boolean; availableMinor: number; heldMinor: number; spentThisMonthMinor: number; spendLimitMinor: number | null }
export type JeanStatus = 'draft' | 'running' | 'finished';
export interface JeanStudy { id: string; title: string; status: JeanStatus; interviewLink: string | null; url: string | null }
/** Problems as Jean words them, most serious first; minutes an interview is expected to take. */
export interface JeanCheck { problems: { severity: string; text: string }[]; stopsLaunch: number; shouldFix: number; minutes: number | null }
/** What recruiting these people would cost; null when Jean cannot say. */
export interface JeanEstimate { places: number; priceMinor: number | null; basis: string }
export interface JeanQuote { outcome: string; confirmationCode: string | null; totalMinor: number; fromCreditMinor: number; creditCovers: boolean; availableMinor: number | null }
const PROGRESS_KEYS = ['started', 'finished', 'passed', 'held', 'inProgress', 'screenedOut'] as const;
export type JeanProgressKind = Record<(typeof PROGRESS_KEYS)[number], number>;
export interface JeanProgress { people: JeanProgressKind; synthetic: JeanProgressKind }
export interface JeanTheme { title: string; description: string; count: number | null; of: number | null; quotes: { text: string; interviewId: string | null }[] }
export interface JeanResults {
  status: JeanStatus;
  /** Whose interviews the themes were written from. Only "people" is real. */
  from: 'people' | 'synthetic' | null;
  themes: JeanTheme[];
  builtAt: string | null;
  counts: { finished: number; passed: number; synthetic: number };
}
/** One answer of one interview (read_interviews, view=data). */
export interface JeanAnswerRow { interviewId: string; kind: string; passed: boolean; questionId: string; question: string; answer: string }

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
  if (!env.JEAN_API_KEY?.trim()) return 'JEAN_API_KEY is not set';
  return null;
}

const int = (v: unknown, fallback = 0): number => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback);
const intOrNull = (v: unknown): number | null => (v == null ? null : int(v));
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const status = (v: unknown): JeanStatus => (v === 'running' || v === 'finished' ? v : 'draft');
const parse = (s: string | undefined): any => {
  try {
    return JSON.parse(s ?? '');
  } catch {
    return null;
  }
};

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
  availableMinor: intOrNull(q?.credit?.availableMinor),
});

const kindCounts = (k: any) => Object.fromEntries(PROGRESS_KEYS.map((key) => [key, int(k?.[key])])) as JeanProgressKind;

/** Jean's word for whose interviews results came from, as real or synthetic. Test scripts (SIM) are neither, so null. */
export function resultsSource(kind: unknown): 'people' | 'synthetic' | null {
  if (kind === 'people') return 'people';
  return kind === 'synthetic respondents' || kind === 'synthetic respondents and test-script interviews' ? 'synthetic' : null;
}

const MAX_ANSWER_PAGES = 100;

export function makeJean(deps: JeanDeps = {}): JeanClient {
  async function call(method: 'GET' | 'POST', path: string, label: string, opts: { body?: unknown; query?: Record<string, string | number | undefined>; idempotencyKey?: string } = {}): Promise<any> {
    const apiKey = deps.apiKey ?? process.env.JEAN_API_KEY?.trim();
    const baseUrl = deps.baseUrl ?? (process.env.JEAN_API_URL?.trim() || JEAN_DEFAULT_API_URL);
    if (!apiKey) throw new Error(`Jean is not set up: ${jeanConfigProblem({ JEAN_API_KEY: apiKey, JEAN_API_URL: baseUrl }) ?? 'missing settings'}`);
    try {
      return await request(JEAN_PROVIDER, `${apiBase(baseUrl)}${path}`, {
        method,
        headers: { authorization: `Bearer ${apiKey}`, ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey.slice(0, 200) } : {}) },
        body: opts.body,
        query: opts.query,
        // Reads repeat on a 5xx; a write is never repeated here (the ledger decides).
        retries: method === 'GET' ? 2 : 0,
        timeoutMs: deps.timeoutMs ?? 60_000,
        label,
      });
    } catch (e) {
      if (!(e instanceof HttpError) || e.status < 400) throw e;
      const p = parse(e.body);
      if (e.status === 409 && p?.code === 'insufficient_credit') throw new JeanCreditError(int(p.priceMinor), int(p.availableMinor));
      const detail = p ? [p.title, p.detail, ...arr(p.errors).slice(0, 3).map((x: any) => `${x.path}: ${x.message}`)].filter(Boolean).join('; ') : (e.body ?? '').slice(0, 300);
      throw Object.assign(new Error(`Jean ${label} answered ${e.status}: ${detail}`, { cause: e }), { definite: e.definite, status: e.status });
    }
  }
  /** A read of one study's resource: GET /studies/{id}/<rest>. */
  const study = (id: string, rest = '', query?: Record<string, string | number | undefined>) =>
    call('GET', `/studies/${encodeURIComponent(id)}${rest && `/${rest}`}`, `GET /studies/{id}${rest && `/${rest}`}`, { query });
  const recruiting = (id: string, body: unknown, label: string, idempotencyKey?: string) =>
    call('POST', `/studies/${encodeURIComponent(id)}/recruiting`, `POST /studies/{id}/recruiting (${label})`, { body, idempotencyKey });

  return {
    async credit() {
      const c = await call('GET', '/credit', 'GET /credit');
      return {
        billingOn: c?.billingOn !== false,
        availableMinor: int(c?.availableMinor),
        heldMinor: int(c?.heldMinor),
        spentThisMonthMinor: int(c?.spentThisMonthMinor),
        spendLimitMinor: intOrNull(c?.spendLimitMinor),
      };
    },

    async createFromDesign(design, idempotencyKey) {
      const r = await call('POST', '/studies/from-design', 'POST /studies/from-design', { body: { design }, idempotencyKey });
      const s = shapeStudy(r?.study ?? r);
      s.id ||= str(r?.studyId);
      if (!s.id) throw new Error('Jean made a study but did not say its id');
      return s;
    },

    getStudy: async (studyId) => shapeStudy(await study(studyId)),

    async check(studyId) {
      const r = await study(studyId, 'check');
      return {
        problems: arr(r?.problems).map((p) => ({
          severity: str(p?.severity),
          text: [str(p?.place), str(p?.problem), str(p?.todo)].filter(Boolean).join(': ') || JSON.stringify(p).slice(0, 300),
        })),
        stopsLaunch: int(r?.counts?.['stops-launch']),
        shouldFix: int(r?.counts?.['should-fix']),
        minutes: r?.length?.minutes == null ? null : Number(r.length.minutes),
      };
    },

    async estimate(studyId, places) {
      const r = await study(studyId, 'estimate', { source: 'recruited', places });
      // options[]: { label: "if Jean recruits" | "if you send the link yourself", places, rewardMinor, totalMinor, fromCreditMinor, notPriced }
      const o = arr(r?.options).find((x) => x?.label === 'if Jean recruits');
      const value = o?.fromCreditMinor ?? o?.totalMinor;
      const notPriced = arr(o?.notPriced).length ? ` Not priced: ${o.notPriced.map(str).join('; ')}.` : '';
      const each = o?.rewardMinor != null ? ` at $${(int(o.rewardMinor) / 100).toFixed(2)} each` : '';
      return {
        places: int(o?.places ?? r?.estimate?.places, places),
        priceMinor: value == null || !Number.isFinite(Number(value)) ? null : int(value),
        basis: o ? `Jean's estimate if Jean recruits ${int(o.places, places)} people${each}.${notPriced}` : str(r?.recruitingNote) || 'Jean gave no recruiting price',
      };
    },

    async launch(studyId, idempotencyKey) {
      const r = await call('POST', `/studies/${encodeURIComponent(studyId)}/launch`, 'POST /studies/{id}/launch', { idempotencyKey });
      return {
        launched: r?.launched === true,
        interviewLink: strOrNull(r?.interviewLink),
        problems: arr(r?.problems).map((p) => (typeof p === 'string' ? p : str(p?.problem ?? p?.text ?? p?.message) || JSON.stringify(p).slice(0, 200))),
      };
    },

    quoteRecruiting: async (studyId, opts) => shapeQuote(await recruiting(studyId, { places: opts.places }, 'quote')),
    confirmRecruiting: async (studyId, opts, idempotencyKey) =>
      shapeQuote(await recruiting(studyId, { places: opts.places, confirm: opts.confirmationCode }, 'confirm', idempotencyKey)),

    async progress(studyId) {
      const r = await study(studyId, 'progress');
      return { people: kindCounts(r?.byKind?.people), synthetic: kindCounts(r?.byKind?.synthetic) };
    },

    async results(studyId) {
      const r = await study(studyId, 'results');
      const res = r?.results;
      return {
        status: status(r?.status),
        from: res ? resultsSource(r?.resultsFrom?.kind) : null,
        themes: arr(res?.themes).map(
          (t): JeanTheme => ({
            title: str(t?.title),
            description: str(t?.description),
            count: intOrNull(t?.count),
            of: intOrNull(t?.of),
            quotes: arr(t?.quotes)
              .map((q) => ({ text: str(q?.text), interviewId: strOrNull(q?.interviewId) }))
              .filter((q) => q.text),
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
        const r = await study(studyId, 'interviews', { view: 'data', kind, offset });
        // Jean falls back to another kind when none of the asked kind exists; never take rows of a kind not asked for.
        if (r?.dataKind && r.dataKind !== kind) break;
        for (const row of arr(r?.rows)) {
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
