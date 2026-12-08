import type { CheckoutTrace } from '../trace.ts'

export const EXPORT_FILENAME = 'regression-duplicate.test.ts'

/**
 * Builds a standalone node:test file with the recording embedded as a fixture.
 *
 * The server writes it to `.data/exports/`, which is the location its relative
 * imports (`../../src/...`) resolve from:
 *
 *   node --test .data/exports/regression-duplicate.test.ts
 *   REPLAY_HANDLER=buggy node --test .data/exports/regression-duplicate.test.ts
 *
 * The default is the fixed handler, so the regression passes. Selecting the
 * buggy handler replays the same recording through the Phase 1 handler and fails
 * the one-order assertion, which is the regression being guarded.
 */
export function buildRegressionTest(trace: CheckoutTrace): string {
  const fixture = JSON.stringify(trace, null, 2)

  return `// Regression test exported by the checkout-replay Phase 5 demo.
// Fixture: trace ${trace.metadata.traceId} (${trace.scenario.name})
// Generated: ${new Date().toISOString()}
// Server copy: .data/exports/${EXPORT_FILENAME}
//
// Run from the project root:
//   node --test .data/exports/${EXPORT_FILENAME}
//   REPLAY_HANDLER=buggy node --test .data/exports/${EXPORT_FILENAME}
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { replayFixed, replayTrace } from '../../src/replay.ts'
import { parseTrace } from '../../src/trace.ts'

const FIXTURE = ${fixture}

const handler = process.env.REPLAY_HANDLER === 'buggy' ? 'buggy' : 'fixed'

test(\`duplicate checkout persists one order (\${handler} handler)\`, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-regression-'))
  try {
    const recording = parseTrace(JSON.stringify(FIXTURE))
    const dbPath = join(workspace, 'regression.sqlite')
    const run =
      handler === 'fixed'
        ? (await replayFixed(recording, dbPath)).trace
        : (await replayTrace(recording, dbPath)).trace

    assert.equal(run.summary.orderCount, 1, 'one logical checkout must persist exactly one order')
    assert.equal(run.database.finalState.orders.length, 1, 'SQLite must contain exactly one order row')
    assert.equal(run.database.finalState.charges.length, 2, 'both attempts still charge in this phase')

    const [order] = run.database.finalState.orders
    const created = run.events.find((event) => event.kind === 'order.created')
    const reused = run.events.find((event) => event.kind === 'order.reused')
    assert.ok(order, 'an order row must exist')
    assert.ok(created && created.detail.startsWith(\`\${order.orderId} \`), 'the retry creates the order')
    assert.ok(reused && reused.detail.startsWith(\`\${order.orderId} \`), 'the late attempt reuses the same order')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})
`
}
