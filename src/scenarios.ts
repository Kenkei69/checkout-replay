import { basename } from 'node:path'
import {
  CLIENT_TIMEOUT_MS,
  MAX_ATTEMPTS,
  RETRY_DELAY_MS,
  createBuggyHandler,
  runCheckoutFlow,
  type FlowResult,
} from './checkout.ts'
import { migrate, openDatabase } from './db.ts'
import { PROVIDER_BEHAVIOURS, SimulatedPaymentProvider } from './provider.ts'
import { Recorder } from './recorder.ts'
import { summarize, type ScenarioReport } from './repository.ts'
import { VirtualScheduler } from './scheduler.ts'
import { buildTrace, validateTrace, type CheckoutInput, type CheckoutTrace, type TraceSettings } from './trace.ts'

/**
 * The synthetic cart this local project checks out. It is part of the trace so a
 * replay can feed the same input back into the checkout.
 */
export const CHECKOUT_INPUT: CheckoutInput = {
  currency: 'INR',
  amount: 2400,
  items: [{ sku: 'KNK-TEE-BONE-M', name: 'Oversized Essential Tee', quantity: 1, unitAmount: 2400 }],
  customer: { email: 'replay@checkout-replay.test' },
}

/** How far the virtual clock is allowed to run for one checkout. */
export const SCENARIO_RUN_UNTIL_MS = 10_000

export const SCENARIOS = {
  normal: {
    label: 'Normal payment',
    behaviour: PROVIDER_BEHAVIOURS.prompt,
    summary:
      'The provider answers in 120ms, inside the 400ms client timeout, so the first attempt is the only one that runs.',
  },
  duplicate: {
    label: 'Timeout then late success',
    behaviour: PROVIDER_BEHAVIOURS.lateSuccess,
    summary:
      'Attempt 1 misses the 400ms deadline; the client retries with the same checkout id and succeeds; attempt 1 then answers at 900ms and writes a second order.',
  },
} as const

export type ScenarioName = keyof typeof SCENARIOS

export type ScenarioRun = ScenarioReport & {
  scenario: ScenarioName
  flow: FlowResult
}

export type ScenarioExecution = ScenarioRun & { trace: CheckoutTrace }

/**
 * Runs one scenario against a database file that the caller has not used
 * before. Nothing about the expected result is passed in: the order count is
 * whatever the checkout, retry and handler actually produce.
 *
 * The trace is assembled only after the scheduler has drained (including the
 * first attempt's late response) and after the final rows have been read back
 * from SQLite. It is validated before it is handed to any caller.
 */
export async function executeScenario(name: ScenarioName, dbPath: string): Promise<ScenarioExecution> {
  const db = openDatabase(dbPath)
  migrate(db)

  const scheduler = new VirtualScheduler()
  const recorder = new Recorder()
  const scenario = SCENARIOS[name]
  const provider = new SimulatedPaymentProvider(db, scheduler, scenario.behaviour, recorder)
  const handler = createBuggyHandler({ db, provider, scheduler, recorder })

  const running = runCheckoutFlow({ db, scheduler, recorder, handler }, { input: CHECKOUT_INPUT })
  await scheduler.runUntil(SCENARIO_RUN_UNTIL_MS)
  const flow = await running

  const report = summarize(db)
  const snapshot = recorder.snapshot()

  const settings: TraceSettings = {
    clientTimeoutMs: CLIENT_TIMEOUT_MS,
    retryDelayMs: RETRY_DELAY_MS,
    maxAttempts: MAX_ATTEMPTS,
    runUntilMs: SCENARIO_RUN_UNTIL_MS,
    provider: { name: scenario.behaviour.name, description: scenario.behaviour.description },
  }

  const trace = buildTrace({
    scenario: { name, label: scenario.label, summary: scenario.summary },
    input: CHECKOUT_INPUT,
    settings,
    checkout: report.checkout,
    events: snapshot.events,
    writes: snapshot.writes,
    calls: snapshot.calls,
    finalState: { attempts: report.attempts, charges: report.charges, orders: report.orders },
    flow: { clientOutcome: flow.clientOutcome },
    dbFileName: basename(dbPath),
    metadata: {
      traceId: `trc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      recordedAt: new Date().toISOString(),
    },
  })

  // Self-check: a trace is never written or returned if it would fail validation.
  validateTrace(trace)

  db.close()

  return { ...report, scenario: name, flow, trace }
}

export async function runScenario(name: ScenarioName, dbPath: string): Promise<ScenarioRun> {
  const { checkout, orders, charges, attempts, events, orderCount, timedOutAttempts, scenario, flow } =
    await executeScenario(name, dbPath)
  return { checkout, orders, charges, attempts, events, orderCount, timedOutAttempts, scenario, flow }
}
