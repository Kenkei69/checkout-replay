import { basename } from 'node:path'
import { createBuggyHandler, createFixedHandler, runCheckoutFlow } from './checkout.ts'
import { compareTraces, type Divergence } from './compare.ts'
import { migrate, openDatabase, type Db } from './db.ts'
import type { ChargeInput, ChargeReceipt, PaymentProvider } from './provider.ts'
import { Recorder } from './recorder.ts'
import { logEvent, recordCharge, summarize } from './repository.ts'
import { VirtualScheduler } from './scheduler.ts'
import {
  TraceValidationError,
  buildTrace,
  validateTrace,
  type CheckoutTrace,
  type TraceFork,
  type TraceProviderCall,
} from './trace.ts'

export type ReplayResult = {
  /** True when every compared event, write, call and row matched. */
  matched: boolean
  /** All differences, in reporting order; the CLI prints the first one. */
  divergences: Divergence[]
  /** The trace the replay's own run produced (fresh ids, same shape). */
  trace: CheckoutTrace
  /** The recording the replay was driven by. */
  recording: CheckoutTrace
  dbPath: string
  provider: { supplied: number; unexpected: number; unused: number }
}

export type ForkResult = {
  /** The fork's own v1 trace, carrying its parent id and timing override. */
  trace: CheckoutTrace
  dbPath: string
  provider: { supplied: number; unexpected: number; unused: number }
  override: { attemptNumber: number; delayMs: number }
}

export type FixedReplayResult = {
  /** The fixed run's own trace; it can be compared, not strictly replayed. */
  trace: CheckoutTrace
  dbPath: string
  provider: { supplied: number; unexpected: number; unused: number }
  /** Provider charges and persisted orders are reported separately. */
  charges: number
  orders: number
}

/** The run needs a provider response the recording does not contain. */
export class ReplayProviderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReplayProviderError'
  }
}

type ProviderOptions = {
  /** attempt number -> replacement response delay, measured from the call. */
  delayOverrides?: ReadonlyMap<number, number>
  /** Strict replay checks each request and response against the recording. */
  strict: boolean
  /** Fork/fixed runs fail instead of inventing a response for a missing call. */
  failWhenExhausted: boolean
}

/**
 * Serves the recorded provider instead of simulating one.
 *
 * Each incoming charge consumes the next recorded call. In strict mode the
 * request and response timing must match the recording; fork mode may change
 * the response delay, and both fork and fixed mode allow recorded calls to go
 * unused when the behavior changes.
 *
 * A call the recording does not have is answered immediately so the run can
 * finish. Strict replay reports it as a divergence; fork and fixed runs record
 * a fatal error and the caller throws after the run, with a clear message.
 */
class ReplayPaymentProvider implements PaymentProvider {
  private db: Db
  private scheduler: VirtualScheduler
  private recorder: Recorder
  private recording: CheckoutTrace
  private options: ProviderOptions
  private sequence = 0
  private logicalCheckoutId: string | null = null
  readonly findings: Divergence[] = []
  suppliedCalls = 0
  unexpectedCalls = 0
  fatal: string | null = null

  constructor(
    db: Db,
    scheduler: VirtualScheduler,
    recorder: Recorder,
    recording: CheckoutTrace,
    options: ProviderOptions,
  ) {
    this.db = db
    this.scheduler = scheduler
    this.recorder = recorder
    this.recording = recording
    this.options = options
  }

  get unusedCalls(): TraceProviderCall[] {
    return this.recording.provider.calls.slice(this.suppliedCalls)
  }

  async charge(input: ChargeInput): Promise<ChargeReceipt> {
    this.sequence += 1
    const callId = `call_${this.sequence}`
    const requestedAtMs = this.scheduler.now()
    const recorded = this.recording.provider.calls[this.suppliedCalls]

    if (!recorded) return this.answerUnexpected(callId, input, requestedAtMs)

    const response = recorded.response
    if (!response) throw new Error(`provider.calls[${this.suppliedCalls}] has no recorded response`)

    const path = `provider.calls[${this.suppliedCalls}]`
    const delayMs = this.options.delayOverrides?.get(input.attemptNumber) ?? recorded.request.delayMs

    this.recorder.startProviderCall({
      callId,
      attemptNumber: input.attemptNumber,
      request: {
        checkoutId: input.checkoutId,
        amount: input.amount,
        delayMs,
        requestedAtMs,
      },
    })

    if (this.options.strict) {
      // The recording is a single logical checkout; the replay generates its
      // own id, so the invariant is that every provider call reuses one id.
      if (this.logicalCheckoutId === null) this.logicalCheckoutId = input.checkoutId
      else this.compareField(`${path}.request.checkoutId`, this.logicalCheckoutId, input.checkoutId)

      this.compareField(`${path}.attemptNumber`, recorded.attemptNumber, input.attemptNumber)
      this.compareField(`${path}.request.amount`, recorded.request.amount, input.amount)
      this.compareField(`${path}.request.requestedAtMs`, recorded.request.requestedAtMs, requestedAtMs)
    }

    this.suppliedCalls += 1

    await this.scheduler.sleep(delayMs)
    const at = this.scheduler.now()
    if (this.options.strict) this.compareField(`${path}.response.chargedAtMs`, response.chargedAtMs, at)

    this.recorder.finishProviderCall(callId, { reference: response.reference, chargedAtMs: at, status: 'captured' })
    recordCharge(this.db, this.recorder, {
      id: `chg_${response.reference}`,
      checkoutId: input.checkoutId,
      attemptNumber: input.attemptNumber,
      reference: response.reference,
      amount: input.amount,
      at,
    })
    logEvent(this.db, this.recorder, {
      checkoutId: input.checkoutId,
      at,
      kind: 'provider.charged',
      detail: `${response.reference} captured for attempt ${input.attemptNumber} after ${delayMs}ms`,
    })

    return { reference: response.reference, chargedAtMs: at }
  }

  private answerUnexpected(callId: string, input: ChargeInput, requestedAtMs: number): ChargeReceipt {
    this.unexpectedCalls += 1

    if (this.options.failWhenExhausted) {
      this.fatal = `the run needs a provider response the recording cannot supply: attempt ${input.attemptNumber} called the provider after ${this.recording.provider.calls.length} recorded call(s)`
    } else {
      this.findings.push({
        path: `provider.calls[${this.suppliedCalls}]`,
        expected: `no more than ${this.recording.provider.calls.length} provider call(s); the recording has no call for attempt ${input.attemptNumber}`,
        actual: { callId, attemptNumber: input.attemptNumber, amount: input.amount, requestedAtMs },
      })
    }

    this.recorder.startProviderCall({
      callId,
      attemptNumber: input.attemptNumber,
      request: { checkoutId: input.checkoutId, amount: input.amount, delayMs: 0, requestedAtMs },
    })
    const reference = `pay_unrecorded_${this.sequence}`
    const at = requestedAtMs
    this.recorder.finishProviderCall(callId, { reference, chargedAtMs: at, status: 'captured' })
    recordCharge(this.db, this.recorder, {
      id: `chg_${reference}`,
      checkoutId: input.checkoutId,
      attemptNumber: input.attemptNumber,
      reference,
      amount: input.amount,
      at,
    })
    logEvent(this.db, this.recorder, {
      checkoutId: input.checkoutId,
      at,
      kind: 'provider.charged',
      detail: `${reference} captured for attempt ${input.attemptNumber} after 0ms`,
    })

    return { reference, chargedAtMs: at }
  }

  private compareField(path: string, expected: unknown, actual: unknown) {
    if (!Object.is(expected, actual)) this.findings.push({ path, expected, actual })
  }
}

type HandlerMode = 'buggy' | 'fixed'

type RecordedRunOptions = {
  dbPath: string
  handler: HandlerMode
  strictProvider: boolean
  failWhenExhausted: boolean
  delayOverrides?: ReadonlyMap<number, number>
  fork?: TraceFork
  tracePrefix: string
}

type RecordedRun = {
  trace: CheckoutTrace
  supplied: number
  unexpected: number
  unused: TraceProviderCall[]
  findings: Divergence[]
}

/**
 * Runs the real checkout flow, on a fresh database, driven by a saved v1 trace:
 * the recorded cart, client timeout, retry settings and provider calls. The
 * scheduler drains far enough for the retry chain to finish, including a late
 * response, and the final rows are read back from SQLite.
 *
 * The caller chooses the handler (buggy for strict replay and forks, fixed for
 * the Phase 4 comparison run) and how the provider treats the recording.
 */
async function executeRecordedRun(recording: CheckoutTrace, options: RecordedRunOptions): Promise<RecordedRun> {
  const { settings } = recording.scenario

  let lastRecordedMs = 0
  let longestRecordedDelayMs = 0
  for (const event of recording.events) lastRecordedMs = Math.max(lastRecordedMs, event.atMs)
  for (const call of recording.provider.calls) {
    longestRecordedDelayMs = Math.max(longestRecordedDelayMs, call.request.delayMs)
    lastRecordedMs = Math.max(lastRecordedMs, call.response?.chargedAtMs ?? call.request.requestedAtMs)
  }
  if (settings.runUntilMs < lastRecordedMs) {
    throw new TraceValidationError(
      `runUntilMs ${settings.runUntilMs} is earlier than the recorded work at ${lastRecordedMs}ms`,
      'scenario.settings.runUntilMs',
    )
  }

  // Drain horizon: the recorded run-until plus a bound on the retry chain. Fork
  // overrides can push a response past the recorded work, so the longest
  // override delay is included too.
  const overrideDelays = options.delayOverrides ? [...options.delayOverrides.values()] : []
  const maxDelayMs = Math.max(longestRecordedDelayMs, ...overrideDelays)
  const drainUntilMs = Math.max(
    settings.runUntilMs,
    lastRecordedMs,
    settings.maxAttempts * (settings.clientTimeoutMs + settings.retryDelayMs) + maxDelayMs,
  )

  const db = openDatabase(options.dbPath)
  migrate(db, options.handler === 'fixed' ? 'fixed' : 'buggy')

  try {
    const scheduler = new VirtualScheduler()
    const recorder = new Recorder()
    const provider = new ReplayPaymentProvider(db, scheduler, recorder, recording, {
      delayOverrides: options.delayOverrides,
      strict: options.strictProvider,
      failWhenExhausted: options.failWhenExhausted,
    })
    const handler =
      options.handler === 'fixed'
        ? createFixedHandler({ db, provider, scheduler, recorder })
        : createBuggyHandler({ db, provider, scheduler, recorder })

    const running = runCheckoutFlow(
      { db, scheduler, recorder, handler },
      {
        input: recording.scenario.input,
        settings: {
          clientTimeoutMs: settings.clientTimeoutMs,
          retryDelayMs: settings.retryDelayMs,
          maxAttempts: settings.maxAttempts,
        },
      },
    )
    await scheduler.runUntil(drainUntilMs)
    const flow = await running

    if (provider.fatal) throw new ReplayProviderError(provider.fatal)

    const report = summarize(db)
    const snapshot = recorder.snapshot()

    const trace = buildTrace({
      scenario: {
        name: recording.scenario.name,
        label: recording.scenario.label,
        summary: recording.scenario.summary,
      },
      input: recording.scenario.input,
      settings: recording.scenario.settings,
      checkout: report.checkout,
      events: snapshot.events,
      writes: snapshot.writes,
      calls: snapshot.calls,
      finalState: { attempts: report.attempts, charges: report.charges, orders: report.orders },
      flow: { clientOutcome: flow.clientOutcome },
      dbFileName: basename(options.dbPath),
      metadata: {
        traceId: `${options.tracePrefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        recordedAt: new Date().toISOString(),
      },
      fork: options.fork,
    })

    // Every produced trace must be a well-formed v1 trace too.
    validateTrace(trace)

    return {
      trace,
      supplied: provider.suppliedCalls,
      unexpected: provider.unexpectedCalls,
      unused: provider.unusedCalls,
      findings: provider.findings,
    }
  } finally {
    db.close()
  }
}

/**
 * Strict replay, unchanged from Phase 3: the buggy handler and schema, every
 * recorded call supplied in order, and a field-by-field comparison. Any
 * difference (including an unexpected or unused call) is reported.
 */
export async function replayTrace(recording: CheckoutTrace, dbPath: string): Promise<ReplayResult> {
  validateTrace(recording)

  const run = await executeRecordedRun(recording, {
    dbPath,
    handler: 'buggy',
    strictProvider: true,
    failWhenExhausted: false,
    tracePrefix: 'rpl',
  })

  const divergences: Divergence[] = [...run.findings]
  for (const [offset, call] of run.unused.entries()) {
    divergences.push({
      path: `provider.calls[${run.supplied + offset}]`,
      expected: { callId: call.callId, attemptNumber: call.attemptNumber, request: call.request },
      actual: 'no provider call was made',
    })
  }
  divergences.push(...compareTraces(recording, run.trace))

  return {
    matched: divergences.length === 0,
    divergences,
    trace: run.trace,
    recording,
    dbPath,
    provider: {
      supplied: run.supplied,
      unexpected: run.unexpected,
      unused: run.unused.length,
    },
  }
}

/**
 * Forks a recording: the same buggy flow and recorded calls, but one attempt's
 * provider response is delayed by `delayMs` from the moment that attempt calls
 * the provider. The scheduler decides the timeout and retry outcome.
 *
 * Recorded calls may go unused when the changed timing skips an attempt. If the
 * new behavior needs a response the recording does not have, the fork fails.
 */
export async function forkTrace(
  recording: CheckoutTrace,
  dbPath: string,
  attemptNumber: number,
  delayMs: number,
): Promise<ForkResult> {
  validateTrace(recording)

  const recordedCall = recording.provider.calls.find((call) => call.attemptNumber === attemptNumber)
  if (!recordedCall) {
    const attempts = [...new Set(recording.provider.calls.map((call) => call.attemptNumber))].join(', ')
    throw new Error(`attempt ${attemptNumber} has no recorded provider call; recorded attempts: ${attempts || 'none'}`)
  }

  const fork: TraceFork = {
    parentTraceId: recording.metadata.traceId,
    overrides: [{ attemptNumber, delayMs }],
  }

  const run = await executeRecordedRun(recording, {
    dbPath,
    handler: 'buggy',
    strictProvider: false,
    failWhenExhausted: true,
    delayOverrides: new Map([[attemptNumber, delayMs]]),
    fork,
    tracePrefix: 'frk',
  })

  return {
    trace: run.trace,
    dbPath,
    provider: { supplied: run.supplied, unexpected: run.unexpected, unused: run.unused.length },
    override: { attemptNumber, delayMs },
  }
}

/**
 * Phase 4 fixed replay: the original trace's input, settings and recorded
 * payment timing, run with the fixed handler and the fixed schema. The outcome
 * is captured as a trace so it can be compared with the original recording.
 */
export async function replayFixed(recording: CheckoutTrace, dbPath: string): Promise<FixedReplayResult> {
  validateTrace(recording)

  const run = await executeRecordedRun(recording, {
    dbPath,
    handler: 'fixed',
    strictProvider: true,
    failWhenExhausted: true,
    tracePrefix: 'fix',
  })

  return {
    trace: run.trace,
    dbPath,
    provider: { supplied: run.supplied, unexpected: run.unexpected, unused: run.unused.length },
    charges: run.trace.database.finalState.charges.length,
    orders: run.trace.summary.orderCount,
  }
}
