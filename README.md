# Checkout Replay

**One checkout. Two orders. The first payment finally answered.**

Checkout Replay is a local debugger for a checkout that retries after a payment timeout. It records the failure, lets you change the timing, and replays the original conditions against a fix. The same recording can become a regression test.

**TypeScript · Node.js 24+ · SQLite · Simulated payments**

**[Open the live demo →](https://checkout-replay.onrender.com/)**

[Follow the incident](#the-timeout-that-kept-running) · [How replay works](#how-replay-works) · [Export a regression test](#keep-the-failure-as-a-test) · [Run locally](#run-locally)

## Live demo

Open **https://checkout-replay.onrender.com/** in your browser. No sign-in is needed, and the demo uses simulated payments only.

Each visitor gets their own comparison, held in memory for the visit. The free instance sleeps after 15 minutes without traffic, so the first request can take up to a minute to wake it.

## Run locally

Run these commands from the repository root with Node.js 24+ and npm.

```sh
npm install
npm run demo:web
```

Then open `http://127.0.0.1:4173` in your browser. The left panel pins the original checkout. The right panel shows what changes when you fork the timing or apply the fix. On first launch, the server creates the synthetic recording and test export under `.data/`.

The demo uses a loopback server, a local SQLite database, and simulated payments. It requires zero API keys. Set `DEMO_PORT` to use a different port. Run `npm run check` for the typecheck and test suite.

## The timeout that kept running

The customer submits one checkout. At **400 ms**, the client runs out of patience and schedules a retry. The first attempt keeps waiting for the provider. The retry finishes at **670 ms** and writes an order. Then, at **900 ms**, the first attempt finally gets a response and writes another order for the same checkout ID.

```mermaid
sequenceDiagram
    participant C as Checkout flow
    participant P as Simulated provider
    participant D as SQLite
    C->>P: 0 ms · Start attempt 1
    Note over C: 400 ms · Client times out
    C->>P: 550 ms · Retry with the same checkout ID
    P-->>C: 670 ms · Attempt 2 succeeds
    C->>D: Insert order A
    P-->>C: 900 ms · Attempt 1 succeeds late
    C->>D: Insert order B for the same checkout
```

Both attempts use the same checkout ID. The original handler inserts an order on every successful response, and its schema allows both inserts.

## What if the first payment answered sooner?

Select **Fork timing** and use **120 ms**. The first payment now answers before the 400 ms deadline, so checkout completes in one attempt. The comparison highlights the first divergence: the recording reaches a timeout, while the fork receives a payment response.

## Fix the order write and keep the original timing

Select **Replay with the fix**. The first response still takes 900 ms, and the retry still creates an order at 670 ms. This time SQLite enforces one order per checkout ID. When attempt 1 finally succeeds, the handler reuses the retry’s order.

```mermaid
flowchart TD
    A["Successful payment response"] --> B["Insert with unique checkout ID"]
    B --> C{"Order inserted?"}
    C -->|Yes| D["Return the new order"]
    C -->|Already exists| E["Return the existing order"]
```

| Run | Attempts | Persisted orders | Simulated charges |
| --- | ---: | ---: | ---: |
| Original timeout and retry | 2 | **2** | 2 |
| Fork with the first response at 120 ms | 1 | **1** | 1 |
| Fixed handler under the original timing | 2 | **1** | 2 |

The fix makes **order creation** idempotent. Payment idempotency is outside this project’s scope, so the fixed replay still shows both simulated charges.

## Keep the failure as a test

Select **Export regression test** to download a Node test with the original trace embedded. The demo server also writes a runnable copy to *.data/exports/regression-duplicate.test.ts*. Keep a downloaded copy at that path so its relative imports resolve.

```sh
node --test .data/exports/regression-duplicate.test.ts
REPLAY_HANDLER=buggy node --test .data/exports/regression-duplicate.test.ts
```

<details>
<summary>Windows PowerShell</summary>

```powershell
node --test .data/exports/regression-duplicate.test.ts
$env:REPLAY_HANDLER = "buggy"
node --test .data/exports/regression-duplicate.test.ts
Remove-Item Env:REPLAY_HANDLER
```

</details>

The fixed handler passes. The buggy handler fails the same assertion with `2 !== 1`. One logical checkout must persist exactly one order.

## How replay works

```mermaid
flowchart LR
    A["Record a checkout"] --> B["Versioned JSON trace"]
    B --> C["Replay with virtual time"]
    C --> D["Read fresh SQLite state"]
    D --> E["Compare and export"]
```

The trace captures checkout inputs, provider calls and their response times, application events, database writes, and the final rows read from SQLite.

- **Virtual time** drives timeouts and responses independently of machine speed. [Scheduler](src/scheduler.ts)
- **Recorded responses** feed the actual checkout flow. Strict replay checks each provider request against the trace, including its attempt number, amount, and virtual request time. [Replay engine](src/replay.ts)
- **Fresh SQLite state** comes from re-executing the handler. Comparison normalizes generated IDs while preserving their relationships, event order, timestamps, and payment references. [Comparison](src/compare.ts)
- **Versioned traces** include sequence numbers so events at the same virtual millisecond retain their order. [Trace format](src/trace.ts)

## Explore from the terminal

Run these in order to record the original, verify it, and compare both alternate runs.

```sh
npm run record:duplicate
npm run replay -- .data/traces/duplicate.json
npm run fork -- .data/traces/duplicate.json 1 120 .data/traces/duplicate-fast.json
npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fast.json
npm run replay -- .data/traces/duplicate.json --handler fixed --out .data/traces/duplicate-fixed.json
npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fixed.json
```

| Where to look | What it shows |
| --- | --- |
| [Checkout flow and handlers](src/checkout.ts) | How the retry races the original attempt |
| [SQLite schema](src/db.ts) and [repository](src/repository.ts) | How the fixed write enforces one order per checkout |
| [Recording and scenarios](src/scenarios.ts) | How a run becomes a trace |
| [Browser demo](src/web/) | How the pinned original and comparison are displayed |
| [Tests](tests/) | How replay, fork, and exported test behavior are verified |
| [Project status](PROJECT_STATUS.md) | Build phases, design decisions, and verification history |

<details>
<summary>Optional local Node setup</summary>

If Node.js 24+ is unavailable on your PATH, use the included installer from a Bash shell.

```sh
bash scripts/install-node.sh
export PATH="$PWD/.tools/node:$PATH"
```

For PowerShell, after installing with the Bash script, use `$env:PATH = "$PWD\.tools\node;$env:PATH"`.

</details>
