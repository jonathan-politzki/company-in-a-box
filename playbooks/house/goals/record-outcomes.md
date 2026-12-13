# Goal: Record Outcomes

Keep the company's memory truthful by recording real outcomes from raw events.

1. Search recent mail, booking/call events, payments, and agent runs in the House log.
2. For any completed call, reply thread, or campaign send that doesn't yet have an outcome note, write a concise `outcome` note via `write_note` stating what actually happened (booked, no-show, interested, objection, paid, bounced) and citing the `event_id`.
3. Never confuse synthetic feedback with real human outcomes.
