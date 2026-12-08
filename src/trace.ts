import type { AttemptRow, ChargeRow, CheckoutRow, OrderRow } from './repository.ts'

/**
 * Trace format for the checkout replay.
 *
 * The format is versioned because later phases (deterministic replay, the
 * idempotency fix) will read traces recorded now. A reader must reject versions
 * it does not understand instead of guessing.
 *
 * Timestamps are virtual milliseconds from `VirtualScheduler`, not wall clock.
 * `metadata.recordedAt` is the only wall-clock value.
 */
export const TRACE_FORMAT = 'checkout-replay.trace' as const
export const TRACE_VERSION = 1 as const
export const TRACE_GENERATOR = 'checkout-replay/0.1.0'

export type CheckoutInput = {
  currency: string
  amount: number
  items: { sku: string; name: string; quantity: number; unitAmount: number }[]
  customer: { email: string }
}

export type TraceEvent = { seq: number; atMs: number; kind: string; detail: string }

export type TraceWrite = {
  seq: number
  atMs: number
  table: string
  action: 'insert' | 'update' | 'delete'
  key: string
}

export type TraceProviderCall = {
  callId: string
  attemptNumber: number
  request: { checkoutId: string; amount: number; delayMs: number; requestedAtMs: number }
  response: { reference: string; chargedAtMs: number; status: 'captured' } | null
}

export type TraceAttempt = {
  attemptId: string
  attemptNumber: number
  startedAtMs: number
  finishedAtMs: number | null
  outcome: string
  clientTimedOut: boolean
  paymentReference: string | null
}

export type TraceOrder = {
  orderId: string
  checkoutId: string
  attemptNumber: number
  chargeReference: string
  amount: number
  status: string
  createdAtMs: number
}

export type TraceCharge = {
  chargeId: string
  attemptNumber: number
  reference: string
  amount: number
  chargedAtMs: number
}

export type TraceCheckout = { id: string; amount: number; currency: string; createdAtMs: number }

export type TraceSettings = {
  clientTimeoutMs: number
  retryDelayMs: number
  maxAttempts: number
  runUntilMs: number
  provider: { name: string; description: string }
}

export type TraceSummary = {
  clientOutcome: string
  attemptCount: number
  timedOutAttempts: number
  providerCalls: number
  orderCount: number
  duplicate: boolean
}

/**
 * Provenance for a forked trace. A fork is still a v1 trace: the field is
 * optional, so every existing recording keeps validating and replaying.
 */
export type TraceFork = {
  parentTraceId: string
  overrides: { attemptNumber: number; delayMs: number }[]
}

export type CheckoutTrace = {
  format: typeof TRACE_FORMAT
  version: typeof TRACE_VERSION
  metadata: {
    traceId: string
    recordedAt: string
    generator: string
    clock: string
  }
  fork?: TraceFork
  scenario: {
    name: string
    label: string
    summary: string
    input: CheckoutInput
    checkout: TraceCheckout
    settings: TraceSettings
  }
  provider: { calls: TraceProviderCall[] }
  events: TraceEvent[]
  database: {
    engine: 'sqlite'
    driver: 'node:sqlite'
    fileName: string
    writes: TraceWrite[]
    finalState: {
      checkout: TraceCheckout
      attempts: TraceAttempt[]
      charges: TraceCharge[]
      orders: TraceOrder[]
    }
  }
  summary: TraceSummary
}

export class TraceValidationError extends Error {
  path: string

  constructor(message: string, path = '') {
    super(path ? `${message} (at ${path})` : message)
    this.name = 'TraceValidationError'
    this.path = path
  }
}

export type BuildTraceInput = {
  scenario: { name: string; label: string; summary: string }
  input: CheckoutInput
  settings: TraceSettings
  checkout: CheckoutRow
  events: TraceEvent[]
  writes: TraceWrite[]
  calls: TraceProviderCall[]
  finalState: { attempts: AttemptRow[]; charges: ChargeRow[]; orders: OrderRow[] }
  flow: { clientOutcome: string }
  dbFileName: string
  metadata: { traceId: string; recordedAt: string }
  fork?: TraceFork
}

export function buildTrace(source: BuildTraceInput): CheckoutTrace {
  const checkout: TraceCheckout = {
    id: source.checkout.id,
    amount: source.checkout.amount,
    currency: source.input.currency,
    createdAtMs: source.checkout.created_at_ms,
  }

  const attempts: TraceAttempt[] = source.finalState.attempts.map((row) => ({
    attemptId: row.id,
    attemptNumber: row.attempt_number,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    outcome: row.outcome,
    clientTimedOut: row.client_timed_out === 1,
    paymentReference: row.payment_reference,
  }))

  const charges: TraceCharge[] = source.finalState.charges.map((row) => ({
    chargeId: row.id,
    attemptNumber: row.attempt_number,
    reference: row.reference,
    amount: row.amount,
    chargedAtMs: row.charged_at_ms,
  }))

  const orders: TraceOrder[] = source.finalState.orders.map((row) => ({
    orderId: row.id,
    checkoutId: row.checkout_id,
    attemptNumber: row.attempt_number,
    chargeReference: row.charge_reference,
    amount: row.amount,
    status: row.status,
    createdAtMs: row.created_at_ms,
  }))

  return {
    format: TRACE_FORMAT,
    version: TRACE_VERSION,
    metadata: {
      traceId: source.metadata.traceId,
      recordedAt: source.metadata.recordedAt,
      generator: TRACE_GENERATOR,
      clock: 'VirtualScheduler milliseconds from checkout start',
    },
    fork: source.fork,
    scenario: {
      name: source.scenario.name,
      label: source.scenario.label,
      summary: source.scenario.summary,
      input: source.input,
      checkout,
      settings: source.settings,
    },
    provider: { calls: source.calls },
    events: source.events,
    database: {
      engine: 'sqlite',
      driver: 'node:sqlite',
      fileName: source.dbFileName,
      writes: source.writes,
      finalState: { checkout, attempts, charges, orders },
    },
    summary: {
      clientOutcome: source.flow.clientOutcome,
      attemptCount: attempts.length,
      timedOutAttempts: attempts.filter((attempt) => attempt.clientTimedOut).length,
      providerCalls: source.calls.length,
      orderCount: orders.length,
      duplicate: orders.length > 1,
    },
  }
}

/* ------------------------------- validation ------------------------------- */

export function parseTrace(json: string): CheckoutTrace {
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new TraceValidationError(`Trace is not valid JSON: ${reason}`)
  }
  return validateTrace(data)
}

/** Throws TraceValidationError; otherwise returns the same value, typed. */
export function validateTrace(value: unknown): CheckoutTrace {
  const root = requireObject(value, '(root)')

  if (root.format !== TRACE_FORMAT) {
    throw new TraceValidationError(
      `Unsupported trace format ${JSON.stringify(root.format)}; expected "${TRACE_FORMAT}"`,
      'format',
    )
  }
  if (typeof root.version !== 'number') {
    throw new TraceValidationError('Trace version is missing or not a number', 'version')
  }
  if (root.version !== TRACE_VERSION) {
    throw new TraceValidationError(
      `Unsupported trace version ${root.version}; this build supports version ${TRACE_VERSION}`,
      'version',
    )
  }

  const metadata = requireObject(root.metadata, 'metadata')
  requireString(metadata.traceId, 'metadata.traceId')
  requireIsoTimestamp(metadata.recordedAt, 'metadata.recordedAt')
  requireString(metadata.generator, 'metadata.generator')

  if (root.fork !== undefined) {
    const fork = requireObject(root.fork, 'fork')
    requireString(fork.parentTraceId, 'fork.parentTraceId')
    const overrides = requireArray(fork.overrides, 'fork.overrides')
    if (overrides.length === 0) throw new TraceValidationError('must not be empty', 'fork.overrides')
    const attempts = new Set<number>()
    overrides.forEach((overrideValue, index) => {
      const path = `fork.overrides[${index}]`
      const override = requireObject(overrideValue, path)
      const attemptNumber = requirePositiveInteger(override.attemptNumber, `${path}.attemptNumber`)
      if (attempts.has(attemptNumber)) {
        throw new TraceValidationError(`duplicate attempt number ${attemptNumber}`, `${path}.attemptNumber`)
      }
      attempts.add(attemptNumber)
      requireNonNegativeInteger(override.delayMs, `${path}.delayMs`)
    })
  }

  const scenario = requireObject(root.scenario, 'scenario')
  requireString(scenario.name, 'scenario.name')
  requireString(scenario.label, 'scenario.label')
  requireString(scenario.summary, 'scenario.summary')

  const input = requireObject(scenario.input, 'scenario.input')
  requireString(input.currency, 'scenario.input.currency')
  requirePositiveNumber(input.amount, 'scenario.input.amount')
  const items = requireArray(input.items, 'scenario.input.items')
  if (items.length === 0) throw new TraceValidationError('must not be empty', 'scenario.input.items')
  items.forEach((item, index) => {
    const row = requireObject(item, `scenario.input.items[${index}]`)
    requireString(row.sku, `scenario.input.items[${index}].sku`)
    requirePositiveNumber(row.quantity, `scenario.input.items[${index}].quantity`)
    requirePositiveNumber(row.unitAmount, `scenario.input.items[${index}].unitAmount`)
  })
  const customer = requireObject(input.customer, 'scenario.input.customer')
  requireString(customer.email, 'scenario.input.customer.email')

  const checkout = requireObject(scenario.checkout, 'scenario.checkout')
  const checkoutId = requireString(checkout.id, 'scenario.checkout.id')
  requirePositiveNumber(checkout.amount, 'scenario.checkout.amount')
  requireString(checkout.currency, 'scenario.checkout.currency')
  requireNonNegativeNumber(checkout.createdAtMs, 'scenario.checkout.createdAtMs')

  const settings = requireObject(scenario.settings, 'scenario.settings')
  requirePositiveNumber(settings.clientTimeoutMs, 'scenario.settings.clientTimeoutMs')
  requireNonNegativeNumber(settings.retryDelayMs, 'scenario.settings.retryDelayMs')
  requirePositiveNumber(settings.maxAttempts, 'scenario.settings.maxAttempts')
  requirePositiveNumber(settings.runUntilMs, 'scenario.settings.runUntilMs')
  const providerSettings = requireObject(settings.provider, 'scenario.settings.provider')
  requireString(providerSettings.name, 'scenario.settings.provider.name')
  requireString(providerSettings.description, 'scenario.settings.provider.description')

  const provider = requireObject(root.provider, 'provider')
  const calls = requireArray(provider.calls, 'provider.calls')
  calls.forEach((callValue, index) => {
    const path = `provider.calls[${index}]`
    const call = requireObject(callValue, path)
    requireString(call.callId, `${path}.callId`)
    requirePositiveNumber(call.attemptNumber, `${path}.attemptNumber`)
    const request = requireObject(call.request, `${path}.request`)
    requireString(request.checkoutId, `${path}.request.checkoutId`)
    requirePositiveNumber(request.amount, `${path}.request.amount`)
    requireNonNegativeNumber(request.delayMs, `${path}.request.delayMs`)
    requireNonNegativeNumber(request.requestedAtMs, `${path}.request.requestedAtMs`)
    const response = requireObject(call.response, `${path}.response`)
    requireString(response.reference, `${path}.response.reference`)
    requireNonNegativeNumber(response.chargedAtMs, `${path}.response.chargedAtMs`)
    if (response.status !== 'captured') {
      throw new TraceValidationError('expected "captured"', `${path}.response.status`)
    }
  })

  const events = requireArray(root.events, 'events')
  if (events.length === 0) throw new TraceValidationError('must not be empty', 'events')
  events.forEach((eventValue, index) => {
    const path = `events[${index}]`
    const event = requireObject(eventValue, path)
    if (event.seq !== index + 1) {
      throw new TraceValidationError(`expected seq ${index + 1}, found ${String(event.seq)}`, `${path}.seq`)
    }
    requireNonNegativeNumber(event.atMs, `${path}.atMs`)
    requireString(event.kind, `${path}.kind`)
    requireString(event.detail, `${path}.detail`)
    if (index > 0) {
      const previous = requireObject(events[index - 1], `events[${index - 1}]`)
      if (Number(event.atMs) < Number(previous.atMs)) {
        throw new TraceValidationError('must be in non-decreasing time order', `${path}.atMs`)
      }
    }
  })

  const database = requireObject(root.database, 'database')
  if (database.engine !== 'sqlite') throw new TraceValidationError('expected "sqlite"', 'database.engine')
  const fileName = requireString(database.fileName, 'database.fileName')

  const writes = requireArray(database.writes, 'database.writes')
  writes.forEach((writeValue, index) => {
    const path = `database.writes[${index}]`
    const write = requireObject(writeValue, path)
    if (write.seq !== index + 1) {
      throw new TraceValidationError(`expected seq ${index + 1}, found ${String(write.seq)}`, `${path}.seq`)
    }
    requireNonNegativeNumber(write.atMs, `${path}.atMs`)
    requireString(write.table, `${path}.table`)
    requireString(write.key, `${path}.key`)
    if (!['insert', 'update', 'delete'].includes(String(write.action))) {
      throw new TraceValidationError(`unknown action ${JSON.stringify(write.action)}`, `${path}.action`)
    }
    if (index > 0) {
      const previous = requireObject(writes[index - 1], `database.writes[${index - 1}]`)
      if (Number(write.atMs) < Number(previous.atMs)) {
        throw new TraceValidationError('must be in non-decreasing time order', `${path}.atMs`)
      }
    }
  })

  const finalState = requireObject(database.finalState, 'database.finalState')
  const finalCheckout = requireObject(finalState.checkout, 'database.finalState.checkout')
  const finalCheckoutId = requireString(finalCheckout.id, 'database.finalState.checkout.id')
  if (finalCheckoutId !== checkoutId) {
    throw new TraceValidationError(
      `checkout id ${finalCheckoutId} does not match scenario.checkout.id ${checkoutId}`,
      'database.finalState.checkout.id',
    )
  }

  const attempts = requireArray(finalState.attempts, 'database.finalState.attempts')
  const attemptNumbers = new Set<number>()
  attempts.forEach((attemptValue, index) => {
    const path = `database.finalState.attempts[${index}]`
    const attempt = requireObject(attemptValue, path)
    requireString(attempt.attemptId, `${path}.attemptId`)
    const attemptNumber = requirePositiveNumber(attempt.attemptNumber, `${path}.attemptNumber`)
    if (attemptNumbers.has(attemptNumber)) {
      throw new TraceValidationError(`duplicate attempt number ${attemptNumber}`, `${path}.attemptNumber`)
    }
    attemptNumbers.add(attemptNumber)
    requireNonNegativeNumber(attempt.startedAtMs, `${path}.startedAtMs`)
    if (attempt.finishedAtMs !== null) requireNonNegativeNumber(attempt.finishedAtMs, `${path}.finishedAtMs`)
    requireString(attempt.outcome, `${path}.outcome`)
    if (typeof attempt.clientTimedOut !== 'boolean') {
      throw new TraceValidationError('expected a boolean', `${path}.clientTimedOut`)
    }
    if (attempt.paymentReference !== null) requireString(attempt.paymentReference, `${path}.paymentReference`)
  })

  const charges = requireArray(finalState.charges, 'database.finalState.charges')
  charges.forEach((chargeValue, index) => {
    const path = `database.finalState.charges[${index}]`
    const charge = requireObject(chargeValue, path)
    requireString(charge.chargeId, `${path}.chargeId`)
    requirePositiveNumber(charge.attemptNumber, `${path}.attemptNumber`)
    requireString(charge.reference, `${path}.reference`)
    requirePositiveNumber(charge.amount, `${path}.amount`)
    requireNonNegativeNumber(charge.chargedAtMs, `${path}.chargedAtMs`)
  })

  const orders = requireArray(finalState.orders, 'database.finalState.orders')
  const orderIds = new Set<string>()
  orders.forEach((orderValue, index) => {
    const path = `database.finalState.orders[${index}]`
    const order = requireObject(orderValue, path)
    const orderId = requireString(order.orderId, `${path}.orderId`)
    if (orderIds.has(orderId)) throw new TraceValidationError(`duplicate order id ${orderId}`, `${path}.orderId`)
    orderIds.add(orderId)
    const orderCheckoutId = requireString(order.checkoutId, `${path}.checkoutId`)
    if (orderCheckoutId !== checkoutId) {
      throw new TraceValidationError(
        `order checkout id ${orderCheckoutId} does not match ${checkoutId}`,
        `${path}.checkoutId`,
      )
    }
    requirePositiveNumber(order.attemptNumber, `${path}.attemptNumber`)
    requireString(order.chargeReference, `${path}.chargeReference`)
    requirePositiveNumber(order.amount, `${path}.amount`)
    requireString(order.status, `${path}.status`)
    requireNonNegativeNumber(order.createdAtMs, `${path}.createdAtMs`)
  })

  const summary = requireObject(root.summary, 'summary')
  requireString(summary.clientOutcome, 'summary.clientOutcome')
  requireNonNegativeNumber(summary.attemptCount, 'summary.attemptCount')
  requireNonNegativeNumber(summary.timedOutAttempts, 'summary.timedOutAttempts')
  requireNonNegativeNumber(summary.providerCalls, 'summary.providerCalls')
  requireNonNegativeNumber(summary.orderCount, 'summary.orderCount')
  if (typeof summary.duplicate !== 'boolean') {
    throw new TraceValidationError('expected a boolean', 'summary.duplicate')
  }
  if (summary.attemptCount !== attempts.length) {
    throw new TraceValidationError(
      `summary.attemptCount ${String(summary.attemptCount)} does not match ${attempts.length} recorded attempts`,
      'summary.attemptCount',
    )
  }
  if (summary.providerCalls !== calls.length) {
    throw new TraceValidationError(
      `summary.providerCalls ${String(summary.providerCalls)} does not match ${calls.length} provider calls`,
      'summary.providerCalls',
    )
  }
  if (summary.orderCount !== orders.length) {
    throw new TraceValidationError(
      `summary.orderCount ${String(summary.orderCount)} does not match ${orders.length} persisted orders`,
      'summary.orderCount',
    )
  }
  const timedOut = attempts.filter((attempt) => requireObject(attempt, 'attempt').clientTimedOut === true).length
  if (summary.timedOutAttempts !== timedOut) {
    throw new TraceValidationError(
      `summary.timedOutAttempts ${String(summary.timedOutAttempts)} does not match ${timedOut} timed-out attempts`,
      'summary.timedOutAttempts',
    )
  }
  if (summary.duplicate !== orders.length > 1) {
    throw new TraceValidationError(
      `summary.duplicate must be ${orders.length > 1} for ${orders.length} orders`,
      'summary.duplicate',
    )
  }
  // `fileName` is already validated above; keep the reference for clarity.
  void fileName

  return value as CheckoutTrace
}

/* --------------------------------- helpers -------------------------------- */

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TraceValidationError('expected an object', path)
  }
  return value as Record<string, unknown>
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new TraceValidationError('expected an array', path)
  return value
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TraceValidationError('expected a non-empty string', path)
  }
  return value
}

function requirePositiveNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TraceValidationError(`expected a positive number, found ${JSON.stringify(value)}`, path)
  }
  return value
}

function requireNonNegativeNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TraceValidationError(`expected a non-negative number, found ${JSON.stringify(value)}`, path)
  }
  return value
}

function requireIsoTimestamp(value: unknown, path: string): string {
  const text = requireString(value, path)
  const parsed = Date.parse(text)
  if (Number.isNaN(parsed)) throw new TraceValidationError('expected an ISO-8601 timestamp', path)
  return text
}

function requirePositiveInteger(value: unknown, path: string): number {
  const number = requirePositiveNumber(value, path)
  if (!Number.isInteger(number)) throw new TraceValidationError(`expected an integer, found ${number}`, path)
  return number
}

function requireNonNegativeInteger(value: unknown, path: string): number {
  const number = requireNonNegativeNumber(value, path)
  if (!Number.isInteger(number)) throw new TraceValidationError(`expected an integer, found ${number}`, path)
  return number
}
