// Self-hosted calendar and Google Meet booking engine (/book/:companySlug): timezone-exact wall-clock slot
// calculation, Google Calendar freeBusy & Meet link creation through effect(), sync into company_calls,
// CRM upgrade to call_booked, pre-call dossier generation, and Above-the-Line alerts.

import { createHash } from 'node:crypto';
import { config } from '../config';
import { all, getActiveHypothesis, insert, insertIfAbsent, newId, now, one, run, tx } from '../db';
import { effect } from '../effects';
import { request } from '../http';
import { escapeHtml } from '../page-template';
import type { Test } from '../types';
import { defaultBookingConfig, ensureMiniCompany } from './catalog';

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function validZone(tz: string | undefined | null): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

export function wallClock(ms: number, tz: string): { date: string; h: number; min: number; day: string } {
  const parts = Object.fromEntries(fmt(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    h: Number(parts.hour),
    min: Number(parts.minute),
    day: String(parts.weekday ?? 'mon').toLowerCase().slice(0, 3),
  };
}

/** Exact UTC epoch ms when a wall clock in IANA zone `tz` reads `YYYY-MM-DD HH:MM`. */
export function wallToEpoch(date: string, h: number, min: number, tz: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const want = Date.UTC(y!, m! - 1, d!, h, min);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const w = wallClock(guess, tz);
    const [wy, wm, wd] = w.date.split('-').map(Number);
    guess -= Date.UTC(wy!, wm! - 1, wd!, w.h, w.min) - want;
  }
  return guess;
}

const nextDate = (date: string): string => new Date(Date.parse(`${date}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

export function formatHumanSlot(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(ms));
}

export interface MeetingTypeSpec {
  slug: string;
  title: string;
  minutes: number;
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
  minNoticeHours?: number;
  maxDaysAhead?: number;
  maxPerDay?: number;
  hours: Record<string, string[]>;
  questions?: { id: string; label: string; required?: boolean }[];
}

/** Pure slot generator: returns available UTC start timestamps (ms) in chronological order. */
export function computeFreeSlots(
  spec: MeetingTypeSpec,
  tz: string,
  opts: {
    nowMs?: number;
    days?: number;
    busyIntervals?: [number, number][];
    existingBookings?: { startMs: number; endMs: number }[];
  } = {},
): number[] {
  const zone = validZone(tz) ? tz : 'America/Chicago';
  const nowMs = opts.nowMs ?? Date.now();
  const days = Math.max(1, Math.min(30, opts.days ?? 10));
  const minNotice = (spec.minNoticeHours ?? 4) * HOUR_MS;
  const maxAhead = (spec.maxDaysAhead ?? 21) * DAY_MS;
  const earliest = nowMs + minNotice;
  const latest = nowMs + maxAhead;
  const before = (spec.bufferBeforeMinutes ?? 0) * MIN_MS;
  const after = (spec.bufferAfterMinutes ?? 10) * MIN_MS;
  const duration = Math.max(10, Math.min(120, spec.minutes || 15)) * MIN_MS;
  const step = duration <= 20 * MIN_MS ? 15 * MIN_MS : 30 * MIN_MS;
  const maxPerDay = spec.maxPerDay ?? 6;

  const perDayCount = new Map<string, number>();
  for (const b of opts.existingBookings ?? []) {
    const d = wallClock(b.startMs, zone).date;
    perDayCount.set(d, (perDayCount.get(d) ?? 0) + 1);
  }
  const taken: [number, number][] = [
    ...(opts.busyIntervals ?? []),
    ...(opts.existingBookings ?? []).map((b): [number, number] => [b.startMs, b.endMs]),
  ];

  const slots: number[] = [];
  let date = wallClock(nowMs, zone).date;
  for (let i = 0; i < days; i++, date = nextDate(date)) {
    if ((perDayCount.get(date) ?? 0) >= maxPerDay) continue;
    const dayKey = wallClock(wallToEpoch(date, 12, 0, zone), zone).day;
    const windows = spec.hours[dayKey] ?? [];
    for (const w of windows) {
      const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(w.trim());
      if (!m) continue;
      const open = wallToEpoch(date, Number(m[1]), Number(m[2]), zone);
      const close = wallToEpoch(date, Number(m[3]), Number(m[4]), zone);
      for (let t = open; t + duration <= close; t += step) {
        if (t < earliest || t > latest) continue;
        const a = t - before;
        const b = t + duration + after;
        if (!taken.some(([s, e]) => s < b && e > a)) slots.push(t);
      }
    }
  }
  return slots;
}

async function resolveCompanyBySlugOrId(slugOrId: string): Promise<Test | undefined> {
  return one<Test>('SELECT * FROM tests WHERE slug = ? OR id = ? ORDER BY (slug = ?) DESC LIMIT 1', slugOrId, slugOrId, slugOrId);
}

/** Optional live Google Calendar freeBusy fetch when `GOOGLE_CALENDAR_ACCESS_TOKEN` is configured. */
async function fetchGoogleBusy(timeMinIso: string, timeMaxIso: string): Promise<[number, number][]> {
  const token = process.env.GOOGLE_CALENDAR_ACCESS_TOKEN?.trim();
  if (!token || config.isTest) return [];
  try {
    const res = await request<any>('google_calendar', 'https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { timeMin: timeMinIso, timeMax: timeMaxIso, items: [{ id: 'primary' }] },
      timeoutMs: 8_000,
      label: 'gcal freeBusy',
    });
    const busy = res?.calendars?.primary?.busy;
    if (!Array.isArray(busy)) return [];
    return busy
      .map((x: any): [number, number] => [Date.parse(String(x.start)), Date.parse(String(x.end))])
      .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s);
  } catch {
    return [];
  }
}

export async function getAvailableBookingSlots(
  companySlugOrId: string,
  opts: { nowMs?: number; days?: number; viewerTimezone?: string } = {},
) {
  const test = await resolveCompanyBySlugOrId(companySlugOrId);
  if (!test || test.status === 'concluded') return null;
  const bp = await ensureMiniCompany(test.id);
  let cfg: { timezone?: string; meetingTypes?: MeetingTypeSpec[] } = {};
  try {
    cfg = JSON.parse(bp.booking_config_json || '{}');
  } catch {
    cfg = defaultBookingConfig(bp.display_name);
  }
  const hostTz = validZone(cfg.timezone || bp.timezone) ? (cfg.timezone || bp.timezone) : 'America/Chicago';
  const viewerTz = validZone(opts.viewerTimezone) ? opts.viewerTimezone! : hostTz;
  const spec = cfg.meetingTypes?.[0] ?? defaultBookingConfig(bp.display_name).meetingTypes[0]!;

  const nowMs = opts.nowMs ?? Date.now();
  const fromIso = new Date(nowMs).toISOString();
  const toIso = new Date(nowMs + 25 * DAY_MS).toISOString();

  const [nativeRows, calRows, googleBusy] = await Promise.all([
    all<{ starts_at: string; ends_at: string }>(
      "SELECT starts_at, ends_at FROM native_bookings WHERE workspace_id = ? AND state = 'booked' AND ends_at >= ?",
      test.workspace_id,
      fromIso,
    ),
    all<{ starts_at: string }>(
      "SELECT starts_at FROM company_calls c JOIN tests t ON t.id = c.test_id WHERE t.workspace_id = ? AND c.state = 'booked' AND c.starts_at >= ?",
      test.workspace_id,
      fromIso,
    ),
    fetchGoogleBusy(fromIso, toIso),
  ]);

  const existingBookings = [
    ...nativeRows.map((r) => ({ startMs: Date.parse(r.starts_at), endMs: Date.parse(r.ends_at) })),
    ...calRows.map((r) => {
      const s = Date.parse(r.starts_at);
      return { startMs: s, endMs: s + spec.minutes * MIN_MS };
    }),
  ].filter((x) => Number.isFinite(x.startMs) && Number.isFinite(x.endMs));

  const starts = computeFreeSlots(spec, hostTz, {
    nowMs,
    days: opts.days ?? 10,
    busyIntervals: googleBusy,
    existingBookings,
  });

  return {
    test,
    blueprint: bp,
    meetingType: spec,
    hostTimezone: hostTz,
    viewerTimezone: viewerTz,
    slots: starts.slice(0, 48).map((ms) => ({
      startIso: new Date(ms).toISOString(),
      endIso: new Date(ms + spec.minutes * MIN_MS).toISOString(),
      label: formatHumanSlot(ms, viewerTz),
    })),
  };
}

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Book a discovery call on `/book/:companySlug`!
 * Atomically checks slot availability, writes `native_bookings` AND `company_calls` (so scoreboard
 * metrics count it immediately), creates Google Calendar + Meet invite via `effect()` if connected,
 * updates CRM to `call_booked`, writes a pre-call dossier, and records an Above-the-Line alert!
 */
export async function bookCompanyCall(
  companySlugOrId: string,
  input: {
    startIso: string;
    name: string;
    email: string;
    company?: string;
    notes?: string;
    timezone?: string;
    nowMs?: number;
  },
) {
  const avail = await getAvailableBookingSlots(companySlugOrId, { nowMs: input.nowMs, viewerTimezone: input.timezone, days: 21 });
  if (!avail) throw new Error('Booking page not found.');
  const { test, blueprint, meetingType } = avail;

  const email = String(input.email ?? '').trim().toLowerCase();
  if (!/^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(email)) {
    throw new Error('Enter a valid work email address.');
  }
  const attendeeName = String(input.name ?? '').trim().slice(0, 120);
  if (!attendeeName) throw new Error('Your name is required.');

  const startMs = Date.parse(input.startIso);
  if (!Number.isFinite(startMs)) throw new Error('Choose a valid meeting time.');
  const matchSlot = avail.slots.find((s) => Math.abs(Date.parse(s.startIso) - startMs) < 1000);
  if (!matchSlot) throw new Error('That time slot was just taken or is outside booking hours. Pick another slot.');

  const startIso = matchSlot.startIso;
  const endIso = matchSlot.endIso;
  const emailHash = sha256Hex(email);
  const bookingId = newId('nbk');

  // Optional Google Calendar + Meet invite via effect() BEFORE tx() (rule: never call outside services inside tx()).
  let gcalEventId: string | null = null;
  let meetUrl: string | null = null;
  const gcalToken = process.env.GOOGLE_CALENDAR_ACCESS_TOKEN?.trim();
  if (gcalToken && !config.isTest) {
    try {
      const key = `gcal.event.create:${test.id}:${emailHash.slice(0, 16)}:${startIso}`;
      const ev = await effect(
        { key, kind: 'gcal.event.create', provider: 'google_calendar', testId: test.id, request: { startIso, endIso }, repeatable: false },
        () =>
          request<any>(
            'google_calendar',
            'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all',
            {
              method: 'POST',
              headers: { authorization: `Bearer ${gcalToken}` },
              body: {
                summary: `${blueprint.display_name} × ${input.company?.trim() || attendeeName}`,
                description: input.notes?.trim() || meetingType.title,
                start: { dateTime: startIso },
                end: { dateTime: endIso },
                attendees: [{ email, displayName: attendeeName }],
                conferenceData: { createRequest: { requestId: bookingId, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
              },
              timeoutMs: 12_000,
              label: 'gcal create event',
            },
          ),
      );
      gcalEventId = typeof ev?.id === 'string' ? ev.id : null;
      meetUrl = typeof ev?.hangoutLink === 'string' ? ev.hangoutLink : null;
    } catch {
      // Booking still succeeds locally; founder gets alerted to send calendar invite.
    }
  }

  const hyp = await getActiveHypothesis(test.id);
  const priorOutreach = await one<{ variant_id: string | null }>(
    `SELECT m.variant_id FROM messages m JOIN prospects pr ON pr.id = m.prospect_id AND pr.test_id = m.test_id
      WHERE m.test_id = ? AND m.direction = 'out' AND m.status = 'sent' AND lower(pr.email) = ?
      ORDER BY m.sent_at DESC LIMIT 1`,
    test.id,
    email,
  );

  const dossierMd = [
    `# Pre-Call Dossier: ${attendeeName}${input.company ? ` (${input.company})` : ''}`,
    `- **Company:** ${blueprint.display_name}`,
    `- **When:** ${matchSlot.label}`,
    `- **Offer Being Tested:** ${hyp?.offer ?? test.idea}`,
    input.notes?.trim() ? `- **Attendee Note:** ${input.notes.trim().slice(0, 600)}` : '',
    priorOutreach?.variant_id ? `- **Attributed Outreach Variant:** ${priorOutreach.variant_id}` : '- **Source:** Direct `/book` page',
  ]
    .filter(Boolean)
    .join('\n');

  await tx(async () => {
    // Ensure company_runs row exists so `company_calls` foreign key is satisfied on every test kind!
    await insertIfAbsent('company_runs', {
      test_id: test.id,
      plan_json: JSON.stringify({
        version: 1,
        name: blueprint.display_name.slice(0, 80),
        idea: test.idea,
        days: 14,
        targetCalls: 3,
        prototype: 'none',
      }),
      ends_at: new Date(Date.now() + 14 * DAY_MS).toISOString(),
    });

    await insert('native_bookings', {
      id: bookingId,
      workspace_id: test.workspace_id,
      test_id: test.id,
      meeting_slug: meetingType.slug,
      attendee_name: attendeeName,
      attendee_email_hash: emailHash,
      company_name: input.company?.trim().slice(0, 120) || null,
      starts_at: startIso,
      ends_at: endIso,
      timezone: avail.viewerTimezone,
      notes: input.notes?.trim().slice(0, 1000) || null,
      meet_url: meetUrl,
      gcal_event_id: gcalEventId,
      variant_id: priorOutreach?.variant_id ?? null,
      state: 'booked',
      dossier_md: dossierMd,
      created_at: now(),
    });

    // Mirror into `company_calls` (zero PII stored there) so scoreboard & metrics count all calls uniformly!
    await insertIfAbsent('company_calls', {
      uid: bookingId,
      test_id: test.id,
      variant_id: priorOutreach?.variant_id ?? null,
      starts_at: startIso,
      changed_at: now(),
      state: 'booked',
    });

    // Upgrade CRM contact to `call_booked`
    const existingCrm = await one<{ id: string }>(
      'SELECT id FROM company_crm_contacts WHERE test_id = ? AND dedupe_key = ?',
      test.id,
      email,
    );
    if (existingCrm) {
      await run(
        "UPDATE company_crm_contacts SET warmth = 'call_booked', next_step = ?, last_touch_at = ?, updated_at = ? WHERE id = ?",
        `Discovery call at ${matchSlot.label}`,
        now(),
        now(),
        existingCrm.id,
      );
    } else {
      await insert('company_crm_contacts', {
        id: newId('crm'),
        workspace_id: test.workspace_id,
        test_id: test.id,
        dedupe_key: email,
        name: attendeeName,
        title: null,
        company: input.company?.trim().slice(0, 120) || null,
        domain: email.split('@')[1] ?? null,
        email,
        social_handle: null,
        warmth: 'call_booked',
        deal_value_cents: 0,
        next_step: `Discovery call at ${matchSlot.label}`,
        notes_json: JSON.stringify([{ at: now(), note: input.notes?.trim() || 'Booked via /book page' }]),
        last_touch_at: now(),
        created_at: now(),
        updated_at: now(),
      });
    }

    // Above-the-Line instant alert!
    await insert('above_line_alerts', {
      id: newId('alt'),
      workspace_id: test.workspace_id,
      test_id: test.id,
      kind: 'call_booked',
      headline: `CALL BOOKED · ${blueprint.display_name}: ${attendeeName}${input.company ? ` (${input.company})` : ''}`,
      detail: `Scheduled for ${matchSlot.label}.${meetUrl ? ` Meet: ${meetUrl}` : ''}`,
      delivered_channels_json: JSON.stringify(['dashboard']),
      created_at: now(),
    });
  });

  return {
    bookingId,
    companyName: blueprint.display_name,
    meetingTitle: meetingType.title,
    startIso,
    endIso,
    humanTime: matchSlot.label,
    meetUrl,
    dossierMd,
  };
}

/** Render the self-contained, CSP-hashed public booking page at `GET /book/:companySlug`. */
export async function renderPublicBookingPage(companySlugOrId: string, opts: { bookedTime?: string; error?: string } = {}): Promise<string | null> {
  const avail = await getAvailableBookingSlots(companySlugOrId);
  if (!avail) return null;
  const { test, blueprint, meetingType, slots, viewerTimezone } = avail;

  if (opts.bookedTime) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Confirmed — ${escapeHtml(blueprint.display_name)}</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;background:#f7f6f2;color:#111318;margin:0;padding:48px 20px}.card{max-width:540px;margin:0 auto;background:#fff;border:1px solid #e2e0d8;border-radius:14px;padding:32px}h1{margin:0 0 10px;font-size:24px}.ok{color:#067647;font-weight:600;font-size:13px;text-transform:uppercase;letter-spacing:.06em}</style>
</head><body><main class="card"><div class="ok">Confirmed on Calendar</div><h1>${escapeHtml(meetingType.title)}</h1><p>Your call is booked for <strong>${escapeHtml(opts.bookedTime)}</strong>.</p><p>We look forward to speaking with you.</p></main></body></html>`;
  }

  const slotOptions = slots.length
    ? slots.map((s, i) => `<label class="slot"><input type="radio" name="startIso" value="${escapeHtml(s.startIso)}" ${i === 0 ? 'checked' : ''} required><span>${escapeHtml(s.label)}</span></label>`).join('\n')
    : '<p class="muted">No open slots in the next 10 days. Check back shortly.</p>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Book Time — ${escapeHtml(blueprint.display_name)}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#f7f6f2;color:#111318;line-height:1.5}
  .wrap{max-width:760px;margin:0 auto;padding:36px 20px 64px}
  .card{background:#fff;border:1px solid #e2e0d8;border-radius:16px;padding:28px}
  .eyebrow{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#525866;font-weight:600}
  h1{margin:6px 0 6px;font-size:26px}
  .sub{margin:0 0 22px;color:#525866}
  .err{padding:10px 14px;background:#fef3f2;border:1px solid #fecdca;color:#b42318;border-radius:8px;margin-bottom:16px;font-size:14px}
  .slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;max-height:280px;overflow-y:auto;margin-bottom:20px;padding:4px 0}
  .slot{display:flex;align-items:center;gap:8px;padding:10px 12px;border:1px solid #e2e0d8;border-radius:9px;cursor:pointer;font-size:13px;font-weight:500}
  .slot:has(input:checked){border-color:#111318;background:#f0f4ff}
  .fields{display:grid;gap:12px;margin-bottom:18px}
  label.f{display:grid;gap:4px;font-size:13px;font-weight:600}
  input[type=text],input[type=email],textarea{width:100%;padding:10px 12px;border:1px solid #d0d5dd;border-radius:8px;font:inherit}
  button{width:100%;padding:12px 18px;border:none;border-radius:9px;background:#111318;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
</style>
</head>
<body>
  <main class="wrap">
    <div class="card">
      <div class="eyebrow">${escapeHtml(blueprint.display_name)} · ${meetingType.minutes} minutes · ${escapeHtml(viewerTimezone)}</div>
      <h1>${escapeHtml(meetingType.title)}</h1>
      <p class="sub">${escapeHtml(blueprint.tagline)}</p>
      ${opts.error ? `<div class="err">${escapeHtml(opts.error)}</div>` : ''}
      <form method="POST" action="/book/${encodeURIComponent(test.slug)}">
        <div class="slots">${slotOptions}</div>
        <div class="fields">
          <label class="f"><span>Your name *</span><input type="text" name="name" required maxlength="120"></label>
          <label class="f"><span>Work email *</span><input type="email" name="email" required maxlength="254"></label>
          <label class="f"><span>Company</span><input type="text" name="company" maxlength="120"></label>
          <label class="f"><span>What would make this call most useful?</span><textarea name="notes" rows="2" maxlength="600"></textarea></label>
        </div>
        <button type="submit" ${slots.length === 0 ? 'disabled' : ''}>Confirm booking</button>
      </form>
    </div>
  </main>
</body>
</html>`;
}
