import { basename } from 'node:path'
import { createBuggyHandler, runCheckoutFlow } from './checkout.ts'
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

/**
 * Serves the recorded provider instead of simulating one.
 *
 * Each incoming charge must match the next recorded request: attempt number,
 * amount and requested-at time, with every call sharing one logical checkout
 * id. The recorded response is then delivered at its recorded virtual time, so
 * the checkout code decides the outcome and writes the database itself.
 *
 * A call the recording does not have is reported and answered immediately with
 * an `pay_unrecorded_*` reference, so the rest of the run (and the remaining
 * differences) can still be observed. Recorded calls that are never requested
 * are reported as unused by the caller.
 */
class ReplayPaymentProvider implements PaymentProvider {
  private db: Db
  private scheduler: VirtualScheduler
  private recorder: Recorder
  private recording: CheckoutTrace
  private sequence = 0
  private logicalCheckoutId: string | null = null
  readonly findings: Divergence[] = []
  suppliedCalls = 0
  unexpectedCalls = 0

  constructor(db: Db, scheduler: VirtualScheduler, recorder: Recorder, recording: CheckoutTrace) {
    this.db = db
    this.scheduler = scheduler
    this.recorder = recorder
    this.recording = recording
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
    this.recorder.startProviderCall({
      callId,
      attemptNumber: input.attemptNumber,
      request: {
        checkoutId: input.checkoutId,
        amount: input.amount,
        delayMs: recorded.request.delayMs,
        requestedAtMs,
      },
    })

    // The recording is a single logical checkout; the replay generates its own
    // id, so the invariant is that every provider call reuses one id.
    if (this.logicalCheckoutId === null) this.logicalCheckoutId = input.checkoutId
    else this.compareField(`${path}.request.checkoutId`, this.logicalCheckoutId, input.checkoutId)

    this.compareField(`${path}.attemptNumber`, recorded.attemptNumber, input.attemptNumber)
    this.compareField(`${path}.request.amount`, recorded.request.amount, input.amount)
    this.compareField(`${path}.request.requestedAtMs`, recorded.request.requestedAtMs, requestedAtMs)

    this.suppliedCalls += 1

    await this.scheduler.sleep(recorded.request.delayMs)
    const at = this.scheduler.now()
    this.compareField(`${path}.response.chargedAtMs`, response.chargedAtMs, at)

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
      detail: `${response.reference} captured for attempt ${input.attemptNumber} after ${recorded.request.delayMs}ms`,
    })

    return { reference: response.reference, chargedAtMs: at }
  }

  private answerUnexpected(callId: string, input: ChargeInput, requestedAtMs: number): ChargeReceipt {
    this.unexpectedCalls += 1
    this.findings.push({
      path: `provider.calls[${this.suppliedCalls}]`,
      expected: `no more than ${this.recording.provider.calls.length} provider call(s); the recording has no call for attempt ${input.attemptNumber}`,
      actual: { callId, attemptNumber: input.attemptNumber, amount: input.amount, requestedAtMs },
    })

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

/**
 * Executes the real checkout flow, on a fresh database, driven entirely by a
 * saved v1 trace: the recorded cart, client timeout, retry settings and provider
 * calls. The handler is still the Phase 1 buggy one.
 *
 * The scheduler drains far enough for the retry chain to finish, including a
 * late response, and the final rows are read back from SQLite. The replay's own
 * trace is built and validated, then compared with the recording.
 */
export async function replayTrace(recording: CheckoutTrace, dbPath: string): Promise<ReplayResult> {
  validateTrace(recording)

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

  // Drain horizon: the recorded run-until, plus a bound on the retry chain with
  // the recorded timings, so even a tampered timeout cannot leave the flow
  // waiting forever on a virtual clock that has stopped.
  const drainUntilMs = Math.max(
    settings.runUntilMs,
    lastRecordedMs,
    settings.maxAttempts * (settings.clientTimeoutMs + settings.retryDelayMs) + longestRecordedDelayMs,
  )

  const db = openDatabase(dbPath)
  migrate(db)

  try {
    const scheduler = new VirtualScheduler()
    const recorder = new Recorder()
    const provider = new ReplayPaymentProvider(db, scheduler, recorder, recording)
    const handler = createBuggyHandler({ db, provider, scheduler, recorder })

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
      dbFileName: basename(dbPath),
      metadata: {
        traceId: `rpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        recordedAt: new Date().toISOString(),
      },
    })

    // The replay's own output must be a well-formed trace too.
    validateTrace(trace)

    const unusedCalls = provider.unusedCalls
    const divergences: Divergence[] = [...provider.findings]
    for (const [offset, call] of unusedCalls.entries()) {
      divergences.push({
        path: `provider.calls[${provider.suppliedCalls + offset}]`,
        expected: { callId: call.callId, attemptNumber: call.attemptNumber, request: call.request },
        actual: 'no provider call was made',
      })
    }
    divergences.push(...compareTraces(recording, trace))

    return {
      matched: divergences.length === 0,
      divergences,
      trace,
      recording,
      dbPath,
      provider: {
        supplied: provider.suppliedCalls,
        unexpected: provider.unexpectedCalls,
        unused: unusedCalls.length,
      },
    }
  } finally {
    db.close()
  }
}
