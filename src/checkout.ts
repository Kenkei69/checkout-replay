import type { Db } from './db.ts'
import type { PaymentProvider } from './provider.ts'
import type { Recorder } from './recorder.ts'
import {
  attemptIdFor,
  completeAttempt,
  createCheckout,
  getAttempt,
  insertOrder,
  insertOrderOnce,
  logEvent,
  markAttemptTimedOut,
  startAttempt,
} from './repository.ts'
import type { VirtualScheduler } from './scheduler.ts'
import type { CheckoutInput } from './trace.ts'

export const CLIENT_TIMEOUT_MS = 400
export const RETRY_DELAY_MS = 150
export const MAX_ATTEMPTS = 2

export type AttemptInput = {
  checkoutId: string
  attemptNumber: number
  amount: number
}

export type AttemptHandler = {
  start(input: AttemptInput): Promise<void>
}

export type CheckoutDeps = {
  db: Db
  provider: PaymentProvider
  scheduler: VirtualScheduler
  recorder: Recorder
}

/**
 * The Phase 1 handler, deliberately left buggy for the replay demo.
 *
 * It treats "the provider has not answered yet" as "the payment did not happen".
 * The client races the attempt against a timeout and then retries, but nothing
 * cancels or reconciles the work that is still in flight:
 *
 *   1. the abandoned attempt keeps waiting on the provider;
 *   2. when the provider finally answers, this same continuation inserts an
 *      order for a checkout the client already gave up on;
 *   3. the retry, using the same checkout id, inserts another one;
 *   4. orders has no UNIQUE(checkout_id), so SQLite accepts both.
 *
 * A correct handler would make the attempt idempotent per checkout id, ignore or
 * reconcile responses that arrive after the client timeout, and back the insert
 * with a unique constraint. Do not fix it here: later phases demo the fix.
 */
export function createBuggyHandler(deps: CheckoutDeps): AttemptHandler {
  const { db, provider, scheduler, recorder } = deps

  async function start(input: AttemptInput): Promise<void> {
    const attemptId = attemptIdFor(input.checkoutId, input.attemptNumber)

    startAttempt(db, recorder, {
      id: attemptId,
      checkoutId: input.checkoutId,
      attemptNumber: input.attemptNumber,
      at: scheduler.now(),
    })
    logEvent(db, recorder, {
      checkoutId: input.checkoutId,
      at: scheduler.now(),
      kind: 'attempt.started',
      detail: `attempt ${input.attemptNumber} charges ${input.amount}`,
    })

    // This await outlives the client's timeout. Nobody cancels it.
    const charge = await provider.charge(input)
    const late = getAttempt(db, attemptId)?.client_timed_out === 1

    completeAttempt(db, recorder, { id: attemptId, at: scheduler.now(), reference: charge.reference })
    logEvent(db, recorder, {
      checkoutId: input.checkoutId,
      at: scheduler.now(),
      kind: 'attempt.succeeded',
      detail: late
        ? `attempt ${input.attemptNumber} answered after the client timed out`
        : `attempt ${input.attemptNumber} answered`,
    })

    const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    insertOrder(db, recorder, {
      id: orderId,
      checkoutId: input.checkoutId,
      attemptNumber: input.attemptNumber,
      chargeReference: charge.reference,
      amount: input.amount,
      status: 'confirmed',
      at: scheduler.now(),
    })
    logEvent(db, recorder, {
      checkoutId: input.checkoutId,
      at: scheduler.now(),
      kind: 'order.created',
      detail: `${orderId} from attempt ${input.attemptNumber}${late ? ' (late duplicate)' : ''}`,
    })
  }

  return { start }
}

/**
 * Phase 4 fixed handler: the same client flow and the same provider calls, but
 * the order write is idempotent per logical checkout. Combined with the fixed
 * schema's UNIQUE(checkout_id), a second attempt that resolves after the first
 * order was persisted gets that existing order back instead of inserting a
 * duplicate. It still charges both attempts: payment idempotency is a separate
 * problem and is deliberately not addressed here.
 */
export function createFixedHandler(deps: CheckoutDeps): AttemptHandler {
  const { db, provider, scheduler, recorder } = deps

  async function start(input: AttemptInput): Promise<void> {
    const attemptId = attemptIdFor(input.checkoutId, input.attemptNumber)

    startAttempt(db, recorder, {
      id: attemptId,
      checkoutId: input.checkoutId,
      attemptNumber: input.attemptNumber,
      at: scheduler.now(),
    })
    logEvent(db, recorder, {
      checkoutId: input.checkoutId,
      at: scheduler.now(),
      kind: 'attempt.started',
      detail: `attempt ${input.attemptNumber} charges ${input.amount}`,
    })

    const charge = await provider.charge(input)
    const late = getAttempt(db, attemptId)?.client_timed_out === 1

    completeAttempt(db, recorder, { id: attemptId, at: scheduler.now(), reference: charge.reference })
    logEvent(db, recorder, {
      checkoutId: input.checkoutId,
      at: scheduler.now(),
      kind: 'attempt.succeeded',
      detail: late
        ? `attempt ${input.attemptNumber} answered after the client timed out`
        : `attempt ${input.attemptNumber} answered`,
    })

    const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
    const { order, inserted } = insertOrderOnce(db, recorder, {
      id: orderId,
      checkoutId: input.checkoutId,
      attemptNumber: input.attemptNumber,
      chargeReference: charge.reference,
      amount: input.amount,
      status: 'confirmed',
      at: scheduler.now(),
    })
    logEvent(db, recorder, {
      checkoutId: input.checkoutId,
      at: scheduler.now(),
      kind: inserted ? 'order.created' : 'order.reused',
      detail: inserted
        ? `${order.id} from attempt ${input.attemptNumber}${late ? ' (late duplicate)' : ''}`
        : `${order.id} from attempt ${input.attemptNumber} (existing order reused)`,
    })
  }

  return { start }
}

export type AttemptOutcome = 'settled' | 'timed_out' | 'failed'

export type FlowResult = {
  checkoutId: string
  clientOutcome: AttemptOutcome
  attempts: number
  retried: boolean
}

export type FlowSettings = {
  clientTimeoutMs: number
  retryDelayMs: number
  maxAttempts: number
}

/** The Phase 1 timings. A replay passes the settings recorded in its trace. */
export const FLOW_SETTINGS: FlowSettings = {
  clientTimeoutMs: CLIENT_TIMEOUT_MS,
  retryDelayMs: RETRY_DELAY_MS,
  maxAttempts: MAX_ATTEMPTS,
}

export type FlowOptions = {
  input: CheckoutInput
  settings?: Partial<FlowSettings>
}

/**
 * The client side of the checkout: one logical checkout id, a client deadline
 * per attempt, and retries that deliberately reuse the same id. The settings
 * default to the Phase 1 timings; a replay passes the recorded ones.
 */
export async function runCheckoutFlow(
  deps: Pick<CheckoutDeps, 'db' | 'scheduler' | 'recorder'> & { handler: AttemptHandler },
  options: FlowOptions,
): Promise<FlowResult> {
  const { db, scheduler, recorder, handler } = deps
  const settings: FlowSettings = { ...FLOW_SETTINGS, ...options.settings }
  const amount = options.input.amount
  const checkoutId = `chk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`

  createCheckout(db, recorder, { id: checkoutId, amount, at: scheduler.now() })
  logEvent(db, recorder, {
    checkoutId,
    at: scheduler.now(),
    kind: 'checkout.created',
    detail: `checkout ${checkoutId} for ${amount} ${options.input.currency}`,
  })

  for (let attemptNumber = 1; ; attemptNumber += 1) {
    const outcome = await withClientTimeout(
      deps,
      settings.clientTimeoutMs,
      checkoutId,
      attemptNumber,
      handler.start({ checkoutId, attemptNumber, amount }),
    )

    if (outcome === 'settled') {
      logEvent(db, recorder, {
        checkoutId,
        at: scheduler.now(),
        kind: 'checkout.completed',
        detail:
          attemptNumber === 1
            ? 'client received a response on attempt 1'
            : `client settled on attempt ${attemptNumber}`,
      })
      return { checkoutId, clientOutcome: 'settled', attempts: attemptNumber, retried: attemptNumber > 1 }
    }

    if (attemptNumber >= settings.maxAttempts) {
      logEvent(db, recorder, {
        checkoutId,
        at: scheduler.now(),
        kind: 'checkout.completed',
        detail: `client ${outcome} on attempt ${attemptNumber}`,
      })
      return { checkoutId, clientOutcome: outcome, attempts: attemptNumber, retried: attemptNumber > 1 }
    }

    logEvent(db, recorder, {
      checkoutId,
      at: scheduler.now(),
      kind: 'client.timeout',
      detail: `no response within ${settings.clientTimeoutMs}ms; scheduling a retry with the same checkout id`,
    })
    await scheduler.sleep(settings.retryDelayMs)

    logEvent(db, recorder, {
      checkoutId,
      at: scheduler.now(),
      kind: 'retry.started',
      detail: `attempt ${attemptNumber + 1} reuses checkout ${checkoutId}`,
    })
  }
}

/**
 * Races the attempt against the client deadline. The attempt itself is not
 * cancelled when the deadline wins: that omission is the bug. The attempt's work
 * keeps running and records the `client_timed_out` flag so the late success is
 * attributable.
 */
async function withClientTimeout(
  deps: Pick<CheckoutDeps, 'db' | 'scheduler' | 'recorder'>,
  clientTimeoutMs: number,
  checkoutId: string,
  attemptNumber: number,
  work: Promise<void>,
): Promise<AttemptOutcome> {
  const settled = work.then(
    () => 'settled' as const,
    () => 'failed' as const,
  )
  const timeout = deps.scheduler.sleep(clientTimeoutMs).then(() => 'timed_out' as const)
  const outcome = await Promise.race([settled, timeout])

  if (outcome === 'timed_out') {
    markAttemptTimedOut(deps.db, deps.recorder, {
      attemptId: attemptIdFor(checkoutId, attemptNumber),
      at: deps.scheduler.now(),
    })
  }

  return outcome
}
