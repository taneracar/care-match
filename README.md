# care-match

A GraphQL API and React UI that matches psychiatry patients to providers who can actually see them (licensed in the patient's state, in network or taking self-pay, treating their age group) and books a first visit without ever double booking.

**All people, plans and member numbers are synthetic.** There's no real authentication: a "demo sign-in" header picks the user (more under [Limits](#honest-limits)).

```
Patient (CA, Harbor plan, turns 18 on Dec 20)
  └─ providerMatches ─► Lindqvist   Tue Dec 8 …   (treats minors)
                        Reyes       Tue Dec 8 …   (treats minors)
                        Okafor      Mon Dec 21 …  (adults only: first slot after the birthday)
     excluded (coordinator only) ─► Novak: INACTIVE · Ito: NOT_LICENSED_IN_STATE, OUT_OF_NETWORK · …
```

## Stack

- **API:** Node 24 (runs `.ts` directly through type stripping), GraphQL Yoga 6 and graphql-js 17, DataLoader, Luxon for time zones
- **Database:** PostgreSQL 19 through [PGlite](https://pglite.dev) (Postgres compiled to WASM, running in-process) with `btree_gist` for exclusion constraints
- **UI:** React 19 + Vite 8, plain CSS with light and dark themes
- **Tests:** Vitest (45 tests) and Playwright (7 specs × desktop + Pixel 7 = 14 runs, including axe WCAG 2.2 AA checks in light and dark)

## Run it

```bash
npm install
npm run dev:all          # API on :4100, UI on http://localhost:5180
```

Use the "Demo sign-in" menu to switch between patients, a care coordinator and providers. Set `FAKE_NOW=2026-12-07T17:00:00Z` to pin the clock (the e2e tests do this), and `DATA_DIR=.data` to keep data between restarts. GraphiQL is at `http://localhost:4100/graphql`.

```bash
npm test                 # unit + API tests
npm run e2e              # Playwright (starts its own servers)
npm run typecheck && npm run build
```

## Design decisions

**The database prevents double booking.** Two `EXCLUDE USING gist` constraints on `tstzrange` (one per provider, one per patient, both only for `BOOKED` rows) make overlapping visits impossible no matter how many API instances race. The resolver checks eligibility but deliberately does *not* check existing bookings. When two requests race, the insert decides, and the constraint name maps to `SLOT_TAKEN` or `PATIENT_DOUBLE_BOOKED`. A test fires two bookings for the same slot at once and expects exactly one to win.

**The server re-derives every offer.** `bookAppointment` never trusts the slot list the client saw. It expands the provider's weekly hours again and checks the requested instant against licence, network, age, the 24-hour lead time and the 60-day horizon.

**Expected failures are data; unexpected ones are errors.** Booking returns `{ appointment, error { code, reasons } }` for business outcomes (slot taken, not eligible, idempotency key reused). GraphQL `errors` are kept for auth (`UNAUTHENTICATED`, `FORBIDDEN`), bad input (`BAD_USER_INPUT`) and bugs. Unexpected errors are masked by Yoga.

**Idempotent mutations.** Every booking carries a `clientMutationId`, which is unique per user in the database. A retry with the same id returns the original appointment. Reusing the id for a different slot returns `IDEMPOTENCY_KEY_REUSED`. The UI generates the id when a slot is picked, so pressing "Book" again after a network failure is safe.

**Time zones handled on purpose:**
- Provider hours are stored as weekly windows in the provider's own IANA zone and expanded with Luxon.
- During the spring-forward gap, a start time that doesn't exist is skipped, not shifted. During fall-back, a repeated hour is offered once, at its first occurrence. Every slot is 60 real minutes.
- Phoenix (no DST) stays on the same UTC hour across the US change.
- Licence expiry and the 18th birthday are judged on the visit's calendar date in the **patient's** zone, where care is delivered. A 9 pm Pacific visit is already the next day for a New York patient.
- `DateTime` inputs must carry an offset, so `2026-03-08T10:00` is rejected instead of being read in the server's zone.

**Explanations, not just results.** Matching returns both matches and exclusions with reasons (`NOT_LICENSED_IN_STATE`, `OUT_OF_NETWORK`, `LICENSE_EXPIRED`, `MINOR_NOT_TREATED`, …). Only coordinators see the exclusions; patients get `null`.

**PHI access follows the "minimum necessary" idea:**
- A patient sees all of their own data.
- A coordinator sees everything.
- A provider sees only patients they have an appointment with. They get the date of birth but not the insurance member id.
- `patient(id)` returns `null` (not `FORBIDDEN`) for patients you can't see, so ids can't be probed.
- Every read of a protected field by someone other than the patient is written to `phi_access_log` before the value is returned (fail closed). Reads are batched by a per-request DataLoader, so one request logs each patient-and-field pair once.

**N+1 avoided and proven.** Licences, networks, hours, bookings, payers and patients all load through per-request DataLoaders. One test counts SQL statements for a matching query, adds 25 more providers, and asserts the count is unchanged (at most 12 statements).

**Query cost guards:**
- Page sizes are capped (`first` ≤ 50) and windows are capped (`days` ≤ 60).
- A depth-limit validation rule follows fragments. The current schema has no cycles, so it is tested against a small cyclic schema to guard the day one is added.
- Introspection is off when `NODE_ENV=production`, and the server refuses to start in production with demo auth unless explicitly overridden.

**Cursor pagination.** `appointments` is a Relay-style connection with an opaque cursor over `(starts_at, id)`, so equal start times never cause skips or repeats.

## How it was tested

- **`tests/slots.test.ts`** (8 tests) covers spring-forward and fall-back in Los Angeles, Phoenix without DST, the lead time, partial and back-to-back overlaps, day walking in the provider's zone (Tokyo), and birthdays including 29 February.
- **`tests/match.test.ts`** (14 tests) covers each exclusion rule, licence expiry inside the window, patient-zone dates, the 18th birthday inside the window, self-pay choices, ranking order, and the server-side slot re-check.
- **`tests/api.test.ts`** (23 tests) runs real GraphQL requests through Yoga's `fetch` against a fresh PGlite database with a fixed clock. It covers auth and role rules, booking (happy path, idempotency, the race, patient double booking, every rejection), cancelling, PHI field rules and audit rows, pagination, statement counting, the depth limit and production introspection.
- **`e2e/app.spec.ts`** (Playwright, desktop + Pixel 7) covers:
  - a patient booking and cancelling
  - the birthday rule shown in the UI
  - the self-pay-only patient
  - coordinator exclusions and the audit log
  - a provider seeing a treated patient's date of birth, which then shows up in the log
  - no horizontal scroll at phone width
  - axe WCAG A/AA in light and dark
- **Mutation checks:** the code was broken on purpose eight times (listed in the PR) to confirm the tests catch each break.
- **Node versions:** tests pass locally on Node 22.18 and 24. CI runs both.

## Honest limits

- **No real authentication.** The `x-demo-user` header stands in for a verified session or JWT. That's fine for a demo, never for production.
- **Not a HIPAA-compliant system.** It shows some of the ideas (minimum necessary, access audit, no id probing) but has none of the infrastructure: encryption at rest, BAAs, retention, breach process, and so on.
- **Eligibility is simplified.** It uses a state licence plus an expiry date, payer-level networks (no plan or tier details), and one age rule. There's no real-time insurance eligibility check (270/271), no DEA or controlled-substance rules, and no interstate compacts.
- **Matching loads the whole provider directory** to explain exclusions. That's fine for tens or hundreds of providers. A real directory would pre-filter by state in SQL and explain only a sample.
- **PGlite is single-connection.** The race test proves the constraint logic, not throughput under real concurrent connections. The schema is plain Postgres and should behave the same on a server, but that hasn't been run here.
- **Data are synthetic.** The seed is invented; nothing was measured against real scheduling data.
- **The UI was checked by Playwright and screenshots, not by hand with a screen reader.**

## License

MIT
