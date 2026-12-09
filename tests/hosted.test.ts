import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { startDemoServer } from '../src/web/server.ts'

const workspace = mkdtempSync(join(tmpdir(), 'checkout-replay-hosted-'))
let counter = 0

after(() => {
  rmSync(workspace, { recursive: true, force: true })
})

type Json = Record<string, any>

function tempRoot(): string {
  counter += 1
  return mkdtempSync(join(workspace, `root-${counter}-`))
}

function cookieFrom(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function getJson(url: string, cookie?: string): Promise<Json> {
  const response = await fetch(url, cookie ? { headers: { cookie } } : undefined)
  const payload = (await response.json()) as Json
  assert.equal(response.status, 200, payload.error)
  return payload
}

async function postJson(url: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cookie) headers.cookie = cookie

  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  const payload = (await response.json()) as Json
  return { status: response.status, payload, cookie: cookieFrom(response) }
}

test('hosted mode keeps the recording, runs and export in memory', async () => {
  const root = tempRoot()
  const demo = await startDemoServer({ root, port: 0, hosted: true })

  try {
    assert.equal(demo.info.recording.generated, true)
    assert.equal(demo.info.recording.path, 'synthetic duplicate recording')
    assert.equal(demo.info.recording.orderCount, 2)
    assert.equal(demo.info.recording.chargeCount, 2)
    assert.equal(demo.info.export.path, 'regression-duplicate.test.ts')
    assert.deepEqual(readdirSync(root), [])

    const state = await getJson(`${demo.url}/api/state`)
    assert.equal(state.original.orderCount, 2)
    assert.equal(state.original.chargeCount, 2)
    assert.equal(state.recording.path, 'synthetic duplicate recording')

    const fork = await postJson(`${demo.url}/api/fork`, { delayMs: 120 })
    assert.equal(fork.status, 200)
    assert.equal(fork.payload.comparison.actual.orderCount, 1)
    assert.equal(fork.payload.comparison.actual.chargeCount, 1)

    const fixed = await postJson(`${demo.url}/api/fixed`, {})
    assert.equal(fixed.status, 200)
    assert.equal(fixed.payload.comparison.actual.orderCount, 1)
    assert.equal(fixed.payload.comparison.actual.chargeCount, 2)

    const exported = await fetch(`${demo.url}/api/export`)
    assert.equal(exported.status, 200)
    assert.match(await exported.text(), /const FIXTURE = /)

    // Nothing was written, not even the exported test.
    assert.deepEqual(readdirSync(root), [])
  } finally {
    await demo.close()
  }
})

test('each visitor starts from the baseline and keeps its own comparison', async () => {
  const demo = await startDemoServer({ root: tempRoot(), port: 0, hosted: true })

  try {
    const fork = await postJson(`${demo.url}/api/fork`, { delayMs: 120 })
    assert.equal(fork.status, 200)
    assert.match(fork.cookie, /^cr_session=/)

    const visitorA = await getJson(`${demo.url}/api/state`, fork.cookie)
    assert.equal(visitorA.latest.kind, 'fork')

    const visitorBResponse = await fetch(`${demo.url}/api/state`)
    const visitorB = (await visitorBResponse.json()) as Json
    assert.equal(visitorB.latest.kind, 'baseline')
    assert.equal(visitorB.original.orderCount, 2)

    const fixedForB = await postJson(`${demo.url}/api/fixed`, {}, cookieFrom(visitorBResponse))
    assert.equal(fixedForB.status, 200)

    const visitorAAgain = await getJson(`${demo.url}/api/state`, fork.cookie)
    assert.equal(visitorAAgain.latest.kind, 'fork')
    assert.notEqual(visitorAAgain.latest.kind, 'fixed')
  } finally {
    await demo.close()
  }
})

test('hosted responses carry security headers, expose only the page, and reject bad input', async () => {
  const demo = await startDemoServer({ root: tempRoot(), port: 0, hosted: true })

  try {
    const page = await fetch(`${demo.url}/`)
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(page.headers.get('x-frame-options'), 'DENY')
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/)
    assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)

    for (const path of ['/package.json', '/src/web/server.ts', '/.env', '/.data/traces/duplicate.json']) {
      const response = await fetch(`${demo.url}${path}`)
      assert.equal(response.status, 404, path)
    }

    const bad = await postJson(`${demo.url}/api/fork`, { delayMs: 'abc' })
    assert.equal(bad.status, 400)
    assert.match(bad.payload.error, /whole number between 0 and 600000/)

    const huge = await fetch(`${demo.url}/api/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delayMs: 120, padding: 'x'.repeat(20_000) }),
    })
    assert.equal(huge.status, 413)

    const unknown = await fetch(`${demo.url}/api/nope`)
    assert.equal(unknown.status, 404)
    const payload = (await unknown.json()) as Json
    assert.match(payload.error, /^not found: /)
  } finally {
    await demo.close()
  }
})

test('hosted mode caps how many runs one visitor can request', async () => {
  const demo = await startDemoServer({ root: tempRoot(), port: 0, hosted: true })

  try {
    let cookie = ''
    for (let index = 0; index < 30; index += 1) {
      const run = await postJson(`${demo.url}/api/fork`, { delayMs: 120 }, cookie || undefined)
      assert.equal(run.status, 200, run.payload.error)
      if (run.cookie) cookie = run.cookie
    }

    const limited = await postJson(`${demo.url}/api/fork`, { delayMs: 120 }, cookie)
    assert.equal(limited.status, 429)
    assert.match(limited.payload.error, /too many runs/)
  } finally {
    await demo.close()
  }
})
