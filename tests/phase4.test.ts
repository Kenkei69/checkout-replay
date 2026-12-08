import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareRuns, describeDivergence } from '../src/compare.ts'
import { migrate, openDatabase } from '../src/db.ts'
import { Recorder } from '../src/recorder.ts'
import { forkTrace, replayFixed, replayTrace, ReplayProviderError } from '../src/replay.ts'
import { insertOrderOnce } from '../src/repository.ts'
import { executeScenario } from '../src/scenarios.ts'
import { parseTrace, validateTrace, type CheckoutTrace } from '../src/trace.ts'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-phase4-'))
let counter = 0

after(() => {
  rmSync(workspace, { recursive: true, force: true })
})

function freshDatabase(label: string): string {
  counter += 1
  return join(workspace, `${label}-${counter}.sqlite`)
}

async function record(scenario: 'normal' | 'duplicate'): Promise<CheckoutTrace> {
  return (await executeScenario(scenario, freshDatabase(`record-${scenario}`))).trace
}

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function failure(result: { divergences: { path: string; expected: unknown; actual: unknown }[] }): string {
  return result.divergences.map(describeDivergence).join('\n')
}

test('forking attempt 1 to 120ms removes the timeout, retry and duplicate', async () => {
  const recording = await record('duplicate')
  const result = await forkTrace(recording, freshDatabase('fork-fast'), 1, 120)
  const { trace } = result

  assert.deepEqual(trace.fork, {
    parentTraceId: recording.metadata.traceId,
    overrides: [{ attemptNumber: 1, delayMs: 120 }],
  })
  validateTrace(trace)

  assert.equal(trace.summary.clientOutcome, 'settled')
  assert.equal(trace.summary.attemptCount, 1)
  assert.equal(trace.summary.timedOutAttempts, 0)
  assert.equal(trace.summary.providerCalls, 1)
  assert.equal(trace.summary.orderCount, 1)
  assert.equal(trace.summary.duplicate, false)
  assert.equal(trace.events.some((event) => event.kind === 'client.timeout'), false)

  assert.equal(trace.provider.calls[0]?.request.delayMs, 120)
  assert.equal(trace.provider.calls[0]?.response?.chargedAtMs, 120)
  assert.deepEqual(trace.provider.calls.map((call) => call.response?.reference), ['pay_001'])
  assert.equal(trace.database.finalState.charges.length, 1)
  assert.equal(trace.database.finalState.orders.length, 1)
  assert.equal(trace.database.finalState.orders[0]?.attemptNumber, 1)
  assert.equal(result.provider.unused, 1, 'the retry call from the recording is allowed to go unused')

  // The fork is a normal v1 trace: strict replay reproduces it.
  const strict = await replayTrace(trace, freshDatabase('fork-strict'))
  assert.equal(strict.matched, true, failure(strict))
})

test('a fork fails clearly when the recording cannot supply a needed response', async () => {
  const recording = await record('normal')

  await assert.rejects(
    () => forkTrace(recording, freshDatabase('fork-needs-response'), 1, 900),
    (error: unknown) =>
      error instanceof ReplayProviderError &&
      /needs a provider response the recording cannot supply/.test(error.message) &&
      /attempt 2/.test(error.message),
  )
})

test('compareRuns reports the timeline, attempts, order writes and both order counts', async () => {
  const recording = await record('duplicate')
  const forked = await forkTrace(recording, freshDatabase('fork-compare'), 1, 120)
  const comparison = compareRuns(recording, forked.trace)

  assert.equal(comparison.matches, false)
  const first = comparison.firstTimelineDifference
  assert.ok(first, 'the divergent timelines must report a first difference')
  assert.equal(first.path, 'events[2]')
  assert.equal((first.expected as { kind: string }).kind, 'client.timeout')
  assert.equal((first.actual as { kind: string }).kind, 'provider.charged')

  assert.deepEqual(comparison.expected.attempts.map((attempt) => attempt.attemptNumber), [1, 2])
  assert.deepEqual(comparison.actual.attempts.map((attempt) => attempt.attemptNumber), [1])
  assert.deepEqual(comparison.expected.orderWrites.map((write) => write.atMs), [670, 900])
  assert.deepEqual(comparison.expected.orderWrites.map((write) => write.attemptNumber), [2, 1])
  assert.deepEqual(comparison.actual.orderWrites.map((write) => write.atMs), [120])
  assert.equal(comparison.expected.orderCount, 2)
  assert.equal(comparison.actual.orderCount, 1)
  assert.equal(comparison.expected.chargeCount, 2)
  assert.equal(comparison.actual.chargeCount, 1)
})

test('fixed handler persists one order for the duplicate timing while both charges resolve', async () => {
  const recording = await record('duplicate')
  const result = await replayFixed(recording, freshDatabase('fixed-duplicate'))
  const { trace } = result

  validateTrace(trace)
  assert.equal(result.orders, 1)
  assert.equal(result.charges, 2)
  assert.equal(trace.summary.attemptCount, 2)
  assert.equal(trace.summary.timedOutAttempts, 1)
  assert.equal(trace.summary.providerCalls, 2)
  assert.equal(trace.summary.orderCount, 1)
  assert.equal(trace.summary.duplicate, false)

  // Both attempts charged (payment idempotency is out of scope).
  assert.equal(trace.database.finalState.charges.length, 2)
  assert.deepEqual(
    trace.database.finalState.attempts.map((attempt) => attempt.paymentReference),
    ['pay_001', 'pay_002'],
  )
  assert.ok(trace.database.finalState.attempts.every((attempt) => attempt.outcome === 'succeeded'))

  // One persisted order: the retry wrote it, then the late attempt reused it.
  const [order] = trace.database.finalState.orders
  assert.ok(order)
  assert.equal(order.attemptNumber, 2)
  assert.equal(order.chargeReference, 'pay_002')

  const created = trace.events.find((event) => event.kind === 'order.created')
  const reused = trace.events.find((event) => event.kind === 'order.reused')
  assert.ok(created, 'the first resolving attempt writes the order')
  assert.ok(reused, 'the second resolving attempt reuses it')
  assert.ok(created.detail.startsWith(`${order.orderId} `))
  assert.ok(reused.detail.startsWith(`${order.orderId} `))
  assert.match(created.detail, /from attempt 2/)
  assert.match(reused.detail, /from attempt 1/)
  assert.match(reused.detail, /existing order reused/)
  assert.equal(trace.database.writes.filter((write) => write.table === 'orders').length, 1)

  // The changed outcome is directly comparable with the original recording.
  const comparison = compareRuns(recording, trace)
  assert.equal(comparison.expected.orderCount, 2)
  assert.equal(comparison.actual.orderCount, 1)
  assert.equal(comparison.expected.chargeCount, 2)
  assert.equal(comparison.actual.chargeCount, 2)
  assert.equal(comparison.expected.orderWrites.length, 2)
  assert.equal(comparison.actual.orderWrites.length, 1)
  assert.equal(comparison.firstTimelineDifference?.path, 'events[11]')
})

test('fixed handler persists one order and one charge for normal timing', async () => {
  const recording = await record('normal')
  const result = await replayFixed(recording, freshDatabase('fixed-normal'))
  const { trace } = result

  assert.equal(result.orders, 1)
  assert.equal(result.charges, 1)
  assert.equal(trace.summary.orderCount, 1)
  assert.equal(trace.summary.attemptCount, 1)
  assert.equal(trace.summary.providerCalls, 1)
  assert.equal(trace.database.finalState.orders.length, 1)
  assert.equal(trace.database.finalState.charges.length, 1)
  assert.equal(trace.events.filter((event) => event.kind === 'order.created').length, 1)
})

test('the fixed schema rejects a second order and insertOrderOnce returns the existing one', () => {
  const db = openDatabase(freshDatabase('fixed-schema'))
  try {
    migrate(db, 'fixed')
    db.prepare('INSERT INTO checkouts (id, amount, created_at_ms) VALUES (?, ?, ?)').run('chk_fixed', 2400, 0)
    const recorder = new Recorder()

    const first = insertOrderOnce(db, recorder, {
      id: 'ord_first',
      checkoutId: 'chk_fixed',
      attemptNumber: 1,
      chargeReference: 'pay_001',
      amount: 2400,
      status: 'confirmed',
      at: 120,
    })
    const second = insertOrderOnce(db, recorder, {
      id: 'ord_second',
      checkoutId: 'chk_fixed',
      attemptNumber: 2,
      chargeReference: 'pay_002',
      amount: 2400,
      status: 'confirmed',
      at: 900,
    })

    assert.equal(first.inserted, true)
    assert.equal(second.inserted, false)
    assert.equal(second.order.id, 'ord_first')
    assert.equal(second.order.attempt_number, 1)
    const count = db.prepare('SELECT COUNT(*) AS count FROM orders').get() as unknown as { count: number }
    assert.equal(count.count, 1)
    assert.equal(recorder.snapshot().writes.filter((write) => write.table === 'orders').length, 1)
  } finally {
    db.close()
  }
})

test('fork, compare and fixed CLIs work and never modify the source trace', async () => {
  const recording = await record('duplicate')
  const dir = join(workspace, 'phase4-cli')
  mkdirSync(dir, { recursive: true })
  const sourcePath = join(dir, 'duplicate.json')
  writeFileSync(sourcePath, JSON.stringify(recording, null, 2))
  const before = hash(sourcePath)
  const runDir = mkdtempSync(join(workspace, 'phase4-run-'))

  const forkPath = join(dir, 'duplicate-fast.json')
  const forked = spawnSync(process.execPath, [join(projectRoot, 'src/cli/fork.ts'), sourcePath, '1', '120', forkPath], {
    cwd: runDir,
    encoding: 'utf8',
  })
  assert.equal(forked.status, 0, forked.stderr)
  assert.match(forked.stdout, /Forked duplicate trace/)
  assert.equal(hash(sourcePath), before)
  const forkTraceFile = parseTrace(readFileSync(forkPath, 'utf8'))
  assert.equal(forkTraceFile.summary.orderCount, 1)
  assert.equal(forkTraceFile.fork?.overrides[0]?.delayMs, 120)

  const protectedRun = spawnSync(
    process.execPath,
    [join(projectRoot, 'src/cli/fork.ts'), sourcePath, '1', '120', sourcePath],
    { cwd: runDir, encoding: 'utf8' },
  )
  assert.notEqual(protectedRun.status, 0)
  assert.match(protectedRun.stderr, /refusing to overwrite the source trace/)
  assert.equal(hash(sourcePath), before)

  const badAttempt = spawnSync(
    process.execPath,
    [join(projectRoot, 'src/cli/fork.ts'), sourcePath, '3', '120', join(dir, 'never.json')],
    { cwd: runDir, encoding: 'utf8' },
  )
  assert.equal(badAttempt.status, 1)
  assert.match(badAttempt.stderr, /has no recorded provider call/)

  const compared = spawnSync(process.execPath, [join(projectRoot, 'src/cli/compare.ts'), sourcePath, forkPath], {
    cwd: runDir,
    encoding: 'utf8',
  })
  assert.equal(compared.status, 0, compared.stderr)
  assert.match(compared.stdout, /First difference/)
  assert.match(compared.stdout, /Final orders: A 2, B 1/)
  assert.match(compared.stdout, /Provider charges: A 2, B 1/)

  const strictFork = spawnSync(process.execPath, [join(projectRoot, 'src/cli/replay.ts'), forkPath], {
    cwd: runDir,
    encoding: 'utf8',
  })
  assert.equal(strictFork.status, 0, strictFork.stderr)
  assert.match(strictFork.stdout, /Replay matches the recording/)

  const fixedPath = join(dir, 'duplicate-fixed.json')
  const fixed = spawnSync(
    process.execPath,
    [join(projectRoot, 'src/cli/replay.ts'), sourcePath, '--handler', 'fixed', '--out', fixedPath],
    { cwd: runDir, encoding: 'utf8' },
  )
  assert.equal(fixed.status, 0, fixed.stderr)
  assert.match(fixed.stdout, /Provider charges:\s+2/)
  assert.match(fixed.stdout, /Persisted orders:\s+1/)
  assert.equal(hash(sourcePath), before)

  const fixedTraceFile = parseTrace(readFileSync(fixedPath, 'utf8'))
  assert.equal(fixedTraceFile.summary.orderCount, 1)
  assert.equal(fixedTraceFile.database.finalState.charges.length, 2)
})
