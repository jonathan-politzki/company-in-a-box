import { randomBytes } from 'node:crypto';
import { all, insert, now, one, run, tx } from '../core/db';
import { request, HttpError } from '../core/http';
import { effect } from '../core/effects';
import { escapeHtml } from '../market/page-template';

const zone = 'America/Chicago';
const local = new Intl.DateTimeFormat('en-CA', {
  timeZone: zone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
});
const label = new Intl.DateTimeFormat('en-US', {
  timeZone: zone,
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
});
const min = 60000,
  day = 1440 * min;
const iso = (t: number) => new Date(t).toISOString();
const chicago = (t: number) => Object.fromEntries(local.formatToParts(t).map((x) => [x.type, x.value]));
const dayKey = (t: number) => {
  const d = chicago(t);
  return [d.year, d.month, d.day].join('-');
};
type Busy = { start: string; end: string };

// Enumerate instants, then check local hours. No offset arithmetic across DST.
export function freeStarts(at: number, busy: Busy[], held: number[]) {
  const slots: number[] = [];
  const occupied = busy.map((b) => [Date.parse(b.start), Date.parse(b.end)]);
  if (occupied.some(([a, b]) => !Number.isFinite(a) || !Number.isFinite(b) || a >= b)) throw new Error('Invalid busy interval');
  const counts = new Map<string, number>();
  for (const h of held) {
    occupied.push([h, h + 20 * min]);
    counts.set(dayKey(h), (counts.get(dayKey(h)) ?? 0) + 1);
  }
  for (let t = Math.ceil((at + 120 * min) / (30 * min)) * 30 * min; t < at + 7 * day; t += 30 * min) {
    const d = chicago(t);
    if (d.weekday === 'Sat' || d.weekday === 'Sun' || Number(d.hour) < 9 || Number(d.hour) >= 17 || (counts.get(dayKey(t)) ?? 0) >= 4) continue;
    if (!occupied.some(([a, b]) => a < t + 30 * min && b > t - 10 * min)) slots.push(t);
  }
  return slots;
}

export const nativeReady = () =>
  ['PIVOT_GOOGLE_CLIENT_ID', 'PIVOT_GOOGLE_CLIENT_SECRET', 'PIVOT_GOOGLE_REFRESH_TOKEN'].every((k) => !!process.env[k]?.trim());
const base = 'https://www.googleapis.com/calendar/v3';
async function google() {
  if (!nativeReady()) throw new Error('Calendar unavailable');
  const resp = await request<{ access_token: string }>('google-auth', 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.PIVOT_GOOGLE_CLIENT_ID!,
      client_secret: process.env.PIVOT_GOOGLE_CLIENT_SECRET!,
      refresh_token: process.env.PIVOT_GOOGLE_REFRESH_TOKEN!,
      grant_type: 'refresh_token',
    }),
  });
  if (!resp.access_token) throw new Error('Calendar unavailable');
  const headers = { authorization: 'Bearer ' + resp.access_token };
  return {
    async busy(at: number) {
      const res = await request<{ calendars: Record<string, { busy: Busy[]; errors?: unknown[] }> }>('google-calendar', base + '/freeBusy', {
        method: 'POST',
        headers,
        body: { timeMin: iso(at), timeMax: iso(at + 8 * day), items: [{ id: 'primary' }] },
      });
      const primary = res.calendars.primary;
      if (!Array.isArray(primary?.busy) || primary.errors?.length) throw new Error('No availability data');
      return primary.busy;
    },
    async invite(id: string, title: string, start: number, email: string) {
      try {
        const event = await request<{ id: string }>('google-calendar', base + '/calendars/primary/events', {
          method: 'POST',
          headers,
          query: { sendUpdates: 'all', conferenceDataVersion: 1 },
          body: {
            id,
            summary: title,
            start: { dateTime: iso(start) },
            end: { dateTime: iso(start + 20 * min) },
            attendees: [{ email }],
            guestsCanInviteOthers: false,
            conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
          },
        });
        if (event?.id !== id) throw new Error('Unconfirmed event');
        return { id };
      } catch (e) {
        // Provider error bodies can contain the guest address.
        if (e instanceof HttpError && e.definite && e.status !== 409)
          throw Object.assign(new Error('Calendar refused the invitation'), { definite: true });
        throw new Error('Calendar did not confirm the invitation');
      }
    },
  };
}

const holds = async (at: number) =>
  (await all<{ starts_at: string }>('SELECT starts_at FROM calendar_holds WHERE starts_at>=?', iso(at - day))).map((r) => Date.parse(r.starts_at));
const host = async (slug: string) =>
  one<{ test_id: string; title: string }>(
    `SELECT c.test_id,p.title FROM company_runs c JOIN pages p ON p.id=c.published_page JOIN tests t ON t.id=c.test_id
 WHERE p.slug=? AND p.status<>'retired' AND c.ends_at>? AND t.status<>'concluded' AND c.booking_url=?`,
    slug,
    now(),
    '/book/' + slug,
  );

/** True when this slug is the booking page of a company run that books through the owner's Google account. */
export const hostsBooking = async (slug: string): Promise<boolean> => nativeReady() && !!(await host(slug));

export async function suggestTimes() {
  const at=Date.now();
  const slots=freeStarts(at,await (await google()).busy(at),await holds(at));
  return slots.filter((s,i)=>!i||s-slots[i-1]>3600000).slice(0,3).map(s=>label.format(s));
}

export async function bookingForm(slug: string, connect = google) {
  const target = await host(slug);
  if (!target) return null;
  const at = Date.now();
  const slots = freeStarts(at, await (await connect()).busy(at), await holds(at));
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Book a call</title>
 <style>body{margin:10vh auto;max-width:32rem;padding:0 1.25rem;font:1rem/1.5 system-ui;color:#11251e}label,select,input,button{display:block;width:100%;box-sizing:border-box;font:inherit;margin:1rem 0}select,input,button{padding:.85rem;border:1px solid #bacac3;border-radius:.6rem}button{background:#412ccc;color:white;cursor:pointer}</style>
 <h1>${escapeHtml(target.title)}</h1><p>20 minutes on Google Meet · Chicago time</p>
 ${
   !slots.length
     ? '<p>No times are currently available.</p>'
     : `<form method="post">
 <label>Choose a time<select name="slot">${slots.map((t) => `<option value="${t}">${escapeHtml(label.format(t))}</option>`).join('')}</select></label>
 <label>Your work email<input type="email" required name="email" maxlength="254" autocomplete="email"></label>
 <p>Google Calendar will send you an invitation at this address.</p>
 <button>Book my call</button></form>`
 }</html>`;
}

export async function bookCall(slug: string, start: number, email: string, connect = google) {
  const target = await host(slug);
  if (!target || !Number.isSafeInteger(start)) return false;
  const provider = await connect();
  const busy = await provider.busy(Date.now());
  const id = randomBytes(16).toString('hex');
  const reserved = await tx(async () => {
    await one('SELECT pg_advisory_xact_lock(87141991)');
    const at = Date.now();
    if (!(await host(slug)) || !freeStarts(at, busy, await holds(at)).includes(start)) return false;
    await insert('calendar_holds', { id, test_id: target.test_id, starts_at: iso(start), created_at: now() });
    return true;
  });
  if (!reserved) return false;
  try {
    await effect(
      {
        testId: target.test_id,
        kind: 'calendar.invite',
        provider: 'google-calendar',
        key: 'invite:' + id,
        repeatable: false,
        request: { start: iso(start) },
      },
      () => provider.invite(id, target.title, start, email),
    );
  } catch (e) {
    if ((e as { definite?: boolean }).definite) await run('DELETE FROM calendar_holds WHERE id=?', id);
    throw e;
  }
  const match = await one<{ prospect_id:string;variant_id: string }>(
    `SELECT m.prospect_id,m.variant_id FROM messages m JOIN prospects p ON p.id=m.prospect_id
 WHERE m.test_id=? AND p.test_id=m.test_id AND m.direction='out' AND m.status='sent' AND lower(p.email)=? ORDER BY m.sent_at DESC LIMIT 1`,
    target.test_id,
    email,
  );
  await insert('company_calls', {
    uid: 'google_' + id,
    test_id: target.test_id,
    prospect_id:match?.prospect_id, variant_id: match?.variant_id,
    starts_at: iso(start),
    changed_at: now(),
    state: 'booked',
  });
  return true;
}
