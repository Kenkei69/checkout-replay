import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ReplayProviderError, forkTrace, replayFixed } from '../replay.ts'
import { executeScenario } from '../scenarios.ts'
import { TraceValidationError, parseTrace, type CheckoutTrace } from '../trace.ts'
import { EXPORT_FILENAME, buildRegressionTest } from './export-test.ts'
import {
  buildComparisonView,
  buildRunView,
  type ComparisonKind,
  type ComparisonView,
} from './view.ts'

const WEB_ROOT = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_PORT = 4173
const MAX_DELAY_MS = 600_000

type LatestComparison = {
  kind: ComparisonKind
  label: string
  comparison: ComparisonView
}

export type DemoInfo = {
  recording: {
    path: string
    generated: boolean
    traceId: string
    orderCount: number
    chargeCount: number
  }
  export: {
    path: string
    filename: string
    command: string
    buggyCommand: string
  }
}

export type DemoServerHandle = {
  server: Server
  url: string
  info: DemoInfo
  close: () => Promise<void>
}

type DemoState = {
  root: string
  recording: CheckoutTrace
  recordingPath: string
  exportPath: string
  latest: LatestComparison
  runCounter: number
}

class HttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'HttpError'
  }
}

/* ------------------------------- startup ---------------------------------- */

/**
 * Starts the local demo on 127.0.0.1. On an empty `.data` directory it records
 * the synthetic duplicate trace first, so the page always has an original run.
 */
export async function startDemoServer(options: {
  root: string
  port?: number
  host?: string
}): Promise<DemoServerHandle> {
  const root = options.root
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? DEFAULT_PORT

  const recordingInfo = await ensureDuplicateRecording(root)
  const exportPath = join(root, '.data', 'exports', EXPORT_FILENAME)
  writeExport(exportPath, recordingInfo.trace)

  const baseline = buildComparisonView(
    'baseline',
    'Baseline — original vs original',
    recordingInfo.trace,
    recordingInfo.trace,
  )
  const state: DemoState = {
    root,
    recording: recordingInfo.trace,
    recordingPath: recordingInfo.path,
    exportPath,
    latest: { kind: 'baseline', label: baseline.label, comparison: baseline },
    runCounter: 0,
  }

  const server = createServer((request, response) => {
    handleRequest(state, request, response).catch((error: unknown) => respondError(response, error))
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the demo server did not bind to a TCP port')
  const url = `http://${host}:${address.port}`
  const exportRelative = toWebPath(relative(root, exportPath))

  return {
    server,
    url,
    info: {
      recording: {
        path: toWebPath(relative(root, recordingInfo.path)),
        generated: recordingInfo.generated,
        traceId: recordingInfo.trace.metadata.traceId,
        orderCount: recordingInfo.trace.summary.orderCount,
        chargeCount: recordingInfo.trace.database.finalState.charges.length,
      },
      export: {
        path: exportRelative,
        filename: EXPORT_FILENAME,
        command: `node --test ${exportRelative}`,
        buggyCommand: `REPLAY_HANDLER=buggy node --test ${exportRelative}`,
      },
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}

async function ensureDuplicateRecording(
  root: string,
): Promise<{ trace: CheckoutTrace; path: string; generated: boolean }> {
  const dataDir = join(root, '.data')
  mkdirSync(dataDir, { recursive: true })
  const path = join(dataDir, 'traces', 'duplicate.json')

  if (existsSync(path)) {
    return { trace: parseTrace(readFileSync(path, 'utf8')), path, generated: false }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dbPath = join(dataDir, `web-record-duplicate-${stamp}-${process.pid}.sqlite`)
  const execution = await executeScenario('duplicate', dbPath)

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(execution.trace, null, 2)}\n`, 'utf8')

  return { trace: parseTrace(readFileSync(path, 'utf8')), path, generated: true }
}

function writeExport(path: string, trace: CheckoutTrace): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, buildRegressionTest(trace), 'utf8')
}

function nextDatabase(state: DemoState, kind: string): string {
  state.runCounter += 1
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dataDir = join(state.root, '.data')
  mkdirSync(dataDir, { recursive: true })
  return join(dataDir, `web-${kind}-${stamp}-${process.pid}-${state.runCounter}.sqlite`)
}

/* -------------------------------- requests -------------------------------- */

async function handleRequest(
  state: DemoState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? 'GET'
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname

  if (method === 'GET' && (path === '/' || path === '/index.html')) {
    return sendFile(response, join(WEB_ROOT, 'index.html'), 'text/html; charset=utf-8')
  }
  if (method === 'GET' && path === '/app.js') {
    return sendFile(response, join(WEB_ROOT, 'app.js'), 'text/javascript; charset=utf-8')
  }
  if (method === 'GET' && path === '/styles.css') {
    return sendFile(response, join(WEB_ROOT, 'styles.css'), 'text/css; charset=utf-8')
  }

  if (method === 'GET' && path === '/api/state') {
    const exportRelative = toWebPath(relative(state.root, state.exportPath))
    return sendJson(response, 200, {
      original: buildRunView(state.recording, 'A · original'),
      latest: state.latest.comparison,
      recording: {
        path: toWebPath(relative(state.root, state.recordingPath)),
        traceId: state.recording.metadata.traceId,
        generated: false,
      },
      export: {
        path: exportRelative,
        filename: EXPORT_FILENAME,
        command: `node --test ${exportRelative}`,
        buggyCommand: `REPLAY_HANDLER=buggy node --test ${exportRelative}`,
      },
    })
  }

  if (method === 'POST' && path === '/api/fork') {
    const delayMs = readDelay(await readJsonBody(request))
    const forked = await forkTrace(state.recording, nextDatabase(state, 'fork'), 1, delayMs)
    const comparison = buildComparisonView(
      'fork',
      `Fork — attempt 1 responds after ${delayMs}ms`,
      state.recording,
      forked.trace,
    )
    state.latest = { kind: 'fork', label: comparison.label, comparison }
    return sendJson(response, 200, { comparison })
  }

  if (method === 'POST' && path === '/api/fixed') {
    // Always the pinned original recording and its payment timing, never the
    // latest fork.
    const fixed = await replayFixed(state.recording, nextDatabase(state, 'fixed'))
    const comparison = buildComparisonView(
      'fixed',
      'Fix — one order per checkout, original payment timing',
      state.recording,
      fixed.trace,
    )
    state.latest = { kind: 'fixed', label: comparison.label, comparison }
    return sendJson(response, 200, { comparison })
  }

  if (method === 'GET' && path === '/api/export') {
    const content = buildRegressionTest(state.recording)
    mkdirSync(dirname(state.exportPath), { recursive: true })
    writeFileSync(state.exportPath, content, 'utf8')
    response.writeHead(200, {
      'Content-Type': 'text/typescript; charset=utf-8',
      'Content-Disposition': `attachment; filename="${EXPORT_FILENAME}"`,
      'Content-Length': Buffer.byteLength(content),
      'Cache-Control': 'no-store',
    })
    response.end(content)
    return
  }

  throw new HttpError(404, `not found: ${method} ${path}`)
}

function readDelay(body: unknown): number {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  const value = (body as Record<string, unknown>).delayMs
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_DELAY_MS) {
    throw new HttpError(400, `delayMs must be a whole number between 0 and ${MAX_DELAY_MS} milliseconds`)
  }
  return value
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0

  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    length += buffer.length
    if (length > 10_000) throw new HttpError(413, 'request body is too large')
    chunks.push(buffer)
  }

  if (length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'request body must be valid JSON')
  }
}

/* -------------------------------- responses ------------------------------- */

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

function sendFile(response: ServerResponse, path: string, contentType: string): void {
  let content: Buffer
  try {
    content = readFileSync(path)
  } catch {
    throw new HttpError(500, `web asset missing: ${path}`)
  }
  response.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': 'no-store',
  })
  response.end(content)
}

function respondError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) {
    response.end()
    return
  }
  if (error instanceof HttpError) {
    sendJson(response, error.status, { error: error.message })
    return
  }
  if (error instanceof ReplayProviderError) {
    sendJson(response, 422, { error: error.message })
    return
  }
  if (error instanceof TraceValidationError) {
    sendJson(response, 500, { error: `invalid trace: ${error.message}` })
    return
  }
  console.error('[demo] request failed:', error)
  sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
}

function toWebPath(path: string): string {
  return path.replace(/\\/g, '/')
}
