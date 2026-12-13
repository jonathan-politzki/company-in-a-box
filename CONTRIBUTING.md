# Contributing to CompanyOS & CompanyOS

Contributions are welcome—both to the core **CompanyOS / CompanyOS** framework and to open-source **Mini-Company templates** (`examples/<slug>/company.yaml`).

## Two Ways to Contribute

### 1. Fork or Publish an Open-Source Mini-Company (`company.yaml`)

Just as open-source repositories let developers share code, `company.yaml` lets founders and builders share complete autonomous Mini-Companies (agent org charts, `NORTH_STAR.md`, `STYLE.md`, signal filters, and canvas topology) with **zero PII and zero secrets**:

1. Build and test your Mini-Company in `#/studio` (or via `npm run pivot -- company create "..."`).
2. Export its sanitized genome:
   ```sh
   npm run pivot -- company export <company-slug> --out examples/<your-template-slug>
   ```
3. Verify it parses and forks cleanly in `review` mode:
   ```sh
   npm test
   ```
4. Confirm **zero personal data, prospect addresses, or API keys** appear anywhere in your commit (`data/` and `companies/` are git-ignored by design).

### 2. Contribute to the Core Framework

Before opening a pull request, please keep these invariants intact:

1. **Migrations are append-only.** Never edit an existing file in `migrations/`; add a new numbered `.sql` migration that works on both PGlite (embedded) and PostgreSQL 16+.
2. **Effects & HTTP discipline.** Every external HTTP call goes through `request()` in `src/http.ts` (timeouts, retries, circuit breakers). Every outside state-changing action (sending email, creating a calendar invite, charging Stripe, buying people searches) goes through `effect()` in `src/effects.ts` (`repeatable: false` for actions that must never run twice), and never inside a database `tx()`.
3. **Strict honesty & compliance.**
   - Synthetic personas and panels (including Jean digital twins) are labeled synthetic everywhere and **never** count toward `signal_score`, takeoff, or market verdicts.
   - Never bypass `robots.txt`, site Terms of Service, or CAPTCHAs (`captcha_blocked` forms are skipped immediately).
   - Every outbound email requires human approval in `review` mode (and always in `dry_run` by default), business addresses only, postal address, and 1-click opt-out.
4. **Offline deterministic test suite.**
   ```sh
   npm run typecheck
   npm run web:build
   npm test
   ```
   `npm test` runs with `PIVOT_ENV=test` against isolated in-memory Postgres instances, never reads `.env`, and never makes live network calls.
