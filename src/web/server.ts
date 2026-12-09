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
const MAX_BODY_BYTES = 10_000

/** Hosted mode bounds: no files, one comparison per visitor, capped work. */
const SESSION_COOKIE = 'cr_session'
const MAX_SESSIONS = 500
const SESSION_TTL_MS = 60 * 60 * 1000
const MAX_RUNS_PER_MINUTE = 30

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

type LatestComparison = {
  kind: ComparisonKind
  label: string
  comparison: ComparisonView
}

type Session = {
  latest: LatestComparison
  createdAt: number
  runTimes: number[]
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
  exportPath: string | null
  latest: LatestComparison
  sessions: Map<string, Session>
  hosted: boolean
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
 * Starts the demo on a loopback port, or in hosted mode when `hosted` is true.
 *
 * Hosted mode keeps the same API and page but writes nothing to disk: the
 * original recording is generated in memory, every run uses an in-memory
 * SQLite database, and each visitor's latest comparison is stored under a
 * session cookie so one visitor cannot see another's run.
 */
export async function startDemoServer(options: {
  root: string
  port?: number
  host?: string
  hosted?: boolean
}): Promise<DemoServerHandle> {
  const root = options.root
  const hosted = options.hosted === true
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? DEFAULT_PORT

  const recordingInfo = await ensureDuplicateRecording(root, hosted)
  const exportPath = hosted ? null : join(root, '.data', 'exports', EXPORT_FILENAME)
  if (exportPath) writeExport(exportPath, recordingInfo.trace)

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
    sessions: new Map(),
    hosted,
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
  const exportRelative = exportLocation(state)

  return {
    server,
    url,
    info: {
      recording: {
        path: recordingInfo.path,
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
  hosted: boolean,
): Promise<{ trace: CheckoutTrace; path: string; generated: boolean }> {
  if (hosted) {
    const execution = await executeScenario('duplicate', ':memory:')
    return { trace: parseTrace(JSON.stringify(execution.trace)), path: 'synthetic duplicate recording', generated: true }
  }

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

/** Where the export lives, as the page should show it. */
function exportLocation(state: DemoState): string {
  if (state.exportPath === null) return EXPORT_FILENAME
  return toWebPath(relative(state.root, state.exportPath))
}

/** A run's database. Hosted runs never touch the filesystem. */
function nextDatabase(state: DemoState, kind: string): string {
  state.runCounter += 1
  if (state.hosted) return ':memory:'

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dataDir = join(state.root, '.data')
  mkdirSync(dataDir, { recursive: true })
  return join(dataDir, `web-${kind}-${stamp}-${process.pid}-${state.runCounter}.sqlite`)
}

/* -------------------------------- sessions -------------------------------- */

function readCookie(request: IncomingMessage, name: string): string | null {
  const header = request.headers.cookie
  if (!header) return null

  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(separator + 1).trim())
    } catch {
      return null
    }
  }
  return null
}

function pruneSessions(state: DemoState, now: number): void {
  for (const [id, session] of state.sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) state.sessions.delete(id)
  }
  // Map keeps insertion order, so the first keys are the oldest sessions.
  while (state.sessions.size > MAX_SESSIONS) {
    const oldest = state.sessions.keys().next()
    if (oldest.done) break
    state.sessions.delete(oldest.value)
  }
}

function sessionFor(state: DemoState, request: IncomingMessage, response: ServerResponse): Session {
  const now = Date.now()
  const id = readCookie(request, SESSION_COOKIE)
  const existing = id === null ? undefined : state.sessions.get(id)

  if (existing && now - existing.createdAt <= SESSION_TTL_MS) return existing

  const session: Session = { latest: state.latest, createdAt: now, runTimes: [] }
  const sessionId = crypto.randomUUID()
  state.sessions.set(sessionId, session)
  pruneSessions(state, now)

  const secure = request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  response.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`,
  )
  return session
}

/** Caps how much engine work one visitor can request per minute. */
function allowRun(session: Session, now: number): boolean {
  session.runTimes = session.runTimes.filter((at) => now - at < 60_000)
  if (session.runTimes.length >= MAX_RUNS_PER_MINUTE) return false
  session.runTimes.push(now)
  return true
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
    const session = state.hosted ? sessionFor(state, request, response) : null
    const latest = session?.latest ?? state.latest
    const exportRelative = exportLocation(state)

    return sendJson(response, 200, {
      original: buildRunView(state.recording, 'A · original'),
      latest: latest.comparison,
      recording: {
        path: state.hosted ? state.recordingPath : toWebPath(relative(state.root, state.recordingPath)),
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
    const session = state.hosted ? sessionFor(state, request, response) : null
    if (session && !allowRun(session, Date.now())) {
      throw new HttpError(429, 'too many runs from this browser; wait a minute and try again')
    }

    const delayMs = readDelay(await readJsonBody(request))
    const forked = await forkTrace(state.recording, nextDatabase(state, 'fork'), 1, delayMs)
    const comparison = buildComparisonView(
      'fork',
      `Fork — attempt 1 responds after ${delayMs}ms`,
      state.recording,
      forked.trace,
    )
    const latest = { kind: 'fork' as const, label: comparison.label, comparison }
    if (session) session.latest = latest
    else state.latest = latest
    return sendJson(response, 200, { comparison })
  }

  if (method === 'POST' && path === '/api/fixed') {
    const session = state.hosted ? sessionFor(state, request, response) : null
    if (session && !allowRun(session, Date.now())) {
      throw new HttpError(429, 'too many runs from this browser; wait a minute and try again')
    }

    // Always the pinned original recording and its payment timing, never the
    // latest fork.
    const fixed = await replayFixed(state.recording, nextDatabase(state, 'fixed'))
    const comparison = buildComparisonView(
      'fixed',
      'Fix — one order per checkout, original payment timing',
      state.recording,
      fixed.trace,
    )
    const latest = { kind: 'fixed' as const, label: comparison.label, comparison }
    if (session) session.latest = latest
    else state.latest = latest
    return sendJson(response, 200, { comparison })
  }

  if (method === 'GET' && path === '/api/export') {
    const content = buildRegressionTest(state.recording)
    if (state.exportPath) writeExport(state.exportPath, state.recording)
    response.writeHead(200, {
      ...SECURITY_HEADERS,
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
    if (length > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large')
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
    ...SECURITY_HEADERS,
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
    throw new HttpError(500, 'web asset is unavailable')
  }
  response.writeHead(200, {
    ...SECURITY_HEADERS,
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
    console.error('[demo] trace validation failed:', error.message)
    sendJson(response, 500, { error: 'the recorded trace is not valid' })
    return
  }

  // Unexpected failures stay in the server log; the page gets a safe message.
  console.error('[demo] request failed:', error)
  sendJson(response, 500, { error: 'the demo could not complete this run' })
}

function toWebPath(path: string): string {
  return path.replace(/\\/g, '/')
}
