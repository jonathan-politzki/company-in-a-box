import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { one, run, tx } from '../core/db';

export const calendarSecret = () => process.env.PIVOT_CAL_WEBHOOK_SECRET?.trim() ?? '';
export const calendarReady = () => calendarSecret().length >= 32;

export function signedByCal(body: string, signature: string): boolean {
  if (!calendarReady() || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', calendarSecret()).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

const uid = z.string().regex(/^[\w-]{1,128}$/);
const timestamp = z
  .string()
  .datetime({ offset: true })
  .transform((s) => new Date(s).toISOString());
const delivery = z.object({
  triggerEvent: z.enum(['BOOKING_CREATED', 'BOOKING_CANCELLED', 'BOOKING_RESCHEDULED']),
  createdAt: timestamp,
  payload: z.object({
    uid,
    rescheduleUid: uid.nullish(),
    startTime: timestamp,
    eventTypeId: z.union([z.number().int().positive().safe(), z.string().regex(/^[1-9]\d{0,14}$/)]).nullish(),
    attendees: z.array(z.object({ email: z.string().max(320) })).optional(),
    status: z.string().optional(),
  }),
});

interface Binding {
  test_id: string;
  ends_at: string;
  created_at: string;
}

// Caller verifies the signature over the original request. Only the operator
// can bind a dedicated event type. No test identifiers from attendee metadata.
export async function ingestBooking(input: unknown) {
  const parsed = delivery.safeParse(input);
  if (!parsed.success) return false;
  const { triggerEvent, createdAt, payload: p } = parsed.data;
  const moved = triggerEvent === 'BOOKING_RESCHEDULED';
  const cancelled = triggerEvent === 'BOOKING_CANCELLED';
  if (!cancelled && p.status && p.status.toUpperCase() !== 'ACCEPTED') return false;
  if (moved && !p.rescheduleUid) return false;
  return tx(async () => {
    const old = moved ? p.rescheduleUid! : p.uid;
    const binding = await one<Binding>(
      `SELECT c.test_id,c.ends_at,t.created_at FROM company_runs c JOIN tests t ON t.id=c.test_id
      WHERE c.event_type=? OR (?::text IS NULL AND EXISTS (SELECT 1 FROM company_calls b WHERE b.test_id=c.test_id AND b.uid=?))
      FOR UPDATE OF c`,
      p.eventTypeId?.toString(),
      p.eventTypeId?.toString() ?? null,
      old,
    );
    if (!binding || createdAt < binding.created_at) return false;
    const testId = binding.test_id;
    const prior = await one<{ prospect_id: string | null; variant_id: string | null }>(
      'SELECT prospect_id,variant_id FROM company_calls WHERE test_id=? AND uid=?',
      testId,
      old,
    );
    if (!cancelled && createdAt >= binding.ends_at && !(moved && prior)) return false;
    const email = p.attendees?.[0]?.email.trim().toLowerCase();
    const match =
      !cancelled && email && !email.includes('\0')
        ? await one<{ prospect_id: string; variant_id: string }>(
            `SELECT m.prospect_id,m.variant_id FROM messages m JOIN prospects pr ON pr.id=m.prospect_id AND pr.test_id=m.test_id
       WHERE m.test_id=? AND m.direction='out' AND m.status='sent' AND m.sent_at<=? AND lower(pr.email)=?
       ORDER BY m.sent_at DESC,m.id LIMIT 1`,
            testId,
            createdAt,
            email,
          )
        : null;
    // A cancellation or replaced UID is terminal. A late create cannot resurrect it.
    const put = (id: string, state: 'booked' | 'moved' | 'cancelled') =>
      run(
        `INSERT INTO company_calls (uid,test_id,prospect_id,variant_id,starts_at,changed_at,state) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT (uid) DO UPDATE SET starts_at=excluded.starts_at,changed_at=excluded.changed_at,
       state=excluded.state,prospect_id=COALESCE(company_calls.prospect_id,excluded.prospect_id),variant_id=COALESCE(company_calls.variant_id,excluded.variant_id)
       WHERE company_calls.test_id=excluded.test_id AND company_calls.state='booked'
       AND (excluded.changed_at>company_calls.changed_at OR (excluded.changed_at=company_calls.changed_at AND excluded.state<>'booked'))`,
        id,
        testId,
        prior?.prospect_id ?? match?.prospect_id ?? null,
        prior?.variant_id ?? match?.variant_id ?? null,
        p.startTime,
        createdAt,
        state,
      );
    if (moved && old !== p.uid) await put(old, 'moved');
    return !!(await put(p.uid, cancelled ? 'cancelled' : 'booked'));
  });
}
