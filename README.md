# checkout-replay

A small local checkout app that reproduces a **duplicate order after a payment
timeout retry**, then lets you explore the same checkout with different payment
timing and with a fixed order handler.

Everything runs on this machine: SQLite through `node:sqlite`, a simulated
payment provider, no accounts, no credentials, no real payments and no
deployment.

## Requirements

- **Node.js 24 or newer** (tested with **24.23.0**, the version in `engines`).
  Node 24 provides `node:sqlite` and runs the TypeScript sources directly, so
  there is no build step.
- npm (installed with Node).
- No database server, native modules, API keys or network calls.

If `node --version` is below 24, install a newer Node before continuing. On the
machine where this project was built, Node is not installed system-wide: a
project-local copy can be fetched with `bash scripts/install-node.sh` and added
to the path (Git Bash):

```sh
export PATH="$PWD/.tools/node:$PATH"
```

On Windows PowerShell the equivalent is:

```powershell
$env:PATH = "$PWD\.tools\node;$env:PATH"
```

That `.tools/` directory is gitignored, so it exists only in the original
workspace, not in a fresh clone.

## Quick start (clean checkout)

From the checkout root:

```sh
npm install
npm run demo:web
```

Then open **http://127.0.0.1:4173**.

`npm install` installs only the TypeScript dev dependencies. On the first start
with an empty `.data/` directory, the demo records the synthetic duplicate
scenario, saves `.data/traces/duplicate.json` and writes the regression test to
`.data/exports/`. Later starts load that recording, so the original run is
stable between restarts.

To use another port (for example while 4173 is already in use):

```sh
DEMO_PORT=4180 npm run demo:web
```

Windows PowerShell:

```powershell
$env:DEMO_PORT = 4180
npm run demo:web
```

The server binds `127.0.0.1` only. Stop it with `Ctrl+C`.

### Verify the install

```sh
npm run check
```

This runs the strict typecheck and all 27 automated tests (checkout flow, trace
recording, replay, fork/compare, fixed handler and the browser demo). It should
exit 0 with `pass 27, fail 0`.

## What the demo shows

The page pins the original duplicate run on the left and puts the latest
comparison beside it. Persisted orders (rows in SQLite) and simulated charges
(provider charges) are counted separately.

### 1. The original failure

The `duplicate` recording has one checkout id, a 400 ms client deadline, and a
retry that reuses the same checkout id. Attempt 1's provider response takes
900 ms, so it arrives after the client has already given up:

```
   0 ms  attempt 1 starts and charges
 400 ms  client timeout; retry scheduled
 550 ms  attempt 2 starts with the same checkout id
 670 ms  pay_002 confirms; order A is inserted
 900 ms  pay_001 (attempt 1) finally confirms; order B is inserted
```

The handler never cancels the abandoned attempt, the insert is unconditional,
and `orders` has no uniqueness constraint on `checkout_id`. Both rows persist.

| Original duplicate run | Count |
| --- | --- |
| Persisted orders | **2** |
| Simulated charges | **2** |
| Attempts / provider calls | 2 / 2 |

Both orders share the same checkout id but have different order ids and payment
references (`pay_001`, `pay_002`).

### 2. Fork timing to 120 ms

In **Fork timing**, change the first payment response delay from 120 ms (the
default) to any whole number of milliseconds. At 120 ms, attempt 1's charge
confirms well inside the 400 ms deadline. There is no client timeout and no
retry, so the checkout writes exactly one order and one charge:

| Fork at 120 ms | Count |
| --- | --- |
| Persisted orders | **1** |
| Simulated charges | **1** |
| Attempts / provider calls | 1 / 1 |

The first timeline difference against the original is `events[2]`: the original
has `client.timeout` at 400 ms, the fork has `provider.charged` at 120 ms. The
page highlights that row. This is a timing change only; it does not fix a late
response that still arrives after a timeout.

### 3. Replay with the fix, under the original timing

**Replay with the fix** always uses the original recording and its original
payment timing (900 ms for attempt 1, 120 ms for attempt 2), even after you fork.
The fixed handler keeps the checkout flow but makes the order write idempotent:
the fixed schema has a unique `checkout_id`, and a second resolution reads and
reuses the existing order instead of inserting another.

Attempt 2 still creates order A at 670 ms. At 900 ms, attempt 1's late response
finds that order and reuses it (`order.reused`), so both charges exist but only
one order is persisted:

| Fixed handler, original timing | Count |
| --- | --- |
| Persisted orders | **1** |
| Simulated charges | **2** |
| Attempts / provider calls | 2 / 2 |

The first timeline difference is `events[11]`: the original inserts a second
order, the fix reuses the order created by the retry. Charging once (payment
idempotency) is out of scope, so the two charges remain.

### Summary

| Run | Persisted orders | Simulated charges | Attempts |
| --- | --- | --- | --- |
| Original duplicate | 2 | 2 | 2 |
| Fork timing to 120 ms | 1 | 1 | 1 |
| Fix under original timing | 1 | 2 | 2 |

Use **Replay with the fix** after a fork to confirm it still starts from the
pinned original: the original panel never changes.

## Why replay is reproducible

Three properties make the runs repeatable and comparable:

- **Virtual time.** `src/scheduler.ts` is a virtual clock. Timers are registered
  on it and only `runUntil()` advances time; nothing sleeps on the wall clock.
  A 900 ms provider delay is executed instantly and at exactly 900 ms, so
  timeout and retry ordering cannot depend on machine speed.
- **Recorded provider responses.** `ReplayPaymentProvider` in `src/replay.ts`
  serves the provider calls from the trace instead of simulating a new provider.
  Each call is matched by attempt number, amount and requested-at time, and its
  recorded reference (`pay_001`, `pay_002`) is delivered at the recorded
  `chargedAtMs`. The fix therefore sees the same slow first response as the
  original, not a fresh 120 ms response.
- **A fresh SQLite database per run.** Every replay, fork and fixed run creates
  a new database file and migrates it from scratch. Final rows are read back
  from SQLite (not from the handler's assumptions) and compared with the
  recording. IDs that intentionally vary per run are normalized bijectively;
  timings, event order and payment references stay exact.

The demo's latest comparison is kept in server memory and resets to the baseline
(original vs original) when the server restarts. The pinned original recording
is the durable part.

## Running the exported regression test

The **Export regression test** action downloads
`regression-duplicate.test.ts`. The server also keeps a ready-to-run copy at
`.data/exports/regression-duplicate.test.ts` after it starts. That location is
important: the file imports `../../src/replay.ts` and `../../src/trace.ts`, so it
must stay two directory levels below the project root.

From the project root, with the demo having run at least once (POSIX shell, Git
Bash, macOS or Linux):

```sh
# fixed handler: passes
node --test .data/exports/regression-duplicate.test.ts

# buggy handler: fails the one-order assertion
REPLAY_HANDLER=buggy node --test .data/exports/regression-duplicate.test.ts
```

The same commands in **Windows PowerShell**. The buggy handler needs the
environment variable set for the child process:

```powershell
# fixed handler: passes
node --test .data/exports/regression-duplicate.test.ts

# buggy handler: fails the one-order assertion
$env:REPLAY_HANDLER = "buggy"
node --test .data/exports/regression-duplicate.test.ts
Remove-Item Env:REPLAY_HANDLER
```

`REPLAY_HANDLER` unset (or any value other than `buggy`) runs the fixed handler.
The fixed run prints `✔ duplicate checkout persists one order (fixed handler)`
and exits 0. The buggy run exits 1 with:

```
AssertionError [ERR_ASSERTION]: one logical checkout must persist exactly one order
2 !== 1
```

The file embeds the trace fixture, so it does not need the original JSON trace.
It does need the project sources for the replay engine.

### Running a downloaded copy

A browser download normally lands in `Downloads/`. To run that downloaded file
at the documented location:

```sh
mkdir -p .data/exports
mv ~/Downloads/regression-duplicate.test.ts .data/exports/regression-duplicate.test.ts
node --test .data/exports/regression-duplicate.test.ts
```

On Windows PowerShell, saving the file as
`.data\exports\regression-duplicate.test.ts` from the browser's download dialog
achieves the same thing; or move it:

```powershell
New-Item -ItemType Directory -Force .data\exports | Out-Null
Move-Item "$HOME\Downloads\regression-duplicate.test.ts" ".data\exports\regression-duplicate.test.ts"
node --test .data/exports/regression-duplicate.test.ts
```

If you rename the file, update the path in the command. If you move it
elsewhere, adjust the two relative imports to point at `src/replay.ts` and
`src/trace.ts`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run demo:web` | Local browser demo on `http://127.0.0.1:4173` (`DEMO_PORT` to override) |
| `npm run demo:normal` | Provider answers in time: **one** order |
| `npm run demo:duplicate` | Timeout, retry, then the late response: **two** orders |
| `npm run record:normal` | Record a normal run to `.data/traces/normal.json` |
| `npm run record:duplicate` | Record a duplicate run to `.data/traces/duplicate.json` |
| `npm run trace:validate -- <path>` | Validate a trace file at runtime |
| `npm run replay -- <path>` | Replay a saved trace against a fresh database |
| `npm run fork -- <path> <attempt> <delayMs> <out>` | Re-run with one attempt's provider delay changed |
| `npm run compare -- <a> <b>` | Show the first difference, attempts, order writes and counts |
| `npm run replay -- <path> --handler fixed --out <path>` | Fixed handler: one order per checkout, charges per attempt |
| `npm test` | Automated checks |
| `npm run typecheck` | Strict TypeScript, no emit |
| `npm run check` | Typecheck + tests |

Every demo invocation writes a new database file
(`.data/<scenario>-<timestamp>-<pid>.sqlite`) and prints the virtual timeline,
attempts, provider charges and the orders found for the checkout id. Expected
order counts are never passed into the scenario; the CLI and tests read whatever
the flow wrote.

Sample duplicate output:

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

## The two recorded scenarios

| Scenario | Provider timing | Client | Result |
| --- | --- | --- | --- |
| `normal` | every attempt answers in 120 ms | 400 ms deadline not reached | one order |
| `duplicate` | attempt 1 answers at 900 ms, attempt 2 in 120 ms | attempt 1 times out at 400 ms, retries at 550 ms with the **same checkout id** | two orders for that checkout id |

## Trace recording

`npm run record:duplicate` runs the real checkout flow in a fresh SQLite
database (`.data/record-<scenario>-<timestamp>-<pid>.sqlite`), waits until the
scheduler has drained — including attempt 1's late 900 ms response — then reads
the final rows back from SQLite and writes a validated JSON trace.

The trace format is `checkout-replay.trace`, version `1`:

| Section | Contents |
| --- | --- |
| `metadata` | `traceId`, wall-clock `recordedAt`, generator, clock description |
| `scenario` | name, label, summary, synthetic cart `input`, logical `checkout` id, effective `settings` (400 ms timeout, 150 ms retry, 2 attempts, provider timing) |
| `provider.calls` | each request (attempt, amount, delay, requested-at) and response (`pay_...` reference, captured-at) |
| `events` | application boundaries, each with a monotonically increasing `seq` and a virtual `atMs` |
| `database.writes` | journal of domain writes: `seq`, `atMs`, table, insert/update, key |
| `database.finalState` | checkout, attempts, charges and orders **queried from SQLite** after the run |
| `summary` | client outcome, attempt/timeout counts, provider calls, persisted order count, `duplicate` |

`seq` is authoritative when timestamps tie. Timestamps are virtual milliseconds
from checkout start; `metadata.recordedAt` is the only wall-clock value. The
SQLite `events` table is still written for the demo timeline; the trace's events
come from the recorder at the same call sites.

Generated IDs are intentionally fresh on every run: `metadata.traceId`, the
checkout id, attempt ids, order ids, charge ids and the database file name.
Payment references (`pay_001`, `pay_002`), charge ids, timings, event order and
outcomes are deterministic. `npm run trace:validate -- <path>` re-checks a file
and exits 1 with a specific message for malformed JSON, a missing field, an
inconsistent summary, or an unsupported format/version.

Traces are local files written where you point the command (examples use the
gitignored `.data/`). Nothing is uploaded.

## How it fits together

```
checkout id (chk_...) --- attempt 1 ---> provider charge (pay_001)
        |                      \--> client timeout at 400ms
        |                                     |
        +--- attempt 2 ------> provider charge (pay_002) --> order
                                              |
                     attempt 1 answers at 900ms --> order (duplicate)
```

- `src/scheduler.ts` — virtual clock; only `runUntil()` advances time.
- `src/provider.ts` — simulated provider; its behaviour decides each delay and
  records every charge against the checkout id.
- `src/checkout.ts` — client flow (one checkout id, timeout, retry with the same
  id), `createBuggyHandler` and `createFixedHandler`.
- `src/repository.ts` / `src/db.ts` — SQLite schema and queries. `orders` has no
  `UNIQUE(checkout_id)` in the buggy schema; the fixed schema adds it and
  `insertOrderOnce` reuses an existing row.
- `src/scenarios.ts`, `src/cli/demo.ts` — scenario definitions and demo CLI.
- `src/recorder.ts`, `src/trace.ts` — trace capture, format, validation.
- `src/replay.ts` — strict, fork and fixed replay with recorded provider calls.
- `src/compare.ts` — normalized comparison and reusable run summaries.
- `src/web/` — the Phase 5 demo server, page and regression-test export.
- `tests/` — checkout, trace, replay, Phase 4 and web checks.

## The bug, briefly

The handler waits for the provider without cancelling the attempt when the
client gives up. The abandoned attempt still finishes and inserts an order; the
retry inserts another; nothing is unique per checkout id, so both are accepted.
The full explanation, plus the intended fix direction, is in `PROJECT_STATUS.md`.

The buggy handler is intentionally retained so the original failure remains
reproducible and the exported regression test can fail against it.

## Layout

```
src/
  cli/demo.ts            documented scenario command
  cli/record.ts          record a scenario to a versioned JSON trace
  cli/validate-trace.ts  validate a trace file at runtime
  cli/replay.ts          strict or fixed replay of a saved trace
  cli/fork.ts            fork one attempt's provider delay into a new trace
  cli/compare.ts         compare two runs without failing on divergence
  cli/web.ts             start the local browser demo
  compare.ts             normalized comparison + reusable compareRuns()
  replay.ts              strict/fork/fixed execution + recorded provider
  checkout.ts            client retry flow + buggy and fixed handlers
  db.ts                  SQLite schema (buggy and fixed variants)
  provider.ts            simulated provider + timing behaviours
  recorder.ts            in-memory events, writes and provider calls
  repository.ts          queries, instrumented writes, idempotent order insert
  scenarios.ts           normal / duplicate wiring, trace assembly
  scheduler.ts           virtual clock
  trace.ts               format v1, builder, validation
  web/                   demo server, views, export builder and static assets
tests/
  checkout.test.ts
  trace.test.ts
  replay.test.ts
  phase4.test.ts
  web.test.ts
scripts/install-node.sh  optional project-local Node installer (this machine)
PROJECT_STATUS.md
```
