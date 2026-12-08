import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { runScenario, type ScenarioRun } from '../src/scenarios.ts'

const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-test-'))
let counter = 0

after(() => {
  rmSync(workspace, { recursive: true, force: true })
})

/** Every run gets a database file that has never been opened. */
function freshDatabase(label: string): string {
  counter += 1
  return join(workspace, `${label}-${counter}.sqlite`)
}

function assertHexIdsDistinct(run: ScenarioRun) {
  assert.equal(new Set(run.orders.map((order) => order.id)).size, run.orders.length)
}

test('normal payment creates exactly one order for the checkout', async () => {
  const run = await runScenario('normal', freshDatabase('normal'))

  assert.equal(run.flow.clientOutcome, 'settled')
  assert.equal(run.flow.retried, false)
  assert.equal(run.timedOutAttempts, 0)

  // The order count is measured from the database, not written into the scenario.
  assert.equal(run.orderCount, 1)
  assert.equal(run.orders[0]?.checkout_id, run.checkout.id)
  assert.equal(run.orders[0]?.attempt_number, 1)
  assert.equal(run.charges.length, 1)
  assertHexIdsDistinct(run)
})

test('a timeout retry duplicates the order for the same checkout id, reproducibly', async () => {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const run = await runScenario('duplicate', freshDatabase(`duplicate-${attempt}`))

    assert.equal(run.flow.retried, true, `run ${attempt}: client should retry`)
    assert.equal(run.timedOutAttempts, 1, `run ${attempt}: attempt 1 must time out`)

    // Two confirmed orders, both pointing at the single logical checkout id.
    assert.equal(run.orderCount, 2, `run ${attempt}: expected the duplicate from the flow`)
    assert.deepEqual(
      run.orders.map((order) => order.checkout_id),
      [run.checkout.id, run.checkout.id],
      `run ${attempt}: both orders must share the checkout id`,
    )
    assert.deepEqual(
      run.orders.map((order) => order.attempt_number).sort(),
      [1, 2],
      `run ${attempt}: one order per attempt`,
    )
    assertHexIdsDistinct(run)

    // The provider was charged twice for the same checkout as well.
    assert.equal(run.charges.length, 2, `run ${attempt}: two provider charges`)
    assert.ok(run.charges.every((charge) => charge.checkout_id === run.checkout.id))

    // The second order is written by the retry before attempt 1's late success.
    assert.equal(run.flow.clientOutcome, 'settled')
    const secondOrder = run.orders.find((order) => order.attempt_number === 2)
    const firstOrder = run.orders.find((order) => order.attempt_number === 1)
    assert.ok(secondOrder && firstOrder)
    assert.ok(
      firstOrder.created_at_ms > secondOrder.created_at_ms,
      `run ${attempt}: the late attempt must land after the retry's order`,
    )
  }
})

test('the duplicate is a consequence of timing, not of the scenario config', async () => {
  // Same handler, same flow, same database shape: only the provider timing changes.
  const normal = await runScenario('normal', freshDatabase('timing-normal'))
  const duplicate = await runScenario('duplicate', freshDatabase('timing-duplicate'))

  assert.equal(normal.orderCount, 1)
  assert.equal(duplicate.orderCount, normal.orderCount + 1)
  assert.equal(normal.flow.retried, false)
  assert.equal(duplicate.flow.retried, true)
})
