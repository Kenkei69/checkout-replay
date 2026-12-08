import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { executeScenario, type ScenarioExecution } from '../src/scenarios.ts'
import {
  TRACE_FORMAT,
  TRACE_VERSION,
  TraceValidationError,
  parseTrace,
  validateTrace,
  type CheckoutTrace,
} from '../src/trace.ts'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-trace-'))
let counter = 0

after(() => {
  rmSync(workspace, { recursive: true, force: true })
})

function freshDatabase(label: string): string {
  counter += 1
  return join(workspace, `${label}-${counter}.sqlite`)
}

async function record(scenario: 'normal' | 'duplicate'): Promise<ScenarioExecution> {
  return executeScenario(scenario, freshDatabase(scenario))
}

function orderWrites(trace: CheckoutTrace) {
  return trace.database.writes.filter((write) => write.table === 'orders' && write.action === 'insert')
}

test('normal trace records one persisted order', async () => {
  const { trace } = await record('normal')

  assert.equal(trace.format, TRACE_FORMAT)
  assert.equal(trace.version, TRACE_VERSION)
  assert.equal(trace.scenario.name, 'normal')
  assert.equal(trace.scenario.settings.clientTimeoutMs, 400)
  assert.equal(trace.scenario.settings.retryDelayMs, 150)

  // The final state is read back out of SQLite, not copied from the handler.
  assert.equal(trace.database.finalState.orders.length, 1)
  assert.equal(trace.summary.orderCount, 1)
  assert.equal(trace.summary.duplicate, false)
  assert.equal(trace.summary.timedOutAttempts, 0)
  assert.equal(trace.events.some((event) => event.kind === 'client.timeout'), false)

  const [onlyOrder] = trace.database.finalState.orders
  assert.equal(onlyOrder?.checkoutId, trace.scenario.checkout.id)
  assert.equal(onlyOrder?.attemptNumber, 1)
  assert.equal(trace.provider.calls.length, 1)
  assert.equal(trace.provider.calls[0]?.response?.reference, onlyOrder?.chargeReference)

  // The trace ends with the settled order, not with a pending attempt.
  assert.equal(trace.events.at(-1)?.kind, 'checkout.completed')
  assert.deepEqual(
    orderWrites(trace).map((write) => write.atMs),
    [onlyOrder?.createdAtMs],
  )
})

test('duplicate trace records the timeout, the retry order and the late order', async () => {
  const { trace } = await record('duplicate')

  const timeout = trace.events.find((event) => event.kind === 'client.timeout')
  assert.equal(timeout?.atMs, 400, 'the client timeout must be recorded at 400ms')

  const writes = orderWrites(trace)
  assert.deepEqual(
    writes.map((write) => write.atMs),
    [670, 900],
    'the retry writes an order at 670ms and the late attempt writes one at 900ms',
  )

  // The persisted orders were queried from SQLite and agree with the write log.
  const orders = [...trace.database.finalState.orders].sort((left, right) => left.createdAtMs - right.createdAtMs)
  assert.deepEqual(
    orders.map((order) => order.createdAtMs),
    [670, 900],
  )
  assert.deepEqual(
    orders.map((order) => order.attemptNumber),
    [2, 1],
    'the retry settles first, then the abandoned attempt',
  )

  assert.equal(trace.summary.orderCount, 2)
  assert.equal(trace.summary.duplicate, true)
  assert.equal(trace.summary.timedOutAttempts, 1)
})

test('both duplicate orders share the checkout id and have distinct payment ids', async () => {
  const { trace } = await record('duplicate')
  const orders = trace.database.finalState.orders
  const checkoutId = trace.scenario.checkout.id

  assert.equal(orders.length, 2)
  assert.deepEqual([...new Set(orders.map((order) => order.checkoutId))], [checkoutId])
  assert.equal(new Set(orders.map((order) => order.orderId)).size, 2)
  assert.equal(new Set(orders.map((order) => order.chargeReference)).size, 2)
  assert.deepEqual(orders.map((order) => order.chargeReference).sort(), ['pay_001', 'pay_002'])

  // The provider recorded both calls against the same logical checkout.
  assert.equal(trace.provider.calls.length, 2)
  assert.ok(trace.provider.calls.every((call) => call.request.checkoutId === checkoutId))
  assert.deepEqual(
    trace.provider.calls.map((call) => call.response?.reference),
    ['pay_001', 'pay_002'],
  )
})

/**
 * Everything a replay needs is deterministic; only generated identifiers and
 * wall-clock metadata may differ. This projection drops exactly those fields.
 */
function stableProjection(trace: CheckoutTrace) {
  return {
    format: trace.format,
    version: trace.version,
    scenario: {
      name: trace.scenario.name,
      label: trace.scenario.label,
      summary: trace.scenario.summary,
      input: trace.scenario.input,
      settings: trace.scenario.settings,
      checkoutAmount: trace.scenario.checkout.amount,
      checkoutCreatedAtMs: trace.scenario.checkout.createdAtMs,
    },
    events: trace.events.map((event) => ({ seq: event.seq, atMs: event.atMs, kind: event.kind })),
    writes: trace.database.writes.map((write) => ({
      seq: write.seq,
      atMs: write.atMs,
      table: write.table,
      action: write.action,
    })),
    calls: trace.provider.calls.map((call) => ({
      callId: call.callId,
      attemptNumber: call.attemptNumber,
      request: {
        amount: call.request.amount,
        delayMs: call.request.delayMs,
        requestedAtMs: call.request.requestedAtMs,
      },
      response: call.response ? { reference: call.response.reference, chargedAtMs: call.response.chargedAtMs, status: call.response.status } : null,
    })),
    attempts: trace.database.finalState.attempts.map((attempt) => ({
      attemptNumber: attempt.attemptNumber,
      startedAtMs: attempt.startedAtMs,
      finishedAtMs: attempt.finishedAtMs,
      outcome: attempt.outcome,
      clientTimedOut: attempt.clientTimedOut,
    })),
    charges: trace.database.finalState.charges.map((charge) => ({
      reference: charge.reference,
      attemptNumber: charge.attemptNumber,
      amount: charge.amount,
      chargedAtMs: charge.chargedAtMs,
    })),
    // checkoutId is generated per run and intentionally excluded here; the
    // "both orders share one checkout id" property is checked separately.
    orders: trace.database.finalState.orders.map((order) => ({
      attemptNumber: order.attemptNumber,
      chargeReference: order.chargeReference,
      amount: order.amount,
      status: order.status,
      createdAtMs: order.createdAtMs,
    })),
    summary: trace.summary,
  }
}

test('repeated recordings preserve event order, virtual timestamps and outcomes', async () => {
  for (const scenario of ['normal', 'duplicate'] as const) {
    const first = (await record(scenario)).trace
    const second = (await record(scenario)).trace

    assert.deepEqual(stableProjection(second), stableProjection(first), `${scenario}: stable fields must match`)

    // Documented, intentionally varying metadata.
    assert.notEqual(second.metadata.traceId, first.metadata.traceId)
    assert.notEqual(second.scenario.checkout.id, first.scenario.checkout.id)
    assert.notEqual(second.database.fileName, first.database.fileName)
    assert.notDeepEqual(
      second.database.finalState.orders.map((order) => order.orderId),
      first.database.finalState.orders.map((order) => order.orderId),
    )

    assert.deepEqual(
      second.events.map((event) => event.seq),
      first.events.map((event) => event.seq),
      `${scenario}: sequence numbers must be identical`,
    )
    assert.deepEqual(
      second.events.map((event) => event.atMs),
      first.events.map((event) => event.atMs),
      `${scenario}: virtual timestamps must be identical`,
    )
    assert.equal(second.summary.orderCount, first.summary.orderCount)
  }
})

test('invalid traces and unsupported versions are rejected clearly', async () => {
  const { trace } = await record('normal')
  const clone = (): CheckoutTrace => JSON.parse(JSON.stringify(trace)) as CheckoutTrace

  assert.throws(
    () => parseTrace('{ not json'),
    (error: unknown) => error instanceof TraceValidationError && /not valid JSON/i.test(error.message),
  )

  assert.throws(
    () => validateTrace({ ...clone(), version: 99 }),
    (error: unknown) => error instanceof TraceValidationError && /Unsupported trace version 99/.test(error.message),
  )

  assert.throws(
    () => validateTrace({ ...clone(), format: 'something-else' }),
    (error: unknown) => error instanceof TraceValidationError && /Unsupported trace format/.test(error.message),
  )

  const badOrder = clone()
  badOrder.events = [{ ...badOrder.events[0]!, seq: 7 }]
  assert.throws(
    () => validateTrace(badOrder),
    (error: unknown) => error instanceof TraceValidationError && /events\[0\]\.seq/.test(error.message),
  )

  const wrongCount = clone()
  wrongCount.summary.orderCount = 7
  assert.throws(
    () => validateTrace(wrongCount),
    (error: unknown) => error instanceof TraceValidationError && /summary\.orderCount/.test(error.message),
  )
})

test('the record CLI runs the real flow on a fresh database and writes a valid trace', () => {
  const outputPath = join(workspace, 'cli', 'normal-trace.json')
  const runDir = mkdtempSync(join(workspace, 'cli-run-'))

  const output = execFileSync(process.execPath, [join(projectRoot, 'src/cli/record.ts'), 'normal', outputPath], {
    cwd: runDir,
    encoding: 'utf8',
  })

  assert.match(output, /Recorded normal trace/)
  const trace = parseTrace(readFileSync(outputPath, 'utf8'))
  assert.equal(trace.summary.orderCount, 1)
  assert.equal(trace.database.finalState.orders.length, 1)
  assert.equal(trace.scenario.name, 'normal')

  // The CLI created its own fresh database under the run directory's .data.
  const recordedDb = readdirSync(join(runDir, '.data')).filter((name) => name.endsWith('.sqlite'))
  assert.equal(recordedDb.length, 1)
  assert.match(recordedDb[0] ?? '', /^record-normal-/)
})
