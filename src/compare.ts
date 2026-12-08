import type { CheckoutTrace, TraceAttempt, TraceCharge, TraceOrder, TraceProviderCall } from './trace.ts'

/**
 * One difference between a recording and a replay, located by the trace field
 * it was read from.
 */
export type Divergence = {
  path: string
  expected: unknown
  actual: unknown
}

export function describeDivergence(divergence: Divergence): string {
  return `${divergence.path}: expected ${show(divergence.expected)}, actual ${show(divergence.actual)}`
}

function show(value: unknown): string {
  if (value === undefined) return 'nothing'
  if (typeof value === 'string') return JSON.stringify(value)
  return JSON.stringify(value)
}

type Add = (path: string, expected: unknown, actual: unknown) => void

/**
 * Compares the recording with the trace the replay produced.
 *
 * Only identifiers that are generated per run are normalized: the checkout id
 * and the order ids. They are mapped token-for-token (`<checkout>`,
 * `<order:1>`, ...), so a reference that points at the wrong record is not
 * hidden: it has no mapping and stays as a raw value. Payment references
 * (`pay_...`), charge ids (`chg_<reference>`) and attempt ids
 * (`<checkout>_a<n>`) are compared as recorded.
 *
 * The passes run in reporting order; the caller surfaces the first divergence.
 */
export function compareTraces(expected: CheckoutTrace, actual: CheckoutTrace): Divergence[] {
  const divergences: Divergence[] = []
  const add: Add = (path, expectedValue, actualValue) => {
    if (!Object.is(expectedValue, actualValue)) {
      divergences.push({ path, expected: expectedValue, actual: actualValue })
    }
  }

  const normalizeExpected = buildNormalizer(expected)
  const normalizeActual = buildNormalizer(actual)

  compareProviderCalls(expected.provider.calls, actual.provider.calls, normalizeExpected, normalizeActual, add)

  const expectedState = expected.database.finalState
  const actualState = actual.database.finalState

  // A missing or extra row is the clearest difference, so counts come first.
  add('database.finalState.attempts.length', expectedState.attempts.length, actualState.attempts.length)
  add('database.finalState.charges.length', expectedState.charges.length, actualState.charges.length)
  add('database.finalState.orders.length', expectedState.orders.length, actualState.orders.length)

  add('events.length', expected.events.length, actual.events.length)
  for (let index = 0; index < Math.min(expected.events.length, actual.events.length); index += 1) {
    const path = `events[${index}]`
    const left = expected.events[index]!
    const right = actual.events[index]!
    add(`${path}.seq`, left.seq, right.seq)
    add(`${path}.atMs`, left.atMs, right.atMs)
    add(`${path}.kind`, left.kind, right.kind)
    add(`${path}.detail`, normalizeExpected(left.detail), normalizeActual(right.detail))
  }

  add('database.writes.length', expected.database.writes.length, actual.database.writes.length)
  for (let index = 0; index < Math.min(expected.database.writes.length, actual.database.writes.length); index += 1) {
    const path = `database.writes[${index}]`
    const left = expected.database.writes[index]!
    const right = actual.database.writes[index]!
    add(`${path}.seq`, left.seq, right.seq)
    add(`${path}.atMs`, left.atMs, right.atMs)
    add(`${path}.table`, left.table, right.table)
    add(`${path}.action`, left.action, right.action)
    add(`${path}.key`, normalizeExpected(left.key), normalizeActual(right.key))
  }

  add(
    'database.finalState.checkout.id',
    normalizeExpected(expectedState.checkout.id),
    normalizeActual(actualState.checkout.id),
  )
  add('database.finalState.checkout.amount', expectedState.checkout.amount, actualState.checkout.amount)
  add('database.finalState.checkout.currency', expectedState.checkout.currency, actualState.checkout.currency)
  add('database.finalState.checkout.createdAtMs', expectedState.checkout.createdAtMs, actualState.checkout.createdAtMs)

  compareAttempts(expectedState.attempts, actualState.attempts, normalizeExpected, normalizeActual, add)
  compareCharges(expectedState.charges, actualState.charges, add)
  compareOrders(expectedState.orders, actualState.orders, normalizeExpected, normalizeActual, add)

  const summaryFields = ['clientOutcome', 'attemptCount', 'timedOutAttempts', 'providerCalls', 'orderCount', 'duplicate'] as const
  for (const field of summaryFields) {
    add(`summary.${field}`, expected.summary[field], actual.summary[field])
  }

  return divergences
}

/**
 * A stable projection of a trace: generated ids are replaced with tokens and
 * run-specific metadata and the database file name are dropped. Two replays of
 * the same recording must produce identical projections.
 */
export function normalizeTrace(trace: CheckoutTrace): unknown {
  const normalize = buildNormalizer(trace)
  const state = trace.database.finalState

  return {
    scenario: {
      name: trace.scenario.name,
      label: trace.scenario.label,
      summary: trace.scenario.summary,
      input: trace.scenario.input,
      settings: trace.scenario.settings,
      checkout: {
        amount: trace.scenario.checkout.amount,
        currency: trace.scenario.checkout.currency,
        createdAtMs: trace.scenario.checkout.createdAtMs,
      },
    },
    provider: {
      calls: trace.provider.calls.map((call) => ({
        callId: call.callId,
        attemptNumber: call.attemptNumber,
        request: {
          checkoutId: normalize(call.request.checkoutId),
          amount: call.request.amount,
          delayMs: call.request.delayMs,
          requestedAtMs: call.request.requestedAtMs,
        },
        response: call.response
          ? {
              reference: call.response.reference,
              chargedAtMs: call.response.chargedAtMs,
              status: call.response.status,
            }
          : null,
      })),
    },
    events: trace.events.map((event) => ({
      seq: event.seq,
      atMs: event.atMs,
      kind: event.kind,
      detail: normalize(event.detail),
    })),
    writes: trace.database.writes.map((write) => ({
      seq: write.seq,
      atMs: write.atMs,
      table: write.table,
      action: write.action,
      key: normalize(write.key),
    })),
    finalState: {
      checkout: {
        id: normalize(state.checkout.id),
        amount: state.checkout.amount,
        currency: state.checkout.currency,
        createdAtMs: state.checkout.createdAtMs,
      },
      attempts: state.attempts.map((attempt) => ({ ...attempt, attemptId: normalize(attempt.attemptId) })),
      charges: state.charges,
      orders: state.orders.map((order) => ({
        ...order,
        orderId: normalize(order.orderId),
        checkoutId: normalize(order.checkoutId),
      })),
    },
    summary: trace.summary,
  }
}

/* --------------------------------- passes --------------------------------- */

function compareProviderCalls(
  expectedCalls: TraceProviderCall[],
  actualCalls: TraceProviderCall[],
  normalizeExpected: (text: string) => string,
  normalizeActual: (text: string) => string,
  add: Add,
) {
  add('provider.calls.length', expectedCalls.length, actualCalls.length)

  for (let index = 0; index < Math.min(expectedCalls.length, actualCalls.length); index += 1) {
    const path = `provider.calls[${index}]`
    const left = expectedCalls[index]!
    const right = actualCalls[index]!
    add(`${path}.callId`, left.callId, right.callId)
    add(`${path}.attemptNumber`, left.attemptNumber, right.attemptNumber)
    add(`${path}.request.amount`, left.request.amount, right.request.amount)
    add(`${path}.request.delayMs`, left.request.delayMs, right.request.delayMs)
    add(`${path}.request.requestedAtMs`, left.request.requestedAtMs, right.request.requestedAtMs)
    add(
      `${path}.request.checkoutId`,
      normalizeExpected(left.request.checkoutId),
      normalizeActual(right.request.checkoutId),
    )
    add(`${path}.response.reference`, left.response?.reference, right.response?.reference)
    add(`${path}.response.chargedAtMs`, left.response?.chargedAtMs, right.response?.chargedAtMs)
    add(`${path}.response.status`, left.response?.status, right.response?.status)
  }
}

function compareAttempts(
  expected: TraceAttempt[],
  actual: TraceAttempt[],
  normalizeExpected: (text: string) => string,
  normalizeActual: (text: string) => string,
  add: Add,
) {
  const actualByNumber = new Map(actual.map((attempt) => [attempt.attemptNumber, attempt]))
  const expectedNumbers = new Set(expected.map((attempt) => attempt.attemptNumber))

  expected.forEach((left, index) => {
    const path = `database.finalState.attempts[${index}]`
    const right = actualByNumber.get(left.attemptNumber)
    if (!right) {
      add(path, `attempt ${left.attemptNumber}`, 'missing')
      return
    }
    add(`${path}.attemptNumber`, left.attemptNumber, right.attemptNumber)
    add(`${path}.attemptId`, normalizeExpected(left.attemptId), normalizeActual(right.attemptId))
    add(`${path}.startedAtMs`, left.startedAtMs, right.startedAtMs)
    add(`${path}.finishedAtMs`, left.finishedAtMs, right.finishedAtMs)
    add(`${path}.outcome`, left.outcome, right.outcome)
    add(`${path}.clientTimedOut`, left.clientTimedOut, right.clientTimedOut)
    add(`${path}.paymentReference`, left.paymentReference, right.paymentReference)
  })

  actual.forEach((right, index) => {
    if (!expectedNumbers.has(right.attemptNumber)) {
      add(`database.finalState.attempts[${index}]`, 'no attempt recorded', `attempt ${right.attemptNumber}`)
    }
  })
}

function compareCharges(expected: TraceCharge[], actual: TraceCharge[], add: Add) {
  const actualByAttempt = new Map(actual.map((charge) => [charge.attemptNumber, charge]))
  const expectedNumbers = new Set(expected.map((charge) => charge.attemptNumber))

  expected.forEach((left, index) => {
    const path = `database.finalState.charges[${index}]`
    const right = actualByAttempt.get(left.attemptNumber)
    if (!right) {
      add(path, `charge for attempt ${left.attemptNumber}`, 'missing')
      return
    }
    add(`${path}.chargeId`, left.chargeId, right.chargeId)
    add(`${path}.attemptNumber`, left.attemptNumber, right.attemptNumber)
    add(`${path}.reference`, left.reference, right.reference)
    add(`${path}.amount`, left.amount, right.amount)
    add(`${path}.chargedAtMs`, left.chargedAtMs, right.chargedAtMs)
  })

  actual.forEach((right, index) => {
    if (!expectedNumbers.has(right.attemptNumber)) {
      add(`database.finalState.charges[${index}]`, 'no charge recorded', `charge for attempt ${right.attemptNumber}`)
    }
  })
}

function compareOrders(
  expected: TraceOrder[],
  actual: TraceOrder[],
  normalizeExpected: (text: string) => string,
  normalizeActual: (text: string) => string,
  add: Add,
) {
  for (let index = 0; index < Math.min(expected.length, actual.length); index += 1) {
    const path = `database.finalState.orders[${index}]`
    const left = expected[index]!
    const right = actual[index]!
    add(`${path}.orderId`, normalizeExpected(left.orderId), normalizeActual(right.orderId))
    add(`${path}.checkoutId`, normalizeExpected(left.checkoutId), normalizeActual(right.checkoutId))
    add(`${path}.attemptNumber`, left.attemptNumber, right.attemptNumber)
    add(`${path}.chargeReference`, left.chargeReference, right.chargeReference)
    add(`${path}.amount`, left.amount, right.amount)
    add(`${path}.status`, left.status, right.status)
    add(`${path}.createdAtMs`, left.createdAtMs, right.createdAtMs)
  }
}

/* ------------------------------- normalizing ------------------------------ */

/**
 * Maps this trace's generated ids onto comparison tokens. Order ids are mapped
 * by their persisted order (created-at, then attempt), which is the order
 * SQLite and the trace use.
 */
function buildNormalizer(trace: CheckoutTrace): (text: string) => string {
  const replacements: [string, string][] = [[trace.scenario.checkout.id, '<checkout>']]
  trace.database.finalState.orders.forEach((order, index) => {
    replacements.push([order.orderId, `<order:${index + 1}>`])
  })

  const ordered = replacements.sort((left, right) => right[0].length - left[0].length)
  return (text) => ordered.reduce((current, [id, token]) => current.split(id).join(token), text)
}

/* ------------------------- run-to-run comparison -------------------------- */

export type RunAttempt = {
  attemptNumber: number
  startedAtMs: number
  finishedAtMs: number | null
  outcome: string
  clientTimedOut: boolean
  paymentReference: string | null
}

export type RunOrderWrite = {
  atMs: number
  action: string
  orderId: string
  attemptNumber: number | null
}

export type RunOrder = {
  orderId: string
  attemptNumber: number
  chargeReference: string
  createdAtMs: number
}

export type RunSummary = {
  label: string
  traceId: string
  scenario: string
  clientOutcome: string
  attempts: RunAttempt[]
  orderWrites: RunOrderWrite[]
  orders: RunOrder[]
  orderCount: number
  chargeCount: number
  providerCalls: number
  duplicate: boolean
}

export type TimelineDifference = {
  path: string
  expected: unknown
  actual: unknown
}

export type RunComparison = {
  matches: boolean
  firstTimelineDifference: TimelineDifference | null
  expected: RunSummary
  actual: RunSummary
  divergences: Divergence[]
}

/** Per-run facts a comparison (or a later UI) can render without the traces. */
export function summarizeRun(trace: CheckoutTrace, label: string): RunSummary {
  const normalize = buildNormalizer(trace)
  const orders = trace.database.finalState.orders
  const orderById = new Map(orders.map((order) => [order.orderId, order]))

  return {
    label,
    traceId: trace.metadata.traceId,
    scenario: trace.scenario.name,
    clientOutcome: trace.summary.clientOutcome,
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
    orderWrites: trace.database.writes
      .filter((write) => write.table === 'orders')
      .map((write) => ({
        atMs: write.atMs,
        action: write.action,
        orderId: normalize(write.key),
        attemptNumber: orderById.get(write.key)?.attemptNumber ?? null,
      })),
    orders: orders.map((order) => ({
      orderId: normalize(order.orderId),
      attemptNumber: order.attemptNumber,
      chargeReference: order.chargeReference,
      createdAtMs: order.createdAtMs,
    })),
    orderCount: orders.length,
    chargeCount: trace.database.finalState.charges.length,
    providerCalls: trace.provider.calls.length,
    duplicate: trace.summary.duplicate,
  }
}

/**
 * The earliest event-level difference between two runs, with both timelines'
 * values. Details are ID-normalized so a fork's fresh checkout/order ids do not
 * register as a difference.
 */
export function firstTimelineDifference(
  expected: CheckoutTrace,
  actual: CheckoutTrace,
): TimelineDifference | null {
  const normalizeExpected = buildNormalizer(expected)
  const normalizeActual = buildNormalizer(actual)
  const shared = Math.min(expected.events.length, actual.events.length)

  for (let index = 0; index < shared; index += 1) {
    const left = expected.events[index]!
    const right = actual.events[index]!
    const expectedDetail = normalizeExpected(left.detail)
    const actualDetail = normalizeActual(right.detail)
    if (left.atMs !== right.atMs || left.kind !== right.kind || expectedDetail !== actualDetail) {
      return {
        path: `events[${index}]`,
        expected: { atMs: left.atMs, kind: left.kind, detail: expectedDetail },
        actual: { atMs: right.atMs, kind: right.kind, detail: actualDetail },
      }
    }
  }

  if (expected.events.length !== actual.events.length) {
    return { path: 'events.length', expected: expected.events.length, actual: actual.events.length }
  }

  return null
}

/**
 * Run-to-run comparison for forks, fixed runs and (later) the Phase 5 UI.
 * Divergent runs are normal: this never throws for a difference, it reports it.
 */
export function compareRuns(expected: CheckoutTrace, actual: CheckoutTrace): RunComparison {
  const divergences = compareTraces(expected, actual)

  return {
    matches: divergences.length === 0,
    firstTimelineDifference: firstTimelineDifference(expected, actual),
    expected: summarizeRun(expected, 'A'),
    actual: summarizeRun(actual, 'B'),
    divergences,
  }
}
