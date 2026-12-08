# PROJECT_STATUS

Handover document for the request-replay project. Read this first, then
`README.md`. Update it at the end of every phase.

- **Project folder:** `checkout-replay/`
- **Phase:** 1 complete — local checkout + simulated provider + reproducible
  duplicate-order bug.
- **Snapshot:** 2026-12-08.
- **Runs with:** Node 24.23.0 (project-local), TypeScript 5.9, SQLite via
  `node:sqlite`. No runtime dependencies, no credentials, no network, no deploy.

---

## Phase log

| Phase | Scope | Status |
| --- | --- | --- |
| 0 — Setup | New folder, Git repo, TypeScript/Node/SQLite scaffold, deps, scripts, this file | Complete |
| 1 — Checkout replay | Checkout with timeout retry, simulated provider, two scheduler-driven scenarios, automated checks | Complete |
| 2 — Fix (not started) | Make checkout idempotent, stop the duplicate, keep the demo reproducible | Pending |

---

## Setup decisions

**New project folder.** The workspace root already held an unrelated KENKEI
storefront. This project lives entirely in `checkout-replay/` so those files are
untouched.

**Project-local Node.js.** This machine has Bun but no `node`, `npm` or `npx` —
Bun only shims `node` inside its own package scripts. The project needs a real
Node (the brief asks for Node, and `node:sqlite` keeps SQLite dependency-free),
so `scripts/install-node.sh` downloads Node 24.23.0 into `.tools/node`
(gitignored, no admin rights, nothing outside the project modified). On a machine
with Node 24+, the installer is unnecessary.

**Native TypeScript execution.** Node 24 strips types, so there is no build step
and `dist/`. `tsconfig.json` uses `erasableSyntaxOnly` + `verbatimModuleSyntax`
to guarantee everything is strip-compatible. Commands run `node src/...ts`
directly.

**SQLite through `node:sqlite`.** Built in, synchronous, no native compilation
(the usual `better-sqlite3` risk on Windows is avoided).

**Virtual scheduler.** All delays (client deadline, retry pause, provider
response) run on `VirtualScheduler`. Nothing sleeps in real time; `runUntil()`
advances the clock. Runs are instant and millisecond-exact, which makes the
duplicate reproducible instead of flaky.

**The bug is a consequence of the flow, not a flag.** The checkout id is created
once and reused by the retry and by both provider charges. The order count is
never passed into a scenario: the CLI and tests query the database and report
whatever the handler wrote. `createBuggyHandler` in `src/checkout.ts` is the
single handler used by both scenarios and is kept for the later fix demo.

**Deliberate schema flaw.** `orders` has no `UNIQUE(checkout_id)`, so the
duplicate can persist. The comment in `src/db.ts` marks this for the later fix,
which should add the constraint rather than remove the demo.

---

## Phase 1 — what was built

A local checkout app, CLI-driven:

1. `runCheckoutFlow` creates a logical `chk_...` id, starts attempt 1, and races
   it against a 400 ms client deadline.
2. On timeout it waits 150 ms and retries **with the same checkout id**.
3. `SimulatedPaymentProvider` answers after a per-attempt delay and records each
   charge against the checkout id (`pay_001`, `pay_002`).
4. The handler inserts an order after each successful charge. It never cancels
   the abandoned attempt and never reconciles a late response.
5. Every step writes to an `events` table, so the duplicate is traceable to one
   checkout id.

Schema: `checkouts`, `payment_attempts` (with `client_timed_out`),
`charges`, `orders` (with `checkout_id`, no unique key), `events`.

### Scenarios

| Name | Provider timing | Client | Orders |
| --- | --- | --- | --- |
| `normal` | 120 ms on every attempt | no timeout | 1 |
| `duplicate` | attempt 1: 900 ms; attempt 2: 120 ms | attempt 1 times out at 400 ms, retries at 550 ms | 2, same checkout id |

Both are driven only by the provider's delay table plus the shared flow; the
handler and the database are identical.

---

## Why the duplicate happens (Phase 1 bug)

With the `duplicate` timing:

1. `0 ms` — checkout `chk_...` is created; attempt 1 charges it. The provider will
   answer at 900 ms.
2. `400 ms` — the client deadline wins. The timeout is **client-side only**: the
   handler's `await provider.charge(...)` keeps waiting, and nothing marks the
   attempt cancelled. `payment_attempts.client_timed_out` is set to 1.
3. `550 ms` — the client retries with the same checkout id. The provider answers
   at 670 ms and the handler inserts order A.
4. `900 ms` — attempt 1's charge resolves. The same continuation resumes, sees a
   successful charge, and inserts order B with the same `checkout_id`.
5. `orders` has no `UNIQUE(checkout_id)`, so SQLite accepts both rows. The
   customer is charged twice (`pay_001`, `pay_002`) and owns two confirmed
   orders for one purchase.

Root cause, in three parts: an abandoned attempt is never cancelled or
reconciled, the order insert is unconditional, and the schema has no uniqueness
per logical checkout. The retry itself is reasonable; sharing one checkout id is
what makes the duplicated rows attributable to a single purchase.

Fix direction for Phase 2 (not implemented): make `placeOrder` idempotent per
checkout id, reconcile late provider responses instead of writing another order,
add `UNIQUE(checkout_id)` with conflict handling, and return the existing order
to the client. Keep `createBuggyHandler` available so the replay demo still
demonstrates the failure.

---

## Verification — commands and real results

Run from `checkout-replay/` after
`bash scripts/install-node.sh && export PATH="$PWD/.tools/node:$PATH"`.

| Command | Result (2026-12-08) |
| --- | --- |
| `bash scripts/install-node.sh` | Node v24.23.0 installed into `.tools/node` |
| `npm install` | exit 0, 3 packages (`typescript`, `@types/node`, one transitive) |
| `npm run typecheck` | exit 0, no diagnostics |
| `npm test` | 3 pass, 0 fail, ~0.45 s |
| `npm run demo:normal` | exit 0; 1 attempt, 1 charge, **1 order** |
| `npm run demo:duplicate` | exit 0; 2 attempts (1 timed out), 2 charges, **2 orders** for one `chk_...` |
| `npm run check` | exit 0 (typecheck + tests) |

Automated checks (`tests/checkout.test.ts`):

- Normal scenario: client settles on attempt 1, no retry, no timeout, exactly one
  order whose `checkout_id` matches the checkout, one provider charge.
- Duplicate scenario, repeated 3 times with a fresh database each time: retry
  happened, exactly one attempt timed out, exactly two orders, both with the same
  `checkout_id`, attempt numbers `[1, 2]`, two charges, and attempt 1's order
  created strictly after the retry's order.
- A third test runs both scenarios through the same handler/flow/schema and
  asserts the duplicate has exactly one more order than normal, proving the count
  comes from timing rather than configuration.

Not verified / out of scope: no HTTP server or browser UI (the app is a CLI
scenario runner in Phase 1), no real payment provider, no production deployment.

---

## Open issues

1. **The duplicate is intentional.** Do not "clean it up" before the Phase 2
   demo; `createBuggyHandler` carries a comment saying so.
2. **The provider charges per request** with no idempotency key, which is why
   `pay_001` and `pay_002` both exist. Part of the bug surface; a real integration
   would send one key per checkout.
3. **No HTTP surface.** Scenario commands and tests are the documented interface.
4. **Project-local Node is machine-specific** and gitignored; other machines
   with Node 24+ just run `npm install`.
5. **`.data/` keeps every run database** (gitignored). Safe to delete.
6. **No provider failure mode** (declined card) — only timing is simulated.

---

## Resuming

```sh
cd checkout-replay
bash scripts/install-node.sh            # only if node is missing
export PATH="$PWD/.tools/node:$PATH"    # this machine
npm install
npm run check
npm run demo:normal
npm run demo:duplicate
```

Start every later phase by reading this file, then `README.md`, then
`src/checkout.ts` (flow + handler), `src/db.ts` (schema) and
`src/scenarios.ts` (timings).
