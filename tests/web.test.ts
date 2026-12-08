import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { executeScenario } from '../src/scenarios.ts'
import { buildRegressionTest } from '../src/web/export-test.ts'
import { startDemoServer } from '../src/web/server.ts'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-web-'))
let counter = 0

after(() => {
  rmSync(workspace, { recursive: true, force: true })
})

type Json = Record<string, any>

function tempRoot(label: string): string {
  counter += 1
  return mkdtempSync(join(workspace, `${label}-${counter}-`))
}

async function getJson(url: string): Promise<Json> {
  const response = await fetch(url)
  const payload = (await response.json()) as Json
  assert.equal(response.status, 200, payload.error)
  return payload
}

async function postJson(url: string, body: unknown): Promise<Json> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = (await response.json()) as Json
  assert.equal(response.status, 200, payload.error)
  return payload
}

function runExportedTest(path: string, handler: 'buggy' | 'fixed') {
  const env: NodeJS.ProcessEnv = { ...process.env, REPLAY_HANDLER: handler }
  // A nested `node --test` inherits this and silently skips its files.
  delete env.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, ['--test', path], { cwd: projectRoot, encoding: 'utf8', env })
}

test('the demo bootstraps an empty .data directory and shows the duplicate original', async () => {
  const root = tempRoot('bootstrap')
  const demo = await startDemoServer({ root, port: 0 })

  try {
    assert.equal(demo.info.recording.generated, true)
    assert.equal(demo.info.recording.orderCount, 2)
    assert.equal(demo.info.recording.chargeCount, 2)

    const state = await getJson(`${demo.url}/api/state`)
    assert.equal(state.original.orderCount, 2)
    assert.equal(state.original.chargeCount, 2)
    assert.equal(state.original.providerCalls, 2)
    assert.equal(state.original.orders.length, 2)
    assert.equal(state.original.events.filter((event: Json) => event.kind === 'client.timeout').length, 1)
    assert.equal(state.original.events.filter((event: Json) => event.kind === 'retry.started').length, 1)
    assert.equal(state.original.events.filter((event: Json) => event.kind === 'order.created').length, 2)

    // The latest comparison starts as the baseline.
    assert.equal(state.latest.kind, 'baseline')
    assert.equal(state.latest.firstDifference, null)
    assert.match(
      readFileSync(join(root, '.data', 'traces', 'duplicate.json'), 'utf8'),
      /checkout-replay\.trace/,
    )
  } finally {
    await demo.close()
  }
})

test('fork and fixed actions always compare against the pinned original', async () => {
  const root = tempRoot('actions')
  const demo = await startDemoServer({ root, port: 0 })

  try {
    const forked = await postJson(`${demo.url}/api/fork`, { delayMs: 120 })
    const forkComparison = forked.comparison
    assert.equal(forkComparison.kind, 'fork')
    assert.equal(forkComparison.expected.orderCount, 2)
    assert.equal(forkComparison.expected.chargeCount, 2)
    assert.equal(forkComparison.actual.orderCount, 1)
    assert.equal(forkComparison.actual.chargeCount, 1)
    assert.equal(forkComparison.actual.events.some((event: Json) => event.kind === 'client.timeout'), false)
    assert.equal(forkComparison.firstDifference.eventIndex, 2)

    const fixed = await postJson(`${demo.url}/api/fixed`, {})
    const fixedComparison = fixed.comparison
    assert.equal(fixedComparison.kind, 'fixed')
    assert.equal(fixedComparison.expected.orderCount, 2)
    assert.equal(fixedComparison.actual.orderCount, 1)
    assert.equal(fixedComparison.actual.chargeCount, 2)
    assert.equal(fixedComparison.firstDifference.eventIndex, 11)

    const created = fixedComparison.actual.events.find((event: Json) => event.kind === 'order.created')
    const reused = fixedComparison.actual.events.find((event: Json) => event.kind === 'order.reused')
    assert.ok(created && reused, 'the fixed run records order creation and reuse')
    assert.equal(reused.detail.split(' ')[0], created.detail.split(' ')[0])

    // A fork after the fixed replay still forks the original duplicate.
    const forkAgain = await postJson(`${demo.url}/api/fork`, { delayMs: 120 })
    assert.equal(forkAgain.comparison.expected.orderCount, 2)
    assert.equal(forkAgain.comparison.actual.orderCount, 1)

    const state = await getJson(`${demo.url}/api/state`)
    assert.equal(state.original.orderCount, 2)
    assert.equal(state.latest.kind, 'fork')

    for (const delayMs of [-1, 1.5, 'abc', 600001]) {
      const response = await fetch(`${demo.url}/api/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delayMs }),
      })
      assert.equal(response.status, 400)
      const payload = (await response.json()) as Json
      assert.match(payload.error, /whole number between 0 and 600000/)
    }
  } finally {
    await demo.close()
  }
})

test('the export endpoint returns a runnable test with the trace embedded', async () => {
  const root = tempRoot('export')
  const demo = await startDemoServer({ root, port: 0 })

  try {
    const response = await fetch(`${demo.url}/api/export`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-disposition') ?? '', /attachment; filename="regression-duplicate\.test\.ts"/)

    const content = await response.text()
    assert.match(content, /const FIXTURE = /)
    assert.match(content, /REPLAY_HANDLER/)
    const trace = JSON.parse(readFileSync(join(root, '.data', 'traces', 'duplicate.json'), 'utf8')) as Json
    assert.ok(content.includes(trace.metadata.traceId))

    // The server also keeps a runnable copy next to the project sources.
    const serverCopy = readFileSync(join(root, '.data', 'exports', 'regression-duplicate.test.ts'), 'utf8')
    assert.equal(serverCopy, content)
  } finally {
    await demo.close()
  }
})

test('the exported artifact passes with the fixed handler and fails the buggy one-order assertion', async () => {
  const execution = await executeScenario('duplicate', join(workspace, `artifact-${Date.now()}.sqlite`))
  const exportDir = join(projectRoot, '.data', 'exports')
  mkdirSync(exportDir, { recursive: true })
  const path = join(exportDir, `web-artifact-${process.pid}-${Date.now()}.test.ts`)
  writeFileSync(path, buildRegressionTest(execution.trace), 'utf8')

  try {
    const fixed = runExportedTest(path, 'fixed')
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr)
    assert.match(fixed.stdout, /duplicate checkout persists one order \(fixed handler\)/)

    const buggy = runExportedTest(path, 'buggy')
    assert.notEqual(
      buggy.status,
      0,
      `the buggy handler must fail the one-order assertion\nstatus: ${buggy.status}\nstdout:\n${buggy.stdout}\nstderr:\n${buggy.stderr}`,
    )
    assert.match(buggy.stdout + buggy.stderr, /one logical checkout must persist exactly one order/)
  } finally {
    rmSync(path, { force: true })
  }
})
