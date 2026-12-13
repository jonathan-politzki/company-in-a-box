# North Star

This document defines what **Company in a Box** (`company-in-a-box`) exists to achieve. Implementations, models, connectors, and playbooks are replaceable; these ends and invariants are not.

## Core thesis

The bottleneck in building companies has shifted from writing code to **running disciplined, honest go-to-market and operations loops at scale**. Company in a Box turns a company into a portable, forkable software artifact (`company.yaml` + `NORTH_STAR.md` + `STYLE.md` + agent org chart + Docker runtime) that anyone can spin up in two commands (`pip install . && companyos up`).

## What must stay true

1. **Real market evidence decides.** Booked calendar calls, genuine human replies, and paid invoices are the scoreboard. Synthetic personas and panels are a cheap desk filter—labelled synthetic everywhere and mathematically excluded from market pull.
2. **Fit is not intent.** Cold outreach is grounded in verified public URLs and preemptive "Free Work" (cited 4-slide briefs at `/briefs/:token`), not static title-list blasts.
3. **Human authority over anything that leaves the building.** `dry_run` is the default. Forked and newly created companies always start in `review` mode. Limits on send volume, daily actions, and per-agent USD budgets are hard limits enforced in code.
4. **Nothing happens twice, nothing is lost.** Every outside state change goes through `effect()` in `src/core/effects.ts`. Unknown network outcomes halt as `uncertain` rather than guessing.
5. **Respect external sites and relationships.** Global suppression prevents double-contacting opt-outs or existing relationships. Contact-form discovery respects `robots.txt` and site Terms and immediately skips any CAPTCHA-gated page.
6. **Zero-secret isolation.** Forged runtime tools execute in scrubbed child processes with zero API keys; custom model endpoints never receive `OPENAI_API_KEY`; external MCP endpoints only accept explicitly scoped `MCP_BEARER_*` tokens; SSRF guards block cloud metadata and link-local addresses.
7. **Five-minute mobile supervision.** Above-the-Line notifications fire only for booked calls, positive replies, paid checkouts, or blockers; everything else rolls into the 08:45 digest and signed two-step Morning Swipe Deck (`/os/review`), or is accessible via MCP (`companyos mcp`) and signed Twilio SMS/Voice.
