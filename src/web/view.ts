import { compareRuns, describeDivergence } from '../compare.ts'
import type { CheckoutTrace, TraceSettings } from '../trace.ts'

export type EventPhase = 'timeout' | 'retry' | 'provider' | 'order' | 'reuse' | 'attempt' | 'checkout' | 'other'

const PHASES: Record<string, EventPhase> = {
  'client.timeout': 'timeout',
  'retry.started': 'retry',
  'provider.charged': 'provider',
  'order.created': 'order',
  'order.reused': 'reuse',
  'attempt.started': 'attempt',
  'attempt.succeeded': 'attempt',
  'checkout.created': 'checkout',
  'checkout.completed': 'checkout',
}

export type EventView = { seq: number; atMs: number; kind: string; phase: EventPhase; detail: string }

export type CallView = {
  attemptNumber: number
  delayMs: number
  requestedAtMs: number
  chargedAtMs: number | null
  reference: string | null
}

export type AttemptView = {
  attemptNumber: number
  startedAtMs: number
  finishedAtMs: number | null
  outcome: string
  clientTimedOut: boolean
  paymentReference: string | null
}

export type OrderView = {
  orderId: string
  attemptNumber: number
  chargeReference: string
  amount: number
  status: string
  createdAtMs: number
}

export type ChargeView = {
  chargeId: string
  attemptNumber: number
  reference: string
  amount: number
  chargedAtMs: number
}

export type OrderWriteView = { atMs: number; action: string; orderId: string; attemptNumber: number | null }

export type RunView = {
  traceId: string
  scenario: string
  scenarioLabel: string
  clientOutcome: string
  checkoutId: string
  amount: number
  currency: string
  settings: TraceSettings
  events: EventView[]
  calls: CallView[]
  attempts: AttemptView[]
  orders: OrderView[]
  charges: ChargeView[]
  orderWrites: OrderWriteView[]
  orderCount: number
  chargeCount: number
  providerCalls: number
  duplicate: boolean
}

export type ComparisonKind = 'baseline' | 'fork' | 'fixed'

export type FirstDifferenceView = {
  path: string
  eventIndex: number | null
  text: string
}

export type ComparisonView = {
  kind: ComparisonKind
  label: string
  matches: boolean
  firstDifference: FirstDifferenceView | null
  expected: RunView
  actual: RunView
}

export function buildRunView(trace: CheckoutTrace, label: string): RunView {
  const orders = trace.database.finalState.orders
  const orderById = new Map(orders.map((order) => [order.orderId, order]))

  return {
    traceId: trace.metadata.traceId,
    scenario: trace.scenario.name,
    scenarioLabel: `${label} · ${trace.scenario.label}`,
    clientOutcome: trace.summary.clientOutcome,
    checkoutId: trace.scenario.checkout.id,
    amount: trace.scenario.checkout.amount,
    currency: trace.scenario.checkout.currency,
    settings: trace.scenario.settings,
    events: trace.events.map((event) => ({
      seq: event.seq,
      atMs: event.atMs,
      kind: event.kind,
      phase: PHASES[event.kind] ?? 'other',
      detail: event.detail,
    })),
    calls: trace.provider.calls.map((call) => ({
      attemptNumber: call.attemptNumber,
      delayMs: call.request.delayMs,
      requestedAtMs: call.request.requestedAtMs,
      chargedAtMs: call.response?.chargedAtMs ?? null,
      reference: call.response?.reference ?? null,
    })),
    attempts: [...trace.database.finalState.attempts]
      .sort((left, right) => left.attemptNumber - right.attemptNumber)
      .map((attempt) => ({
        attemptNumber: attempt.attemptNumber,
        startedAtMs: attempt.startedAtMs,
        finishedAtMs: attempt.finishedAtMs,
        outcome: attempt.outcome,
        clientTimedOut: attempt.clientTimedOut,
        paymentReference: attempt.paymentReference,
      })),
    orders: orders.map((order) => ({
      orderId: order.orderId,
      attemptNumber: order.attemptNumber,
      chargeReference: order.chargeReference,
      amount: order.amount,
      status: order.status,
      createdAtMs: order.createdAtMs,
    })),
    charges: trace.database.finalState.charges.map((charge) => ({
      chargeId: charge.chargeId,
      attemptNumber: charge.attemptNumber,
      reference: charge.reference,
      amount: charge.amount,
      chargedAtMs: charge.chargedAtMs,
    })),
    orderWrites: trace.database.writes
      .filter((write) => write.table === 'orders')
      .map((write) => ({
        atMs: write.atMs,
        action: write.action,
        orderId: write.key,
        attemptNumber: orderById.get(write.key)?.attemptNumber ?? null,
      })),
    orderCount: orders.length,
    chargeCount: trace.database.finalState.charges.length,
    providerCalls: trace.provider.calls.length,
    duplicate: trace.summary.duplicate,
  }
}

/**
 * Comparison data for the page (and anything else that wants the same shape).
 * The first timeline difference, when there is one, is the event index both
 * timelines highlight.
 */
export function buildComparisonView(
  kind: ComparisonKind,
  label: string,
  expectedTrace: CheckoutTrace,
  actualTrace: CheckoutTrace,
): ComparisonView {
  const comparison = compareRuns(expectedTrace, actualTrace)
  const timeline = comparison.firstTimelineDifference
  const difference = timeline ?? comparison.divergences[0] ?? null
  const match = timeline?.path.match(/^events\[(\d+)\]$/)

  return {
    kind,
    label,
    matches: comparison.matches,
    firstDifference: difference
      ? {
          path: difference.path,
          eventIndex: match ? Number(match[1]) : null,
          text: describeDivergence(difference),
        }
      : null,
    expected: buildRunView(expectedTrace, 'A · original'),
    actual: buildRunView(actualTrace, 'B · latest'),
  }
}
