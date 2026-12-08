import type { Db } from './db.ts'
import type { Recorder } from './recorder.ts'

export type CheckoutRow = { id: string; amount: number; created_at_ms: number }

export type AttemptRow = {
  id: string
  checkout_id: string
  attempt_number: number
  started_at_ms: number
  finished_at_ms: number | null
  outcome: string
  client_timed_out: number
  payment_reference: string | null
}

export type ChargeRow = {
  id: string
  checkout_id: string
  attempt_number: number
  reference: string
  amount: number
  charged_at_ms: number
}

export type OrderRow = {
  id: string
  checkout_id: string
  attempt_number: number
  charge_reference: string
  amount: number
  status: string
  created_at_ms: number
}

export type EventRow = {
  seq: number
  checkout_id: string
  at_ms: number
  kind: string
  detail: string
}

export type ScenarioReport = {
  checkout: CheckoutRow
  orders: OrderRow[]
  charges: ChargeRow[]
  attempts: AttemptRow[]
  events: EventRow[]
  orderCount: number
  timedOutAttempts: number
}

export function attemptIdFor(checkoutId: string, attemptNumber: number): string {
  return `${checkoutId}_a${attemptNumber}`
}

export function createCheckout(db: Db, recorder: Recorder, input: { id: string; amount: number; at: number }) {
  db.prepare('INSERT INTO checkouts (id, amount, created_at_ms) VALUES (?, ?, ?)').run(input.id, input.amount, input.at)
  recorder.write(input.at, 'checkouts', 'insert', input.id)
}

export function startAttempt(
  db: Db,
  recorder: Recorder,
  input: { id: string; checkoutId: string; attemptNumber: number; at: number },
) {
  db.prepare(
    `INSERT INTO payment_attempts (id, checkout_id, attempt_number, started_at_ms, outcome)
     VALUES (?, ?, ?, ?, 'pending')`,
  ).run(input.id, input.checkoutId, input.attemptNumber, input.at)
  recorder.write(input.at, 'payment_attempts', 'insert', input.id)
}

export function markAttemptTimedOut(db: Db, recorder: Recorder, input: { attemptId: string; at: number }) {
  db.prepare('UPDATE payment_attempts SET client_timed_out = 1 WHERE id = ?').run(input.attemptId)
  recorder.write(input.at, 'payment_attempts', 'update', input.attemptId)
}

export function completeAttempt(db: Db, recorder: Recorder, input: { id: string; at: number; reference: string }) {
  db.prepare(
    `UPDATE payment_attempts
     SET outcome = 'succeeded', finished_at_ms = ?, payment_reference = ?
     WHERE id = ?`,
  ).run(input.at, input.reference, input.id)
  recorder.write(input.at, 'payment_attempts', 'update', input.id)
}

export function getAttempt(db: Db, attemptId: string): AttemptRow | undefined {
  return db.prepare('SELECT * FROM payment_attempts WHERE id = ?').get(attemptId) as unknown as AttemptRow | undefined
}

export function recordCharge(
  db: Db,
  recorder: Recorder,
  input: { id: string; checkoutId: string; attemptNumber: number; reference: string; amount: number; at: number },
) {
  db.prepare(
    `INSERT INTO charges (id, checkout_id, attempt_number, reference, amount, charged_at_ms)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(input.id, input.checkoutId, input.attemptNumber, input.reference, input.amount, input.at)
  recorder.write(input.at, 'charges', 'insert', input.id)
}

export function insertOrder(
  db: Db,
  recorder: Recorder,
  input: {
    id: string
    checkoutId: string
    attemptNumber: number
    chargeReference: string
    amount: number
    status: string
    at: number
  },
) {
  // Unconditional insert: no idempotency key, no unique constraint (see db.ts).
  db.prepare(
    `INSERT INTO orders (id, checkout_id, attempt_number, charge_reference, amount, status, created_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.id, input.checkoutId, input.attemptNumber, input.chargeReference, input.amount, input.status, input.at)
  recorder.write(input.at, 'orders', 'insert', input.id)
}

/**
 * Phase 4 fixed-mode write: insert at most one order per logical checkout.
 *
 * `ON CONFLICT(checkout_id)` relies on the fixed schema's unique index. When
 * another attempt already wrote the order, the existing row is returned, no
 * second row is created and no write is journaled. Payment idempotency (not
 * charging twice) is out of scope.
 */
export function insertOrderOnce(
  db: Db,
  recorder: Recorder,
  input: {
    id: string
    checkoutId: string
    attemptNumber: number
    chargeReference: string
    amount: number
    status: string
    at: number
  },
): { order: OrderRow; inserted: boolean } {
  const result = db
    .prepare(
      `INSERT INTO orders (id, checkout_id, attempt_number, charge_reference, amount, status, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(checkout_id) DO NOTHING`,
    )
    .run(input.id, input.checkoutId, input.attemptNumber, input.chargeReference, input.amount, input.status, input.at)

  const inserted = Number(result.changes) > 0
  if (inserted) recorder.write(input.at, 'orders', 'insert', input.id)

  const order = db.prepare('SELECT * FROM orders WHERE checkout_id = ?').get(input.checkoutId) as unknown as
    | OrderRow
    | undefined
  if (!order) throw new Error(`No order persisted for checkout ${input.checkoutId}`)

  return { order, inserted }
}

export function logEvent(
  db: Db,
  recorder: Recorder,
  input: { checkoutId: string; at: number; kind: string; detail: string },
) {
  db.prepare('INSERT INTO events (checkout_id, at_ms, kind, detail) VALUES (?, ?, ?, ?)').run(
    input.checkoutId,
    input.at,
    input.kind,
    input.detail,
  )
  recorder.event(input.at, input.kind, input.detail)
}

/** Reads what SQLite actually persisted for this checkout, for the trace. */
export function summarize(db: Db): ScenarioReport {
  const checkout = db
    .prepare('SELECT * FROM checkouts ORDER BY created_at_ms DESC, rowid DESC LIMIT 1')
    .get() as unknown as CheckoutRow | undefined

  if (!checkout) throw new Error('No checkout was recorded')

  const orders = db
    .prepare('SELECT * FROM orders WHERE checkout_id = ? ORDER BY created_at_ms, attempt_number')
    .all(checkout.id) as unknown as OrderRow[]
  const charges = db
    .prepare('SELECT * FROM charges WHERE checkout_id = ? ORDER BY charged_at_ms, attempt_number')
    .all(checkout.id) as unknown as ChargeRow[]
  const attempts = db
    .prepare('SELECT * FROM payment_attempts WHERE checkout_id = ? ORDER BY attempt_number')
    .all(checkout.id) as unknown as AttemptRow[]
  const events = db
    .prepare('SELECT * FROM events WHERE checkout_id = ? ORDER BY at_ms, seq')
    .all(checkout.id) as unknown as EventRow[]

  return {
    checkout,
    orders,
    charges,
    attempts,
    events,
    orderCount: orders.length,
    timedOutAttempts: attempts.filter((attempt) => attempt.client_timed_out === 1).length,
  }
}
