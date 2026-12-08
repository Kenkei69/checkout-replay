# PROJECT_STATUS

Handover document for the request-replay project. Read this first, then
`README.md`. Update it at the end of every phase.

- **Project folder:** `checkout-replay/`
- **Phase:** 2 complete — versioned trace recording for both scenarios.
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
| 3 — Fix (not started) | Make checkout idempotent, stop the duplicate, replay a recorded trace | Pending |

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

**The bug is intentional.** `createBuggyHandler` (in `src/checkout.ts`) is the
single handler for both scenarios. `orders` has no `UNIQUE(checkout_id)`. Do not
fix either before the Phase 3 demo.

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
`scenario.checkout.id`, attempt ids, order ids, charge ids, and
`database.fileName`. Charge references (`pay_001`, `pay_002`), provider call ids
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
# any path / scenario:
node src/cli/record.ts <normal|duplicate> <output.json>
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

Not verified: no HTTP/browser surface (CLI only), no replay of a trace yet (that
is Phase 3), and no real payment provider.

---

## Inputs Phase 3 can use for deterministic replay

Everything needed to reproduce a run is inside the trace:

- `scenario.input` — the synthetic cart (amount, currency, line item, customer).
- `scenario.settings` — client timeout (400 ms), retry delay (150 ms), max
  attempts (2), run-until (10 000 ms), and the provider behaviour
  (`prompt` / `late-success`).
- `provider.calls[].request` — per-attempt `amount`, `delayMs` and
  `requestedAtMs`; these delays are what make the duplicate happen, so a replay
  scheduler should use them rather than re-deriving from the behaviour name.
- `events` — ordered boundaries with `seq` + virtual `atMs`, to assert replay
  timing.
- `database.writes` and `database.finalState` — expected writes and persisted
  rows to compare a replay against.
- `summary` — the expected outcome (`settled`, order count, duplicate flag).

Replay should treat `metadata.traceId`, `scenario.checkout.id`, attempt ids,
order ids, charge ids and `database.fileName` as fresh per run, and compare the
stable fields (timings, order, kinds, references, counts). Phase 3's fix will
change `summary.orderCount` for the duplicate scenario, so replay comparisons
should read the expected outcome from the trace rather than hard-coding 2.

---

## Open issues

1. **The duplicate is intentional.** Do not "clean it up" before the Phase 3
   demo; `createBuggyHandler` and `src/db.ts` carry comments saying so.
2. **The provider charges per request** with no idempotency key, which is why
   `pay_001` and `pay_002` both exist. Part of the bug surface.
3. **Trace format v1 is now an input format.** Additive fields are acceptable;
   any semantic change needs a version bump and a migration decision.
4. **Traces are local files.** The record CLI writes wherever it is pointed; the
   examples use gitignored `.data/`. Nothing is uploaded.
5. **The record CLI stores the database file name, not its path.** The path is
   printed at record time and lives under `.data/`.
6. **No provider failure mode** (declined card) — only timing is simulated.
7. **Project-local Node is machine-specific** and gitignored.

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
```

Start every later phase by reading this file, then `README.md`, then
`src/trace.ts` (format + validation), `src/scenarios.ts` (execution + trace
assembly), `src/checkout.ts` (flow + handler) and `src/db.ts` (schema).
