import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { describeDivergence, normalizeTrace } from '../src/compare.ts'
import { replayTrace, type ReplayResult } from '../src/replay.ts'
import { executeScenario } from '../src/scenarios.ts'
import type { CheckoutTrace } from '../src/trace.ts'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-replay-'))
let counter = 0

after(() => {
  rmSync(workspace, { recursive: true, force: true })
})

/** Every replay gets a database file that has never been opened. */
function freshDatabase(label: string): string {
  counter += 1
  return join(workspace, `${label}-${counter}.sqlite`)
}

async function record(scenario: 'normal' | 'duplicate'): Promise<CheckoutTrace> {
  return (await executeScenario(scenario, freshDatabase(`record-${scenario}`))).trace
}

function copy(trace: CheckoutTrace): CheckoutTrace {
  return JSON.parse(JSON.stringify(trace)) as CheckoutTrace
}

function divergences(result: ReplayResult): string {
  return result.divergences.map(describeDivergence).join('\n')
}

test('replaying a normal recording reproduces one order', async () => {
  const recording = await record('normal')
  const result = await replayTrace(recording, freshDatabase('replay-normal'))

  assert.equal(result.matched, true, divergences(result))
  assert.deepEqual(result.divergences, [])
  assert.equal(result.provider.supplied, 1)
  assert.equal(result.provider.unexpected, 0)
  assert.equal(result.provider.unused, 0)

  // Read back from the replay's own SQLite database, not copied from the trace.
  assert.equal(result.trace.summary.orderCount, 1)
  assert.equal(result.trace.database.finalState.orders.length, 1)
  assert.equal(result.trace.events.at(-1)?.kind, 'checkout.completed')

  // The replay generates its own checkout id; only the fields normalized by the
  // comparator may differ by design.
  assert.notEqual(result.trace.scenario.checkout.id, recording.scenario.checkout.id)
  assert.notEqual(result.trace.database.fileName, recording.database.fileName)
})

test('replaying a duplicate recording reproduces the duplicate', async () => {
  const recording = await record('duplicate')
  const result = await replayTrace(recording, freshDatabase('replay-duplicate'))

  assert.equal(result.matched, true, divergences(result))
  assert.equal(result.provider.supplied, 2)
  assert.equal(result.trace.summary.orderCount, 2)
  assert.equal(result.trace.summary.duplicate, true)
  assert.equal(result.trace.summary.timedOutAttempts, 1)

  const timeout = result.trace.events.find((event) => event.kind === 'client.timeout')
  assert.equal(timeout?.atMs, 400, 'the replay must time out at the recorded 400ms')
  assert.deepEqual(
    result.trace.events.filter((event) => event.kind === 'order.created').map((event) => event.atMs),
    [670, 900],
  )
  assert.deepEqual(
    result.trace.database.finalState.orders.map((order) => order.chargeReference),
    ['pay_002', 'pay_001'],
  )
})

test('20 replays of each recording, on fresh databases, are stable', async () => {
  for (const [scenario, expectedOrders] of [
    ['normal', 1],
    ['duplicate', 2],
  ] as const) {
    const recording = await record(scenario)
    const signatures = new Set<string>()

    for (let run = 1; run <= 20; run += 1) {
      const result = await replayTrace(recording, freshDatabase(`stable-${scenario}`))
      assert.equal(result.matched, true, `${scenario} run ${run}:\n${divergences(result)}`)
      assert.equal(result.trace.summary.orderCount, expectedOrders, `${scenario} run ${run}: order count`)
      signatures.add(JSON.stringify(normalizeTrace(result.trace)))
    }

    assert.equal(signatures.size, 1, `${scenario}: normalized results must be identical across runs`)
  }
})

test('a changed recorded expectation is reported with its field and values', async () => {
  const recording = await record('normal')
  const changed = copy(recording)
  changed.database.finalState.orders[0]!.amount = 2401

  const result = await replayTrace(changed, freshDatabase('changed'))
  assert.equal(result.matched, false)

  const first = result.divergences[0]!
  assert.equal(first.path, 'database.finalState.orders[0].amount')
  assert.equal(first.expected, 2401)
  assert.equal(first.actual, 2400)
})

test('an unexpected provider call is reported clearly', async () => {
  const recording = await record('duplicate')
  const changed = copy(recording)
  changed.provider.calls.pop()
  changed.summary.providerCalls = 1

  const result = await replayTrace(changed, freshDatabase('unexpected'))
  assert.equal(result.matched, false)
  assert.equal(result.provider.unexpected, 1)

  const first = result.divergences[0]!
  assert.equal(first.path, 'provider.calls[1]')
  const message = describeDivergence(first)
  assert.match(message, /no more than 1 provider call/)
  assert.match(message, /attempt 2/)
})

test('an unused recorded provider call is reported', async () => {
  const recording = await record('normal')
  const changed = copy(recording)
  const template = changed.provider.calls[0]!
  changed.provider.calls.push({
    callId: 'call_2',
    attemptNumber: 1,
    request: { checkoutId: template.request.checkoutId, amount: 2400, delayMs: 120, requestedAtMs: 0 },
    response: { reference: 'pay_002', chargedAtMs: 120, status: 'captured' },
  })
  changed.summary.providerCalls = 2

  const result = await replayTrace(changed, freshDatabase('unused'))
  assert.equal(result.matched, false)
  assert.equal(result.provider.unused, 1)

  const first = result.divergences[0]!
  assert.equal(first.path, 'provider.calls[1]')
  assert.equal(first.actual, 'no provider call was made')
})

test('the replay CLI exits 0 on a match and nonzero on divergence or invalid input', async () => {
  const recording = await record('normal')
  const cliDir = join(workspace, 'cli')
  mkdirSync(cliDir, { recursive: true })
  const recordingPath = join(cliDir, 'normal.json')
  writeFileSync(recordingPath, JSON.stringify(recording, null, 2))

  const matchingDir = mkdtempSync(join(workspace, 'cli-match-'))
  const matching = spawnSync(process.execPath, [join(projectRoot, 'src/cli/replay.ts'), recordingPath], {
    cwd: matchingDir,
    encoding: 'utf8',
  })
  assert.equal(matching.status, 0, matching.stderr)
  assert.match(matching.stdout, /Replay matches the recording/)

  // The CLI created its own fresh database in its working directory.
  const databases = readdirSync(join(matchingDir, '.data')).filter((name) => name.endsWith('.sqlite'))
  assert.equal(databases.length, 1)
  assert.match(databases[0] ?? '', /^replay-normal-/)

  const changedPath = join(cliDir, 'changed.json')
  const changed = copy(recording)
  changed.database.finalState.orders[0]!.amount = 2401
  writeFileSync(changedPath, JSON.stringify(changed, null, 2))

  const diverging = spawnSync(process.execPath, [join(projectRoot, 'src/cli/replay.ts'), changedPath], {
    cwd: mkdtempSync(join(workspace, 'cli-diverge-')),
    encoding: 'utf8',
  })
  assert.equal(diverging.status, 1)
  assert.match(
    `${diverging.stdout}${diverging.stderr}`,
    /database\.finalState\.orders\[0\]\.amount: expected 2401, actual 2400/,
  )

  const invalidPath = join(cliDir, 'invalid.json')
  writeFileSync(invalidPath, JSON.stringify({ ...recording, version: 99 }))
  const invalid = spawnSync(process.execPath, [join(projectRoot, 'src/cli/replay.ts'), invalidPath], {
    cwd: mkdtempSync(join(workspace, 'cli-invalid-')),
    encoding: 'utf8',
  })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /invalid trace: Unsupported trace version 99/)
})
