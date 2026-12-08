import type { Db } from './db.ts'
import type { Recorder } from './recorder.ts'
import { logEvent, recordCharge } from './repository.ts'
import type { VirtualScheduler } from './scheduler.ts'

/**
 * A simulated payment provider.
 *
 * `charge` resolves after the delay its behaviour chooses. The charge is
 * recorded in the `charges` table keyed by the logical checkout id, so two
 * attempts to buy one checkout are visible as two provider charges even when
 * only one purchase was intended.
 */
export type ProviderBehaviour = {
  name: string
  description: string
  delayFor(attemptNumber: number): number
}

export const PROVIDER_BEHAVIOURS = {
  prompt: {
    name: 'prompt',
    description: 'Answers every attempt in 120ms, well inside the 400ms client timeout.',
    delayFor: () => 120,
  },
  lateSuccess: {
    name: 'late-success',
    description: 'Attempt 1 answers at 900ms (after the 400ms timeout); attempt 2 answers in 120ms.',
    delayFor: (attemptNumber: number) => (attemptNumber === 1 ? 900 : 120),
  },
} satisfies Record<string, ProviderBehaviour>

export type ChargeInput = {
  checkoutId: string
  attemptNumber: number
  amount: number
}

export type ChargeReceipt = {
  reference: string
  chargedAtMs: number
}

/** What the checkout handler needs from a provider: one charge request. */
export type PaymentProvider = {
  charge(input: ChargeInput): Promise<ChargeReceipt>
}

export class SimulatedPaymentProvider implements PaymentProvider {
  private db: Db
  private scheduler: VirtualScheduler
  private behaviour: ProviderBehaviour
  private recorder: Recorder
  private sequence = 0

  constructor(db: Db, scheduler: VirtualScheduler, behaviour: ProviderBehaviour, recorder: Recorder) {
    this.db = db
    this.scheduler = scheduler
    this.behaviour = behaviour
    this.recorder = recorder
  }

  async charge(input: ChargeInput): Promise<ChargeReceipt> {
    // The reference is allocated when the charge starts, so attempt 1 keeps
    // pay_001 even when its response arrives after the retry's.
    this.sequence += 1
    const reference = `pay_${String(this.sequence).padStart(3, '0')}`
    const callId = `call_${this.sequence}`
    const delay = this.behaviour.delayFor(input.attemptNumber)

    this.recorder.startProviderCall({
      callId,
      attemptNumber: input.attemptNumber,
      request: {
        checkoutId: input.checkoutId,
        amount: input.amount,
        delayMs: delay,
        requestedAtMs: this.scheduler.now(),
      },
    })

    await this.scheduler.sleep(delay)

    const at = this.scheduler.now()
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
      detail: `${reference} captured for attempt ${input.attemptNumber} after ${delay}ms`,
    })

    return { reference, chargedAtMs: at }
  }
}
