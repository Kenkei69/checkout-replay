# checkout-replay

A small local checkout app that reproduces a **duplicate order after a payment
timeout retry**. One logical checkout id, two attempts, two confirmed orders.

Phases 1–5 of the request-replay project. Everything runs locally on SQLite with
a simulated payment provider: no accounts, no credentials, no network calls, no
real payments, no deployment.

## Requirements

- Node.js **24+** (`node:sqlite` and direct TypeScript execution are built in).
- This machine ships Bun but no `node`/`npm`. `scripts/install-node.sh` downloads
  a project-local Node into `.tools/node` (gitignored, no admin rights):

```sh
bash scripts/install-node.sh
export PATH="$PWD/.tools/node:$PATH"
npm install
```

On a machine that already has Node 24+, skip the installer and run `npm install`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run demo:normal` | Provider answers in time: **one** order |
| `npm run demo:duplicate` | Timeout, retry, then the late response: **two** orders |
| `npm run record:normal` | Record a normal run to `.data/traces/normal.json` |
| `npm run record:duplicate` | Record a duplicate run to `.data/traces/duplicate.json` |
| `npm run trace:validate -- <path>` | Validate a trace file at runtime |
| `npm run replay -- <path>` | Replay a saved trace and compare it with the recording |
| `npm run fork -- <path> <attempt> <delayMs> <out>` | Re-run with one attempt's provider delay changed; writes a fork trace |
| `npm run compare -- <a> <b>` | First timeline difference, attempts, order writes and both order counts |
| `npm run replay -- <path> --handler fixed --out <path>` | Fixed handler: one order per checkout, charges still per attempt |
| `npm run demo:web` | Browser demo on `http://127.0.0.1:4173`: fork, fixed replay, export |
| `npm test` | Automated checks for both scenarios and traces |
| `npm run typecheck` | Strict TypeScript, no emit |
| `npm run check` | Typecheck + tests |

Record any scenario to any path with the CLI directly:

```sh
node src/cli/record.ts <normal|duplicate> <output.json>
```

Every demo invocation writes a **new** database file
(`.data/<scenario>-<timestamp>-<pid>.sqlite`) and prints the virtual timeline,
attempts, provider charges, and the orders found for the checkout id. The
expected order count is never passed into the scenario; the CLI and tests read
whatever the flow wrote.

Sample output (duplicate):

```
    0ms  checkout.created     checkout chk_6fa4fe0d7775 for 2400
    0ms  attempt.started      attempt 1 charges 2400
  400ms  client.timeout       no response within 400ms; scheduling a retry ...
  550ms  retry.started        attempt 2 reuses checkout chk_6fa4fe0d7775
  550ms  attempt.started      attempt 2 charges 2400
  670ms  provider.charged     pay_002 captured for attempt 2 after 120ms
  670ms  order.created        ord_53e527faa24c from attempt 2
  670ms  checkout.completed   client settled on attempt 2
  900ms  provider.charged     pay_001 captured for attempt 1 after 900ms
  900ms  order.created        ord_ba5fc5a763a1 from attempt 1 (late duplicate)
```

## Browser demo (Phase 5)

```sh
npm run demo:web
# open http://127.0.0.1:4173
```

One command starts a local-only server (bind `127.0.0.1`, `DEMO_PORT` to
override the port). On startup it loads `.data/traces/duplicate.json`, or records
the synthetic duplicate scenario first when `.data` is empty, and writes the
exported regression test to `.data/exports/`.

The page keeps the original duplicate timeline pinned on the left and the latest
comparison beside it, with persisted orders and simulated charges counted
separately and the first differing event highlighted.

| Action | Result |
| --- | --- |
| **Fork timing** (default 120 ms, editable) | 1 order, 1 charge, no retry; the original stays visible |
| **Replay with the fix** (always the original recording) | 1 order, 2 charges; the late attempt reuses the retry-created order |
| **Export regression test** | Downloads a runnable `node:test` file with the recording embedded as a fixture |

The exported file is also kept at `.data/exports/regression-duplicate.test.ts`,
where its relative imports resolve:

```sh
node --test .data/exports/regression-duplicate.test.ts                     # passes
REPLAY_HANDLER=buggy node --test .data/exports/regression-duplicate.test.ts # fails one-order assertion
```

The demo's latest comparison is in server memory; restarting returns it to the
baseline (original vs original). Nothing is uploaded or deployed.

## The two scenarios

| Scenario | Provider timing | Client | Result |
| --- | --- | --- | --- |
| `normal` | every attempt answers in 120 ms | 400 ms deadline not reached | one order |
| `duplicate` | attempt 1 answers at 900 ms, attempt 2 in 120 ms | attempt 1 times out at 400 ms, retries at 550 ms with the **same checkout id** | two orders for that checkout id |

## Trace recording

`npm run record:duplicate` runs the real checkout flow in a **fresh SQLite
database** (`.data/record-<scenario>-<timestamp>-<pid>.sqlite`), waits until the
scheduler has drained — including attempt 1's late 900 ms response — then reads
the final rows back from SQLite and writes a validated JSON trace.

The trace format is `checkout-replay.trace`, version `1`. Version 1 has:

| Section | Contents |
| --- | --- |
| `metadata` | `traceId`, wall-clock `recordedAt`, generator, clock description |
| `scenario` | name, label, summary, the synthetic cart `input`, logical `checkout` id, effective `settings` (400 ms timeout, 150 ms retry, 2 attempts, provider timing) |
| `provider.calls` | each request (attempt, amount, delay, requested-at) and response (`pay_...` reference, captured-at) |
| `events` | existing application boundaries, each with a monotonically increasing `seq` (from 1) and a virtual `atMs` |
| `database.writes` | journal of domain writes: `seq`, `atMs`, table, insert/update, key |
| `database.finalState` | checkout, attempts, charges and orders **queried from SQLite** after the run |
| `summary` | client outcome, attempt/timeout counts, provider calls, persisted order count, `duplicate` |

`seq` is authoritative when timestamps tie (several writes share `0 ms` or
`670 ms`). Timestamps are virtual milliseconds from checkout start;
`metadata.recordedAt` is the only wall-clock value. The SQLite `events` table is
still written for the demo output; the trace's `events` come from the recorder at
the same call sites.

Recording is a local CLI concern only: no network, no upload, and traces are
written where you point the command (examples use the gitignored `.data/`).

Generated IDs are intentionally fresh on every run: `metadata.traceId`, the
checkout id, attempt ids, order ids, charge ids, and the database file name.
Charge references (`pay_001`, `pay_002`), charge ids and all timings, event order
and outcomes are deterministic. `npm run trace:validate -- <path>` re-checks a file
and exits 1 with a specific message for malformed JSON, a missing field, an
inconsistent summary, or an unsupported format/version.

## How it fits together

```
checkout id (chk_...) --- attempt 1 ---> provider charge (pay_001)
        |                      \--> client timeout at 400ms
        |                                     |
        +--- attempt 2 ------> provider charge (pay_002) --> order
                                              |
                     attempt 1 answers at 900ms --> order (duplicate)
```

- `src/scheduler.ts` — a virtual clock. Every delay runs on it, and only
  `runUntil()` moves time forward, so runs are instant and millisecond-exact.
- `src/provider.ts` — the simulated provider; its behaviour decides the delay per
  attempt and it records every charge against the checkout id.
- `src/checkout.ts` — the client flow (one checkout id, timeout, retry with the
  same id) and `createBuggyHandler`, the handler that keeps the bug.
- `src/repository.ts` / `src/db.ts` — SQLite schema and queries. `orders` has no
  `UNIQUE(checkout_id)` on purpose.
- `src/scenarios.ts`, `src/cli/demo.ts` — scenario definitions and the demo CLI.
- `src/recorder.ts`, `src/trace.ts` — trace capture, the versioned format,
  `buildTrace`, `validateTrace`/`parseTrace`.
- `src/cli/record.ts`, `src/cli/validate-trace.ts` — record and validate commands.
- `tests/checkout.test.ts`, `tests/trace.test.ts` — the automated checks.

## The bug, briefly

The handler waits for the provider without cancelling the attempt when the client
gives up. The abandoned attempt still finishes and inserts an order; the retry
inserts another; nothing is unique per checkout id, so both are accepted. The
full explanation, plus the intended fix direction, is in `PROJECT_STATUS.md`.

The buggy handler is intentionally retained for the later replay/fix demo.

## Layout

```
src/
  cli/demo.ts          documented scenario command
  cli/record.ts        record a scenario to a versioned JSON trace
  cli/validate-trace.ts  validate a trace file at runtime
  cli/replay.ts        strict or fixed replay of a saved trace
  cli/fork.ts          fork one attempt's provider delay into a new trace
  cli/compare.ts       compare two runs without failing on divergence
  cli/web.ts           start the local browser demo
  compare.ts           normalized comparison + reusable compareRuns()
  replay.ts            strict/fork/fixed execution + recorded provider
  checkout.ts          client retry flow + buggy handler
  db.ts                SQLite schema (no unique checkout id)
  provider.ts          simulated provider + timing behaviours
  recorder.ts          in-memory events, writes and provider calls
  repository.ts        queries, instrumented writes, report
  scenarios.ts         normal / duplicate wiring, trace assembly
  scheduler.ts         virtual clock
  trace.ts             format v1, builder, validation
  web/                 demo server, views, export builder and static page assets
tests/checkout.test.ts
tests/trace.test.ts
tests/web.test.ts
scripts/install-node.sh
PROJECT_STATUS.md
```
