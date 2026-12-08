import { createBuggyHandler, runCheckoutFlow, type FlowResult } from './checkout.ts'
import { migrate, openDatabase } from './db.ts'
import { PROVIDER_BEHAVIOURS, SimulatedPaymentProvider } from './provider.ts'
import { summarize, type ScenarioReport } from './repository.ts'
import { VirtualScheduler } from './scheduler.ts'

export const CHECKOUT_AMOUNT = 2400

/** How far the virtual clock is allowed to run for one checkout. */
const RUN_UNTIL_MS = 10_000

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

/**
 * Runs one scenario against a database file that the caller has not used
 * before. Nothing about the expected result is passed in: the order count is
 * whatever the checkout, retry and handler actually produce.
 */
export async function runScenario(name: ScenarioName, dbPath: string): Promise<ScenarioRun> {
  const db = openDatabase(dbPath)
  migrate(db)

  const scheduler = new VirtualScheduler()
  const scenario = SCENARIOS[name]
  const provider = new SimulatedPaymentProvider(db, scheduler, scenario.behaviour)
  const handler = createBuggyHandler({ db, provider, scheduler })

  const running = runCheckoutFlow({ db, scheduler, handler }, { amount: CHECKOUT_AMOUNT })
  await scheduler.runUntil(RUN_UNTIL_MS)
  const flow = await running

  const report = summarize(db)
  db.close()

  return { ...report, scenario: name, flow }
}
