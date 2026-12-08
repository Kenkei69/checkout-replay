import type { Db } from './db.ts'
import type { SimulatedPaymentProvider } from './provider.ts'
import type { Recorder } from './recorder.ts'
import {
  attemptIdFor,
  completeAttempt,
  createCheckout,
  getAttempt,
  insertOrder,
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
  provider: SimulatedPaymentProvider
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

export type AttemptOutcome = 'settled' | 'timed_out' | 'failed'

export type FlowResult = {
  checkoutId: string
  clientOutcome: AttemptOutcome
  attempts: number
  retried: boolean
}

/**
 * The client side of the checkout: one logical checkout id, up to two attempts,
 * and a fresh retry that deliberately reuses the same id.
 */
export async function runCheckoutFlow(
  deps: Pick<CheckoutDeps, 'db' | 'scheduler' | 'recorder'> & { handler: AttemptHandler },
  options: { input: CheckoutInput },
): Promise<FlowResult> {
  const { db, scheduler, recorder, handler } = deps
  const amount = options.input.amount
  const checkoutId = `chk_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`

  createCheckout(db, recorder, { id: checkoutId, amount, at: scheduler.now() })
  logEvent(db, recorder, {
    checkoutId,
    at: scheduler.now(),
    kind: 'checkout.created',
    detail: `checkout ${checkoutId} for ${amount} ${options.input.currency}`,
  })

  const firstOutcome = await withClientTimeout(
    deps,
    checkoutId,
    1,
    handler.start({ checkoutId, attemptNumber: 1, amount }),
  )
  if (firstOutcome === 'settled') {
    logEvent(db, recorder, {
      checkoutId,
      at: scheduler.now(),
      kind: 'checkout.completed',
      detail: 'client received a response on attempt 1',
    })
    return { checkoutId, clientOutcome: 'settled', attempts: 1, retried: false }
  }

  logEvent(db, recorder, {
    checkoutId,
    at: scheduler.now(),
    kind: 'client.timeout',
    detail: `no response within ${CLIENT_TIMEOUT_MS}ms; scheduling a retry with the same checkout id`,
  })
  await scheduler.sleep(RETRY_DELAY_MS)

  logEvent(db, recorder, {
    checkoutId,
    at: scheduler.now(),
    kind: 'retry.started',
    detail: `attempt 2 reuses checkout ${checkoutId}`,
  })
  const secondOutcome = await withClientTimeout(
    deps,
    checkoutId,
    2,
    handler.start({ checkoutId, attemptNumber: 2, amount }),
  )

  logEvent(db, recorder, {
    checkoutId,
    at: scheduler.now(),
    kind: 'checkout.completed',
    detail: `client ${secondOutcome} on attempt 2`,
  })
  return { checkoutId, clientOutcome: secondOutcome, attempts: 2, retried: true }
}

/**
 * Races the attempt against the client deadline. The attempt itself is not
 * cancelled when the deadline wins: that omission is the bug. The attempt's work
 * keeps running and records the `client_timed_out` flag so the late success is
 * attributable.
 */
async function withClientTimeout(
  deps: Pick<CheckoutDeps, 'db' | 'scheduler' | 'recorder'>,
  checkoutId: string,
  attemptNumber: number,
  work: Promise<void>,
): Promise<AttemptOutcome> {
  const settled = work.then(
    () => 'settled' as const,
    () => 'failed' as const,
  )
  const timeout = deps.scheduler.sleep(CLIENT_TIMEOUT_MS).then(() => 'timed_out' as const)
  const outcome = await Promise.race([settled, timeout])

  if (outcome === 'timed_out') {
    markAttemptTimedOut(deps.db, deps.recorder, {
      attemptId: attemptIdFor(checkoutId, attemptNumber),
      at: deps.scheduler.now(),
    })
  }

  return outcome
}
