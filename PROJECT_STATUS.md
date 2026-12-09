# PROJECT_STATUS

Handover document for the request-replay project. Read this first, then
`README.md`. Update it at the end of every phase.

- **Project folder:** `checkout-replay/` (the root of this checkout)
- **Phase:** 7 complete — incident-lab frontend redesign. Hosted demo still pending.
- **Snapshot:** 2026-12-08.
- **Workspace:** standalone folder, moved out of the shared project workspace on 2026-12-08.
- **Runs with:** Node 24.23.0 (project-local), TypeScript 5.9, SQLite via
  `node:sqlite`. No runtime dependencies, no credentials, no network, no deploy.

---

## Phase log

| Phase | Scope | Status |
| --- | --- | --- |
| 0 — Setup | New folder, Git repo, TypeScript/Node/SQLite scaffold, deps, scripts, this file | Complete |
| 1 — Checkout replay | Checkout with timeout retry, simulated provider, two scheduler-driven scenarios, automated checks | Complete |
| 2 — Trace recording | Versioned JSON traces for both scenarios, runtime validation, record/validate CLIs | Complete |
| 2b — Relocation | Copied with Git history to a standalone workspace; checks, recordings and validation re-run there | Complete |
| 3 — Replay CLI | Replay a saved v1 trace through the real checkout flow, compare with the recording | Complete |
| 4 — Fork, compare, fixed handler | Timing forks, run comparison, idempotent order write with UNIQUE(checkout_id) | Complete |
| 5 — Browser demo | Local UI over replay/fork/compare, three actions, runnable regression-test export | Complete |
| 6 — Clean-checkout docs | README quick start, walkthrough, reproducibility and export commands; verified from an isolated clone | Complete |
| 7 — Incident-lab frontend | Responsive incident-lab page over the same replay engine: hero incident timeline, pinned original beside the latest run, separate order and charge metrics, highlighted first difference, disclosures for provider calls, raw IDs and database rows | Complete |

---

## Setup decisions (unchanged from Phase 1)

**New project folder.** The workspace root already held an unrelated KENKEI
storefront. This project lives entirely in `checkout-replay/`.

**Project-local Node.js.** This machine has Bun but no `node`/`npm`. Node 24.23.0
lives in `.tools/node` (gitignored); on a machine with Node 24+, only
`npm install` is needed.

**Native TypeScript execution.** Node 24 strips types; no build step, no `dist/`.
`erasableSyntaxOnly` keeps the source strip-compatible.

**SQLite through `node:sqlite`.** Built in, no native compilation.

**Virtual scheduler.** All delays run on `VirtualScheduler`; `runUntil()` advances
the clock, so runs are instant and millisecond-exact.

**The bug is intentional.** `createBuggyHandler` (in `src/checkout.ts`) and the
buggy schema (`migrate(db)`, no `UNIQUE(checkout_id)`) are permanent replay
fixtures: strict replay and the duplicate demo use them. Phase 4 adds
`createFixedHandler` and `migrate(db, 'fixed')` alongside them; it does not
change the buggy path. Payment idempotency is out of scope.

---

## Phase 1 — what was built

A CLI checkout app: one logical `chk_...` id, a 400 ms client deadline, a retry
after 150 ms that reuses that id, and a simulated provider whose per-attempt
delay decides whether the abandoned attempt's late response creates a second
order. `normal` (120 ms) yields one order; `duplicate` (900 ms then 120 ms) yields
two. Details and the root cause are in the "Why the duplicate happens" section
below (unchanged).

### Why the duplicate happens

1. `0 ms` — checkout created, attempt 1 charges; the provider will answer at 900 ms.
2. `400 ms` — the client deadline wins. The timeout is client-side only: the
   handler's `await provider.charge(...)` keeps waiting, nothing is cancelled, and
   `payment_attempts.client_timed_out` is set.
3. `550 ms` — the client retries with the same checkout id; the provider answers
   at 670 ms and the handler inserts order A.
4. `900 ms` — attempt 1's charge resolves; the same continuation inserts order B
   with the same `checkout_id`.
5. `orders` has no `UNIQUE(checkout_id)`, so both rows persist. Two charges
   (`pay_001`, `pay_002`) for one purchase.

Root cause: abandoned attempts are never cancelled or reconciled, the insert is
unconditional, and the schema has no uniqueness per logical checkout.

---

## Phase 2 — trace recording

**Goal:** capture each run well enough for Phase 3 to replay it deterministically,
without changing checkout behaviour.

### What was added

- `src/recorder.ts` — `Recorder` collects events, domain writes and provider
  calls in execution order. It assigns per-list `seq` numbers starting at 1, so
  ordering stays explicit when virtual timestamps tie.
- `src/trace.ts` — the `checkout-replay.trace` **version 1** format, `buildTrace`,
  `validateTrace` (strict, hand-written), `parseTrace`, `TraceValidationError`.
- `src/repository.ts` — every domain write (`checkouts`, `payment_attempts`,
  `charges`, `orders`) now takes the recorder and journals `{seq, atMs, table,
  action, key}`. Reads are unchanged; `summarize` still queries SQLite.
- `src/provider.ts` — records each request (attempt, amount, delay, requested-at)
  and response (`pay_...`, captured-at).
- `src/checkout.ts` — recorder threaded through the flow and the buggy handler;
  the flow now takes the synthetic `CheckoutInput`. Behaviour is unchanged.
- `src/scenarios.ts` — `executeScenario` runs the flow, drains the scheduler
  (so the 900 ms late response is included), queries the final rows from SQLite,
  builds the trace, **validates it before returning**, then closes the database.
  `runScenario` and the demos are unchanged wrappers.
- `src/cli/record.ts` — `node src/cli/record.ts <scenario> <output.json>`: fresh
  database per invocation, writes the trace, re-reads and re-validates the file
  from disk before reporting.
- `src/cli/validate-trace.ts` — validates any trace file, exits 1 with a clear
  message for malformed JSON, unsupported format/version, or inconsistent data.
- `tests/trace.test.ts` — 6 new checks (9 tests total).

### Trace format v1 (summary)

| Section | Contents |
| --- | --- |
| `format` / `version` | `checkout-replay.trace` / `1`; readers must reject other versions |
| `metadata` | `traceId`, wall-clock `recordedAt`, generator, clock description |
| `scenario` | name, label, summary, synthetic `input`, logical `checkout` id, effective `settings` (timeout 400, retry 150, max 2, provider timing, run-until) |
| `provider.calls` | request and response per provider call, with attempt number and reference |
| `events` | existing boundaries (`checkout.created`, `attempt.started`, `client.timeout`, `retry.started`, `provider.charged`, `attempt.succeeded`, `order.created`, `checkout.completed`) with `seq` and virtual `atMs` |
| `database.writes` | journal of domain writes with `seq`, `atMs`, table, action, key |
| `database.finalState` | checkout, attempts, charges, orders **queried from SQLite after the run** |
| `summary` | client outcome, attempt/timeout counts, provider calls, order count, `duplicate` |

Timestamps are virtual milliseconds from checkout start; `metadata.recordedAt`
is the only wall clock. The SQLite `events` table is still written for the demo
timeline; the trace's events come from the recorder at the same call sites.

### Intentionally varying metadata

Generated per run and excluded from reproducibility comparisons: `metadata.traceId`,
`scenario.checkout.id`, attempt ids, order ids, and `database.fileName`. Charge
references (`pay_001`, `pay_002`), charge ids (`chg_pay_001`), provider call ids
(`call_1`, `call_2`), all timings, event order and outcomes are deterministic.

---

## Exact commands

Run from `checkout-replay/` after
`bash scripts/install-node.sh && export PATH="$PWD/.tools/node:$PATH"` (this
machine; other machines with Node 24+ skip both).

```sh
npm install
npm run check
npm run demo:normal
npm run demo:duplicate
npm run record:normal        # .data/traces/normal.json
npm run record:duplicate     # .data/traces/duplicate.json
npm run trace:validate -- .data/traces/normal.json
npm run trace:validate -- .data/traces/duplicate.json
npm run replay -- .data/traces/normal.json
npm run replay -- .data/traces/duplicate.json
npm run fork -- .data/traces/duplicate.json 1 120 .data/traces/duplicate-fast.json
npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fast.json
npm run replay -- .data/traces/duplicate.json --handler fixed --out .data/traces/duplicate-fixed.json
npm run demo:web            # http://127.0.0.1:4173 (DEMO_PORT to override)
# any path / scenario:
node src/cli/record.ts <normal|duplicate> <output.json>
node src/cli/replay.ts <trace.json> [--handler buggy|fixed] [--out <trace.json>]
node src/cli/fork.ts <trace.json> <attemptNumber> <delayMs> <output.json>
node src/cli/compare.ts <left.json> <right.json>
```

---

## Verification — commands and real results

| Command | Result (2026-12-08) |
| --- | --- |
| `npm run typecheck` | exit 0, no diagnostics |
| `npm test` | **9 pass, 0 fail** (3 Phase 1 + 6 Phase 2) |
| `npm run check` | exit 0 |
| `npm run demo:normal` | exit 0; 1 attempt, 1 charge, 1 order |
| `npm run demo:duplicate` | exit 0; 2 attempts (1 timed out), 2 charges, 2 orders |
| `npm run record:normal` | exit 0; `.data/traces/normal.json`, 6 events (0–120 ms), 5 writes, 1 provider call, 1 order, trace validated on disk |
| `npm run record:duplicate` | exit 0; `.data/traces/duplicate.json`, 12 events (0–900 ms), 10 writes, 2 provider calls, 2 orders, trace validated on disk |
| `npm run trace:validate -- .data/traces/{normal,duplicate}.json` | exit 0, summary printed |
| validate a copy with `version: 99` | exit 1: `invalid trace: Unsupported trace version 99; this build supports version 1 (at version)` |
| validate malformed JSON | exit 1: `invalid trace: Trace is not valid JSON: ...` |
| validate a missing file | exit 1: `could not read trace ...: ENOENT ...` |

Automated checks that matter for this phase (`tests/trace.test.ts`):

- Normal trace ends with one persisted order (SQLite final state, not the
  handler), one provider call, no timeout, and its last event is
  `checkout.completed`.
- Duplicate trace records `client.timeout` at **400 ms**, order writes at
  **670 ms** and **900 ms**, and the persisted orders' `createdAtMs` agree.
- Both duplicate orders share one `checkoutId`, have distinct `orderId`s and
  distinct payment references `pay_001`/`pay_002`; both provider calls carry that
  checkout id.
- Two recordings of each scenario match on a stable projection (settings, input,
  event `seq`/`atMs`/kind, writes `seq`/`atMs`/table/action, provider call timing
  and references, attempt/order/charge outcomes) while trace id, checkout id,
  order ids and file name differ as documented.
- Invalid JSON, unsupported version, unsupported format, a broken `seq` and an
  inconsistent `summary.orderCount` all raise `TraceValidationError` with the
  offending path.
- The record CLI (spawned as a real child process) runs the flow in its own
  fresh `.data/` database and writes a trace that parses and validates.

Not verified: no HTTP/browser surface (CLI only) and no real payment provider.
Replay is covered in Phase 3 below.

---

## Phase 3 — replay CLI

**Goal:** execute a saved v1 trace through the real checkout flow, on a fresh
SQLite database, and fail with the first meaningful difference from the
recording. The intentional duplicate bug is unchanged and still present for
Phase 4.

### What was added

- `src/replay.ts` — `replayTrace(recording, dbPath)`: opens a brand-new database,
  migrates it, reuses the real `runCheckoutFlow` + `createBuggyHandler`, drains
  the virtual clock, reads the final rows back from SQLite, builds and validates
  the replay's own v1 trace, then compares it with the recording.
- `ReplayPaymentProvider` (same file) — serves the recording instead of
  simulating a provider. Each charge is matched against the next recorded call
  (attempt number, amount, requested-at time, one logical checkout id) and the
  recorded response (`pay_...` at the recorded `chargedAtMs`) is delivered at its
  recorded virtual time. An unrecorded call is answered immediately with a
  `pay_unrecorded_*` reference so the run finishes and every other difference is
  visible; it is reported first. Recorded calls that are never requested are
  reported as unused.
- `src/compare.ts` — field-by-field comparison in reporting order: provider calls,
  row counts, events, write journal, checkout/attempt/charge/order rows, summary.
  `describeDivergence` renders `path: expected X, actual Y`.
- `src/cli/replay.ts` — the command. Validates the file before running, creates
  its own fresh database (`.data/replay-<scenario>-<timestamp>-<pid>-<random>.sqlite`),
  prints the replay, and exits 1 on a divergence.
- `src/checkout.ts` — `runCheckoutFlow` accepts optional settings
  (`clientTimeoutMs`, `retryDelayMs`, `maxAttempts`), defaults to the unchanged
  Phase 1 constants, and retries in a loop bounded by `maxAttempts`. A replay
  passes the recorded values.
- `src/provider.ts` — the handler now depends on a structural `PaymentProvider`.
- `tests/replay.test.ts` — 7 checks (16 tests total).

### Exact replay command

```sh
npm run replay -- .data/traces/normal.json
npm run replay -- .data/traces/duplicate.json
node src/cli/replay.ts <trace.json>        # any v1 trace
```

Exit codes: `0` the replay matches, `1` a divergence or invalid input, `2` no
path given. Every invocation writes a new database and prints its path.

### Comparison and normalization

Compared: provider calls (attempt, amount, delay, requested-at, response),
events (`seq`, `atMs`, `kind`, `detail`), the write journal (`seq`, `atMs`,
table, action, key), the checkout/attempt/charge/order rows queried from SQLite,
and the summary.

Only values that intentionally vary per run are normalized, and the mapping is
bijective, so a reference to the wrong record cannot pass:

| Value | Replay treatment |
| --- | --- |
| `metadata.traceId`, `metadata.recordedAt`, `database.fileName` | not compared |
| `scenario.checkout.id` | mapped `<checkout>` on both sides |
| attempt ids (`<checkout>_a<n>`) | mapped through the checkout id; attempt number still compared |
| order ids (`ord_...`) | mapped `<order:1>`, `<order:2>` by persisted order (created-at, then attempt) |
| payment references (`pay_...`) | compared literally; the replay supplies the recorded ones |
| charge ids (`chg_<reference>`) | compared literally (they derive from the reference) |
| `checkoutId` in orders, calls and events | must map to `<checkout>`; any other id stays raw and fails |

The first divergence is printed with its field, expected value and actual value.

### Verification (2026-12-08)

| Command | Result |
| --- | --- |
| `npm run check` | exit 0; **16 pass, 0 fail** (7 new replay checks) |
| `npm run replay -- .data/traces/normal.json` | exit 0; 6 events, 5 writes, 1 provider call, 1 order |
| `npm run replay -- .data/traces/duplicate.json` | exit 0; 12 events, 10 writes, 2 provider calls, 2 orders (duplicate) |
| 20 replays of `normal.json`, fresh database each | 20/20 matched; order counts `[1]`; 1 distinct normalized signature |
| 20 replays of `duplicate.json`, fresh database each | 20/20 matched; order counts `[2]`; 1 distinct normalized signature |
| changed expectation (`orders[0].amount` 2400 → 2401) | exit 1: `database.finalState.orders[0].amount: expected 2401, actual 2400` |
| unexpected provider call (`duplicate` with `call_2` removed and `summary.providerCalls` 1) | exit 1: `provider.calls[1]: expected "no more than 1 provider call(s); the recording has no call for attempt 2", actual {callId: call_2, attemptNumber: 2, ...}` |
| unused recorded provider call (extra call appended to a normal trace) | automated check reports `provider.calls[1]`, actual `no provider call was made` |
| `version: 99` trace | exit 1: `invalid trace: Unsupported trace version 99; this build supports version 1 (at version)` |
| `npm run record:normal` | exit 0; 6 events (0–120 ms), 5 writes, 1 call, 1 order; replay of the regenerated file exits 0 |
| `npm run record:duplicate` | exit 0; 12 events (0–900 ms), 10 writes, 2 calls, 2 orders; replay of the regenerated file exits 0 |

The 20-run loop used the saved `.data/traces/*.json` files and a fresh
`replay-*.sqlite` per run; it asserted every replay matched and that
`normalizeTrace()` produced one signature per scenario. The automated test repeats
20 replays per scenario from freshly recorded traces (40 replays) with the same
result.

Not verified: no real payment provider and no network path; the replay supplies
recorded references, so reference stability is a property of the recording.

---

## Phase 4 — timing forks, comparison, fixed handler

**Goal:** explore changed payment timing, compare divergent runs as a normal
operation, and stop duplicate order writes with a fixed handler — while keeping
the buggy handler and schema for exact replay. Payment idempotency (charging
once) is explicitly outside this phase.

### Format extension (still v1)

Fork traces carry an optional root block:

```json
"fork": {
  "parentTraceId": "trc_...",
  "overrides": [{ "attemptNumber": 1, "delayMs": 120 }]
}
```

It is optional, so every Phase 1–3 recording still validates and replays
strictly. `validateTrace` checks a non-empty parent id, a non-empty override
list, integer attempt numbers and non-negative integer delays. Strict replay
ignores the block (it describes provenance, not the run).

### What was added

- `src/cli/fork.ts` — `npm run fork`: validate the trace, attempt number, delay
  and output path, run the buggy flow with one attempt's provider response
  delayed, and write a new v1 trace carrying `fork` provenance. The delay is
  measured from the moment that attempt calls the provider, so the scheduler —
  not the CLI — decides timeout and retry.
- `src/cli/compare.ts` — `npm run compare`: print the first timeline difference,
  both runs' attempts, both runs' order writes, and each run's final order,
  charge and provider-call counts. Divergent runs exit 0.
- `src/compare.ts` — reusable `compareRuns()`, `firstTimelineDifference()` and
  `summarizeRun()` for the Phase 5 UI. `compareRuns` never throws for a
  difference; it returns structured per-run facts plus the field divergences.
- `src/checkout.ts` — `createFixedHandler`: same flow and same provider calls, but
  the order write is idempotent. The first attempt to resolve writes the order
  (`order.created`); a later attempt receives that persisted row
  (`order.reused`) instead of inserting a duplicate.
- `src/db.ts` — `migrate(db, 'fixed')` adds
  `CREATE UNIQUE INDEX orders_one_per_checkout ON orders(checkout_id)`.
  `migrate(db)` keeps the buggy Phase 1 schema exactly.
- `src/repository.ts` — `insertOrderOnce`: `INSERT ... ON CONFLICT(checkout_id)
  DO NOTHING`, then reads and returns the existing order. It journals an orders
  write only when a row was actually inserted.
- `src/replay.ts` — one recorded-run engine with three modes: strict (buggy
  handler, every request/response checked), fork (one delay override, recorded
  calls may go unused) and fixed (fixed handler + schema, original payment
  timing). Fork and fixed fail clearly when the run needs a provider response the
  recording does not contain; strict replay keeps its Phase 3 mismatch behavior.
- `src/cli/replay.ts` — `--handler fixed --out <path>` runs the fixed flow and
  writes its trace; the default strict path is unchanged apart from printing the
  provider charge count on its own line.
- `tests/phase4.test.ts` — 7 checks (23 tests total).

### Exact commands

```sh
# strict replay, buggy handler and schema (unchanged)
npm run replay -- .data/traces/duplicate.json

# fork: attempt 1 responds 120ms after it calls the provider
npm run fork -- .data/traces/duplicate.json 1 120 .data/traces/duplicate-fast.json

# compare two runs; a divergence is a normal result (exit 0)
npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fast.json
npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fixed.json

# fixed handler, original trace input and payment timing
npm run replay -- .data/traces/duplicate.json --handler fixed --out .data/traces/duplicate-fixed.json
npm run replay -- .data/traces/normal.json --handler fixed --out .data/traces/normal-fixed.json
```

`fork` takes exactly four arguments. The attempt must be an integer ≥ 1 and must
appear in the recording; the delay is an integer ≥ 0 ms; the output path may not
resolve to the source trace (case-insensitive on Windows). `--out` is only
accepted with `--handler fixed`. Every command opens a new database and prints
its path.

### Verification (2026-12-08, fresh database per case)

| Case | Result |
| --- | --- |
| `npm run check` | exit 0; **23 pass, 0 fail** |
| Strict duplicate, buggy handler | exit 0; 12 events, 2 provider calls, **2 charges, 2 orders** |
| Fork duplicate, attempt 1 → 120 ms | exit 0; 6 events (0–120 ms), no `client.timeout`, **1 charge, 1 order**, 1 recorded call unused |
| Fixed duplicate timing | exit 0; 12 events, **2 charges, 1 order**; attempts #1 (`pay_001`, timed out at 400) and #2 (`pay_002`) |
| Fixed normal timing | exit 0; 6 events, **1 charge, 1 order**, 1 attempt |
| Strict replay of the fork trace | exit 0; `Replay matches the recording`; 1 charge, 1 order |
| Compare duplicate vs fork | exit 0; first difference `events[2]` (`client.timeout` at 400ms vs `provider.charged` at 120ms); orders A 2 / B 1; charges A 2 / B 1 |
| Compare duplicate vs fixed | exit 0; first difference `events[11]` (`order.created` vs `order.reused`); orders A 2 / B 1; charges A 2 / B 2 |
| Source traces after every command | byte-for-byte unchanged; SHA-256 normal `2b68006a…15d1`, duplicate `89331be4…be8d` before and after |

In the fixed duplicate trace both attempts resolve to the same persisted order:

```
Persisted order: ord_613828a1d326 attempt 2 charge pay_002
  670ms order.created: ord_613828a1d326 from attempt 2
  900ms order.reused: ord_613828a1d326 from attempt 1 (existing order reused)
Orders: 1; Charges: 2; Attempts: 2
```

The fixed database has one `orders` row and only one orders write in the
journal. Automated checks also cover: fork refusing to overwrite its source,
fork failing with `the run needs a provider response the recording cannot
supply: attempt 2 called the provider after 1 recorded call(s)`, an unrecorded
fork attempt, and a direct `insertOrderOnce` second call returning the existing
row with no second journal write.

Fixed traces are comparison artifacts: strict replay always uses the buggy
handler, so strictly replaying a fixed trace reports a divergence by design.
Fork traces are ordinary v1 traces and do replay strictly.

---

## Phase 5 — browser demo

**Goal:** make the existing replay, fork and comparison modules explorable in a
browser, without changing the CLI behaviour or adding dependencies.

### What was added

- `npm run demo:web` — starts a local server on **http://127.0.0.1:4173** and
  prints the recording, counts, export path and both test commands. It uses
  `node:http` only; static assets live in `src/web/`. Set `DEMO_PORT` to use a
  different port (deliberately not `PORT`, which shells and hosts often preset).
- Startup bootstraps `.data`: if `.data/traces/duplicate.json` is missing it
  records the synthetic duplicate scenario into a fresh SQLite database and
  writes the trace; otherwise it loads the existing trace. It also regenerates
  `.data/exports/regression-duplicate.test.ts` from the pinned recording.
- `src/web/view.ts` — JSON-safe run views (events with phases, provider calls,
  persisted orders, attempts, order writes) and comparison views used by both
  the page and its tests.
- `src/web/server.ts` — `/api/state`, `POST /api/fork`, `POST /api/fixed` and
  `GET /api/export`. Every action runs against a new SQLite database and always
  compares with the same in-memory pinned original recording, so the original
  stays on screen and a fork can never become the input to the fix.
- `src/web/index.html`, `src/web/app.js`, `src/web/styles.css` — the page. It
  shows the original timeline alongside the latest comparison, separate counts
  for persisted orders and simulated charges, the first timeline difference
  highlighted in the aligned timelines, and the order-write lists for both runs.
- `src/web/export-test.ts` — emits a runnable `node:test` file with the trace
  embedded as `FIXTURE` and a `REPLAY_HANDLER` switch. The page serves it as a
  download and shows the exact fixed/buggy commands.
- `tests/web.test.ts` — 4 checks (27 tests total): empty-`.data` bootstrap and
  initial view, fork/fixed after a fork with invalid-delay errors, export
  headers/content, and running the exported artifact in both handler modes.

### Actions and validation

| Action | Behaviour |
| --- | --- |
| Fork timing | Delay defaults to **120 ms**, editable. At 120 ms: 1 order, 1 charge, no retry. Whole integers 0–600000 only; the server returns 400 with a readable message and the page also validates locally. |
| Replay with the fix | Always the pinned original recording and its payment timing. 1 order, 2 charges; the late attempt reuses the retry-created order. |
| Export regression test | Downloads `.data/exports/regression-duplicate.test.ts` with the fixture embedded and the one-order assertion. |

A fork targets attempt 1 and runs the buggy handler. `POST /api/fork` accepts
`{"delayMs":120}`; `POST /api/fixed` takes no input. The latest comparison lives
in server memory and resets to the baseline (original vs original, no
differences) when the server restarts. Reloading the page shows the server's
current latest comparison while the original panel stays pinned.

### Exact commands

```sh
npm run demo:web
# open http://127.0.0.1:4173

# exported test, from the project root (passes)
node --test .data/exports/regression-duplicate.test.ts

# same artifact against the buggy handler (fails the one-order assertion)
REPLAY_HANDLER=buggy node --test .data/exports/regression-duplicate.test.ts
```

The exported file imports `../../src/replay.ts` and `../../src/trace.ts`, so keep
it two levels below the project root (the server's copy is already there) or
adjust those two imports after downloading it elsewhere.

### Verification (2026-12-08, server at 127.0.0.1:4173)

| Check | Result |
| --- | --- |
| `npm run check` | exit 0; **27 pass, 0 fail** |
| Automated empty-`.data` bootstrap | trace generated, `trc_...`, 2 orders, 2 charges, 2 provider calls; baseline latest comparison |
| Initial page | original timeline 0–900 ms with timeout 400, retry 550, charges at 670/900, orders at 670/900; 2 persisted orders and 2 simulated charges in separate counts; baseline shows no difference |
| Fork timing at 120 ms (browser) | 1 order, 1 charge; no `client.timeout` in B; first difference `events[2]` (`client.timeout` vs `provider.charged`), highlighted |
| Invalid delay `1.5` (browser) | readable page error `Enter a whole number of milliseconds (0 or more).`; latest comparison untouched |
| Replay with the fix (browser) | 1 order, 2 charges; first difference `events[11]` (`order.created` vs `order.reused`); late attempt reuses the retry order; only one orders insert (670 ms); original still 2 orders / 2 charges |
| `GET /api/export` | 200, `text/typescript; charset=utf-8`, `attachment; filename="regression-duplicate.test.ts"`, 9269 bytes, fixture and handler switch present |
| Downloaded artifact, fixed | exit 0; `✔ duplicate checkout persists one order (fixed handler)` |
| Downloaded artifact, buggy | exit 1; `AssertionError: one logical checkout must persist exactly one order`, `2 !== 1` |
| Browser console/network | no console messages; page, styles, script, state, fork, fixed and export requests all 200 |

The server was left running with `npm run demo:web` at
**http://127.0.0.1:4173** (listener PID recorded at startup). Nothing was
deployed; the server binds loopback only.

## Phase 6 — clean-checkout documentation and verification

**Goal:** make `README.md` usable from a clean checkout and prove that its
install, launch, demo-action and exported-test commands work with no existing
`.data/` or `node_modules/`.

### What changed

- `README.md` rewritten around a clean checkout: supported Node version
  (**24+**, tested **24.23.0**), exact `npm install` and `npm run demo:web`
  commands, the localhost URL, and `npm run check` as the install check.
- Added a walkthrough of the original duplicate failure, the 120 ms fork and the
  fix under the original timing, with persisted-order / simulated-charge /
  attempt counts for all three runs.
- Added the reproducibility explanation: virtual clock (`VirtualScheduler`),
  recorded provider responses (`ReplayPaymentProvider`), a fresh SQLite database
  per run, and bijective ID normalization.
- Documented the exported regression test from `.data/exports/`, with POSIX and
  Windows PowerShell commands, the downloaded-copy workflow, and the expected
  fixed/buggy results.
- No runtime code changed in this phase.

### Clean-checkout verification (2026-12-08)

Base commit `059ea53`. The project was cloned into `.data/clean-checkout` (a Git
clone contains no `.data/` or `node_modules/`) and driven with the README
commands. Node 24.23.0 and npm 11.21.3 were supplied by the original workspace's
`.tools/node`; the clean clone itself had no `.tools/`.

| Check | Result |
| --- | --- |
| Clone contents | HEAD `059ea53`; no `.data`, no `node_modules`, no `.tools` |
| `npm install` | exit 0; added 3 packages |
| `npm run check` | exit 0; **27 pass, 0 fail** |
| Launch on an empty `.data` | `DEMO_PORT=4180 npm run demo:web`; log reported the duplicate recording **generated at startup**; wrote `.data/traces/duplicate.json` and `.data/exports/regression-duplicate.test.ts` |
| Initial `/api/state` | 2 orders, 2 charges, 2 provider calls, 2 attempts; latest comparison `baseline` with no difference |
| Initial page (browser) | original counts `2 / 2 / 2 / 2`; comparison A 2 orders / 2 charges, B 2 orders / 2 charges |
| Fork timing 120 ms (API and browser) | 1 order, 1 charge, 1 attempt, no `client.timeout`; first difference `events[2]`, highlighted row 3; original still 2 / 2 |
| Replay with the fix (API and browser) | 1 order, 2 charges, 2 attempts; first difference `events[11]` (`order.created` vs `order.reused`); late attempt reuses the retry-created order; one insert write at 670 ms; original still 2 / 2 |
| Invalid delays (`-1`, `1.5`, `abc`, `600001`) | HTTP 400 with `delayMs must be a whole number between 0 and 600000 milliseconds` |
| `GET /api/export` | 200, `text/typescript; charset=utf-8`, `attachment; filename="regression-duplicate.test.ts"`; embedded `FIXTURE` and `REPLAY_HANDLER` switch present |
| Server copy, fixed | `node --test .data/exports/regression-duplicate.test.ts` exit 0; `✔ duplicate checkout persists one order (fixed handler)` |
| Server copy, POSIX buggy | `REPLAY_HANDLER=buggy node --test .data/exports/regression-duplicate.test.ts` exit 1; `2 !== 1` one-order assertion |
| Downloaded copy | `curl` of `/api/export` into `.data/exports/downloaded-regression.test.ts`; fixed exit 0, buggy exit 1 with the same assertion |
| Windows PowerShell buggy | `$env:REPLAY_HANDLER = "buggy"; node --test .data/exports/downloaded-regression.test.ts` exit 1; same `2 !== 1` assertion |
| Browser console/network | no console messages; page, styles, script, state, fork and fixed requests all 200 |

Verification used port **4180** via the documented `DEMO_PORT` override because
the Phase 5 preview on 4173 was still serving. Afterward the 4180 server was
stopped and the temporary clone removed; the original demo remains on 4173.

## Open issues

1. **The duplicate is intentional.** The buggy handler and schema stay for
   strict replay and the duplicate demo; `createBuggyHandler` and `src/db.ts`
   carry comments saying so. The fixed handler/schema are a separate path.
2. **The provider charges per request** with no idempotency key, which is why
   `pay_001` and `pay_002` both exist. Part of the bug surface.
3. **Trace format v1 is now an input format.** Additive fields are acceptable;
   any semantic change needs a version bump and a migration decision. The replay
   reads v1 only and validates before opening a database.
4. **Traces are local files.** The record CLI writes wherever it is pointed; the
   examples use gitignored `.data/`. Nothing is uploaded.
5. **The record CLI stores the database file name, not its path.** The path is
   printed at record time and lives under `.data/`.
6. **No provider failure mode** (declined card) — only timing is simulated.
7. **Project-local Node is machine-specific** and gitignored.
8. **Replay uses recorded payment responses.** A later fix that allocates
   references differently from the recording will need a trace version bump or
   an explicit normalization decision; both current scenarios use `pay_001` and
   `pay_002`.
9. **Replay drains past `runUntilMs` only by a bounded horizon**
   (`maxAttempts * (timeout + retry) + longest delay`) so a tampered timeout
   cannot hang the virtual clock. A trace whose recorded work ends after its
   `runUntilMs` is rejected as invalid input.
10. **Payment idempotency is unresolved.** The fixed run persists one order but
    still makes two charges (`pay_001`, `pay_002`). Charging once is a later
    phase and needs an idempotency key at the provider boundary.
11. **Fixed traces are not strict-replayable by design.** Strict replay keeps
    the buggy handler; a fixed trace is meant for `npm run compare`.
12. **Compare aligns events by position.** It reports the first event-level
    difference rather than a semantic alignment of attempts; the demo aligns
    timelines by position and highlights the first differing event.
13. **The demo's latest comparison is in server memory.** It is shared by every
    local viewer and resets to the baseline on restart; only the pinned original
    is durable (the trace file).
14. **The exported artifact has relative imports.** It is runnable where the
    server writes it, `.data/exports/`, which keeps it two levels below the
    project root. A copy downloaded elsewhere must adjust its two imports.

---

## Resuming

```sh
cd checkout-replay
bash scripts/install-node.sh            # only if node is missing
export PATH="$PWD/.tools/node:$PATH"    # this machine
npm install
npm run check
npm run record:duplicate
npm run trace:validate -- .data/traces/duplicate.json
npm run replay -- .data/traces/duplicate.json
npm run fork -- .data/traces/duplicate.json 1 120 .data/traces/duplicate-fast.json
npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fast.json
npm run replay -- .data/traces/duplicate.json --handler fixed --out .data/traces/duplicate-fixed.json
npm run demo:web                      # http://127.0.0.1:4173
```

Start every later phase by reading this file, then `README.md`, then
`src/trace.ts` (format + validation), `src/scenarios.ts` (execution + trace
assembly), `src/checkout.ts` (buggy + fixed handlers), `src/db.ts` (buggy +
fixed schema), `src/replay.ts` (strict/fork/fixed execution + recorded
provider), `src/compare.ts` (normalization, `compareRuns`, divergence
reporting), `src/cli/fork.ts` and `src/cli/compare.ts` (Phase 5 UI entry
points).
