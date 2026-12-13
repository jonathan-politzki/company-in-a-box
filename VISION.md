# Company in a Box: Vision

## The problem

Most organizations are still structured around an era where humans had to perform every research, routing, drafting, reconciliation, and follow-up loop by hand. Starting and testing even one new company takes weeks of manual setup before you learn whether anyone will get on a call or pay.

## What Company in a Box is

**Company in a Box** is an open-source runtime. The atomic unit is a **Mini-Company**: a self-contained operating box with its own mission (`NORTH_STAR.md`), brand voice (`STYLE.md`), budgeted agent org chart, connectors, interactive product prototype (`/app/:slug`), cited 4-slide executive briefs (`/briefs/:token`), timezone-exact calendar booking (`/book/:slug`), Stripe billing (`/pay/:token`), and human-gated outreach.

If one person can run **1** Mini-Company cleanly in 5 minutes a morning from a phone, the same architecture scales horizontally to **10** or **1,000** Mini-Companies running in parallel.

## Five ways into a running Mini-Company

1. **Unstructured brain dump.** Paste a raw 5,000-word founder note or transcript; Company in a Box decomposes it into distinct Mini-Companies with tailored agent rosters.
2. **Population-backwards needle funnel.** Start from *who*, not *what*—triage bottlenecks across a target population, verify public URLs via Exa, rank wedges by `Blatancy x Deliverability`, and launch pre-loaded with Grade-A signals.
3. **Permissive open-source projects.** Index growing MIT/Apache-2.0 repositories with adoption and no commercial sales motion, and launch independent managed-cloud and SLA offerings with clear upstream attribution.
4. **Public demand-signal inbox.** Pipe recurring unanswered Buy mandates, RFPs, and complaint clusters directly into `idea_candidates`.
5. **Forkable `company.yaml` templates.** Fork an open-source company from `examples/`, localize it for any city or vertical, and boot it in safe human-review mode.

## Operating principles

- **Evidence over opinion.** Every claim traces back to a fetched URL, a real human reply, a booked calendar call, or a settled Stripe payment. Synthetic panels and digital twins are fenced off and never count toward market pull.
- **Train by doing, graduate by trust.** Specialist agents start as `daily` Apprentices with all external actions held in the Morning Swipe Deck. Left-swipe skip reasons write directly into episodic `company_memories`. Clean runs graduate agents to `weekly` and `monthly` check-ins; blocks or repeated errors automatically demote them.
- **Zero account collision.** Each specialist owns a single surface (`@linkedin`, `@x`, `@instagram`, `@outbound`) and coordinates with teammates over the internal `@agent` peer mailbox.
- **Idempotency first.** Every external side effect runs through the Postgres `effects` ledger under a deterministic key so crashes never double-email, double-book, or double-charge.
- **Two-stage company formation.** Validate on day 0 using isolated Stripe Connect Express sub-accounts and Payment Links via API (\$0 legal filing overhead); graduate winners into a Delaware C-Corp or LLC via pre-filled Stripe Atlas / Firstbase packets with a hard stop at officer KYC and signature.
