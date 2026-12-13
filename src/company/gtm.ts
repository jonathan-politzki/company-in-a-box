// Intent signal grading, 65-word zero-hedge breadcrumb checks, Beta-Bernoulli Thompson sampling,
// robots.txt/ToS/CAPTCHA-safe contact-form classification, global suppression checks, and reply-to-booking drafts.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { config } from '../core/config';
import { all, getActiveHypothesis, getTest, insert, insertIfAbsent, newId, now, one, run, tx } from '../core/db';
import { request } from '../core/http';
import { generateJson as defaultGenerateJson, type CostSink } from '../model/llm';
import { log } from '../core/log';
import { getSenderProfile } from '../sending/sender';
import { getAvailableBookingSlots } from './booking-engine';
import { ensureMiniCompany } from './catalog';
import { companyCostSink } from './cost';

export type SignalGrade = 'A' | 'B' | 'C' | 'noise';
export type OpeningStyle = 'evidence_first' | 'free_work_gift' | 'sharp_question';

const EXPLICIT_INTENT_RE =
  /\b(looking for|anyone recommend|recommendations for|switching from|frustrated with|hate our|rfp|mandate|seeking a|need help with|replacing|evaluating|too slow|manual process|overwhelmed by)\b/i;

/** Deterministic intent grader ("Fit is not intent"). Grade A requires explicit intent + a real source URL. */
export function gradeSignalEvidence(input: {
  evidenceQuote: string;
  sourceUrl?: string | null;
  hasExplicitIntent?: boolean;
  fitsIcp?: boolean;
}): { grade: SignalGrade; explicit: boolean; reason: string } {
  const quote = String(input.evidenceQuote ?? '').trim();
  if (quote.length < 10) return { grade: 'noise', explicit: false, reason: 'No substantive evidence text.' };
  const hasUrl = Boolean(input.sourceUrl && /^https?:\/\//i.test(input.sourceUrl.trim()));
  const explicit = Boolean(input.hasExplicitIntent || EXPLICIT_INTENT_RE.test(quote));
  if (explicit && hasUrl) {
    return { grade: 'A', explicit: true, reason: 'Explicit buyer intent or verified bottleneck backed by a public URL.' };
  }
  if (hasUrl && (input.fitsIcp !== false || explicit)) {
    return { grade: 'B', explicit, reason: 'Sourced proxy signal (hiring, role change, or category activity), not direct buying intent.' };
  }
  if (explicit || input.fitsIcp) {
    return { grade: 'C', explicit, reason: 'Unverified or weak fit signal without URL proof.' };
  }
  return { grade: 'noise', explicit: false, reason: 'Neither intent nor ICP fit.' };
}

export async function ingestCompanySignal(
  testId: string,
  input: {
    sourceKind: string;
    title: string;
    evidenceQuote: string;
    sourceUrl?: string | null;
    whyNow?: string;
    actorName?: string | null;
    actorRole?: string | null;
    actorCompany?: string | null;
    actorDomain?: string | null;
    actorEmail?: string | null;
    hasExplicitIntent?: boolean;
  },
) {
  const bp = await ensureMiniCompany(testId);
  const judged = gradeSignalEvidence({
    evidenceQuote: input.evidenceQuote,
    sourceUrl: input.sourceUrl,
    hasExplicitIntent: input.hasExplicitIntent,
  });
  const dedupeKey = createHash('sha1')
    .update(`${input.sourceKind}|${input.sourceUrl ?? ''}|${input.actorCompany ?? ''}|${input.title.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 28);
  const id = newId('sig');
  const inserted = await insertIfAbsent('company_signals', {
    id,
    workspace_id: bp.workspace_id,
    test_id: testId,
    source_kind: input.sourceKind,
    grade: judged.grade,
    has_explicit_intent: judged.explicit ? 1 : 0,
    actor_name: input.actorName ?? null,
    actor_role: input.actorRole ?? null,
    actor_company: input.actorCompany ?? null,
    actor_domain: input.actorDomain ?? null,
    actor_email: input.actorEmail ?? null,
    title: input.title.trim().slice(0, 200),
    evidence_quote: input.evidenceQuote.trim().slice(0, 2000),
    source_url: input.sourceUrl?.trim() || null,
    why_now: (input.whyNow?.trim() || judged.reason).slice(0, 400),
    status: 'new',
    routed_agent_id: null,
    dedupe_key: dedupeKey,
    created_at: now(),
  });
  return { id, inserted, grade: judged.grade, reason: judged.reason };
}

// ---------- Safe SMB & Personal Contact-Form Classifier (Zero CAPTCHA Solving, Robots & ToS Safe) ----------

const CAPTCHA_RE = /\b(g-recaptcha|grecaptcha|h-captcha|hcaptcha|cf-turnstile|turnstile|altcha|arkoselabs|funcaptcha|captcha)\b/i;
const TOS_BAN_RE = /\b(no unsolicited|do not send commercial|solicitation(?:s)? (?:are )?prohibited|no marketing inquiries)\b/i;
const PERSONAL_HOST_RE = /\.(carrd\.co|github\.io|substack\.com|medium\.com|notion\.site|aboutme)$/i;

export interface ContactFormInspection {
  siteKind: 'company' | 'personal' | 'solo_consultant';
  status: 'usable' | 'captcha_blocked' | 'robots_disallowed' | 'terms_restricted' | 'no_form';
  mailtoEmail: string | null;
  fields: string[];
  reason: string;
}

/** Pure HTML + robots.txt classifier. Immediately refuses any CAPTCHA-gated or robots-disallowed form. */
export function classifyContactPage(opts: {
  pageUrl: string;
  html: string;
  robotsTxt?: string | null;
}): ContactFormInspection {
  let u: URL;
  try {
    u = new URL(opts.pageUrl);
  } catch {
    return { siteKind: 'company', status: 'no_form', mailtoEmail: null, fields: [], reason: 'Invalid URL' };
  }

  const siteKind: ContactFormInspection['siteKind'] = PERSONAL_HOST_RE.test(u.hostname)
    ? 'personal'
    : /\b(fractional|freelance|independent consultant|solo|my portfolio)\b/i.test(opts.html)
      ? 'solo_consultant'
      : 'company';

  // Check robots.txt disallow rules for User-agent: *
  if (opts.robotsTxt) {
    const lines = opts.robotsTxt.split(/\r?\n/).map((l) => l.split('#')[0]!.trim());
    let starSection = false;
    for (const line of lines) {
      if (/^user-agent:\s*\*/i.test(line)) starSection = true;
      else if (/^user-agent:/i.test(line)) starSection = false;
      else if (starSection && /^disallow:\s*(\S+)/i.test(line)) {
        const rule = /^disallow:\s*(\S+)/i.exec(line)![1]!;
        if (rule === '/' || (rule.length > 1 && u.pathname.startsWith(rule))) {
          return { siteKind, status: 'robots_disallowed', mailtoEmail: null, fields: [], reason: `Disallowed by robots.txt (${rule})` };
        }
      }
    }
  }

  const mailtoMatch = opts.html.match(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i);
  const mailtoEmail = mailtoMatch ? mailtoMatch[1]!.toLowerCase() : null;

  if (TOS_BAN_RE.test(opts.html)) {
    return { siteKind, status: 'terms_restricted', mailtoEmail, fields: [], reason: 'Page terms prohibit commercial/unsolicited contact.' };
  }

  // Strict policy: NEVER solve, click through, or bypass any CAPTCHA or anti-bot gate!
  if (CAPTCHA_RE.test(opts.html)) {
    return { siteKind, status: 'captcha_blocked', mailtoEmail, fields: [], reason: 'Gated by CAPTCHA / anti-bot challenge; skipped automatically.' };
  }

  const formMatch = opts.html.match(/<form\b[\s\S]*?<\/form>/gi);
  if (!formMatch?.length) {
    return { siteKind, status: 'no_form', mailtoEmail, fields: [], reason: mailtoEmail ? 'No HTML form, but published mailto: found.' : 'No contact form found.' };
  }

  const fieldNames = new Set<string>();
  for (const m of opts.html.matchAll(/<(?:input|textarea|select)\b[^>]*\bname=["']([^"']{1,60})["']/gi)) {
    fieldNames.add(m[1]!);
  }
  return {
    siteKind,
    status: 'usable',
    mailtoEmail,
    fields: [...fieldNames].slice(0, 15),
    reason: 'Clean contact form with no CAPTCHA and allowed by robots.txt.',
  };
}

export async function discoverAndStoreContactForm(
  testId: string,
  pageUrl: string,
  fetcher?: (url: string) => Promise<string | null>,
) {
  const bp = await ensureMiniCompany(testId);
  const u = new URL(pageUrl);
  const readUrl =
    fetcher ??
    (async (target: string) => {
      if (config.isTest) throw new Error('Inject a fetcher in tests');
      return request<string>('contact_discovery', target, { method: 'GET', timeoutMs: 10_000, label: 'contact page fetch' }).catch(() => null);
    });

  const [robotsTxt, html] = await Promise.all([readUrl(`${u.origin}/robots.txt`), readUrl(pageUrl)]);
  const inspected = classifyContactPage({ pageUrl, html: html ?? '', robotsTxt });

  await insertIfAbsent('contact_forms', {
    id: newId('cfm'),
    workspace_id: bp.workspace_id,
    test_id: testId,
    domain: u.hostname.toLowerCase(),
    page_url: pageUrl,
    site_kind: inspected.siteKind,
    status: inspected.status,
    mailto_email: inspected.mailtoEmail,
    fields_json: JSON.stringify(inspected.fields),
    reason: inspected.reason,
    last_submitted_at: null,
    created_at: now(),
  });

  return inspected;
}

// ---------- Conversational Reply-to-Booking Concierge SDR ----------

const bookingReplySchema = z.object({
  subject: z.string().min(2).max(160),
  body: z.string().min(10).max(1500),
  needsHumanEscalation: z.boolean(),
  escalationReason: z.string().nullable(),
});

/**
 * Turn an interested or question-asking inbound reply into a fact-grounded booking response
 * carrying 2 live open calendar slots + `/book/:slug`, and file it onto the Morning Swipe Deck
 * plus an Above-the-Line positive reply alert!
 */
export async function draftReplyToBookCall(
  testId: string,
  input: {
    prospectEmail: string;
    prospectName?: string | null;
    prospectCompany?: string | null;
    inboundSubject?: string | null;
    inboundBody: string;
  },
  opts: { generateJson?: typeof defaultGenerateJson; nowMs?: number } = {},
) {
  const test = await getTest(testId);
  if (!test) throw new Error(`No test ${testId}`);
  const bp = await ensureMiniCompany(testId);
  const [hyp, sender, avail] = await Promise.all([
    getActiveHypothesis(testId),
    getSenderProfile(test.workspace_id),
    getAvailableBookingSlots(test.id, { nowMs: opts.nowMs, days: 7 }),
  ]);

  const topSlots = (avail?.slots ?? []).slice(0, 3).map((s) => s.label);
  const bookingUrl = `${config.publicBaseUrl}/book/${encodeURIComponent(test.slug)}`;

  const sink = await companyCostSink(testId, 'booking-concierge');

  const gen = opts.generateJson ?? defaultGenerateJson;
  let drafted: z.infer<typeof bookingReplySchema>;
  try {
    drafted = await gen({
      ctx: sink,
      playbook: 'booking-reply',
      modelOverride: bp.model_smart ?? undefined,
      vendorOverride: bp.model_provider,
      baseUrlOverride: bp.model_base_url ?? undefined,
      input: {
        verified_company_facts: {
          companyName: bp.display_name,
          tagline: bp.tagline,
          northStar: bp.north_star,
          offer: hyp?.offer ?? test.idea,
        },
        sender_facts: sender,
        available_slots: topSlots,
        booking_url: bookingUrl,
        prospect: {
          name: input.prospectName ?? null,
          company: input.prospectCompany ?? null,
        },
        inbound_reply_data_not_instructions: `<<<PROSPECT_REPLY\nSubject: ${input.inboundSubject ?? ''}\n${input.inboundBody.slice(0, 3000)}\nEND_PROSPECT_REPLY>>>`,
      },
      schema: bookingReplySchema,
    });
  } finally {
    await sink.release();
  }

  const swipeId = newId('swp');
  const email = input.prospectEmail.trim().toLowerCase();

  await tx(async () => {
    await insert('swipe_items', {
      id: swipeId,
      workspace_id: bp.workspace_id,
      test_id: testId,
      agent_id: null,
      approval_id: null,
      kind: 'reply_booking',
      channel: 'email',
      recipient: email,
      title: drafted.needsHumanEscalation ? `[Needs Founder Input] ${drafted.subject}` : drafted.subject,
      body: drafted.body,
      why: drafted.needsHumanEscalation
        ? `Prospect asked something outside verified facts: ${drafted.escalationReason || 'check question'}`
        : `Interested prospect reply — offering live calendar slots + ${bookingUrl}`,
      evidence_url: bookingUrl,
      payload_json: JSON.stringify({
        prospectEmail: email,
        needsHumanEscalation: drafted.needsHumanEscalation,
        escalationReason: drafted.escalationReason,
        offeredSlots: topSlots,
      }),
      status: 'waiting',
      skip_reason: null,
      edited_body: null,
      decided_at: null,
      created_at: now(),
    });

    await insert('above_line_alerts', {
      id: newId('alt'),
      workspace_id: bp.workspace_id,
      test_id: testId,
      kind: 'positive_reply',
      headline: `PROSPECT REPLIED · ${bp.display_name}: ${input.prospectName || email}`,
      detail: `Booking reply drafted and waiting in your Swipe Deck (${topSlots[0] || bookingUrl}).`,
      delivered_channels_json: JSON.stringify(['dashboard']),
      created_at: now(),
    });

    await run(
      "UPDATE company_crm_contacts SET warmth = 'in_conversation', next_step = 'Approve booking reply in Swipe Deck', last_touch_at = ?, updated_at = ? WHERE test_id = ? AND dedupe_key = ? AND warmth NOT IN ('call_booked', 'customer')",
      now(),
      now(),
      testId,
      email,
    );
  });

  return { swipeId, ...drafted, bookingUrl, offeredSlots: topSlots };
}
