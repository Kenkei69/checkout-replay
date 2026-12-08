import { mkdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { SCENARIOS, runScenario, type ScenarioName } from '../scenarios.ts'

const requested = process.argv[2]

if (!requested || !Object.hasOwn(SCENARIOS, requested)) {
  const names = Object.keys(SCENARIOS).join(' | ')
  console.error(`usage: node src/cli/demo.ts <${names}>`)
  process.exit(2)
}

const scenarioName = requested as ScenarioName
const scenario = SCENARIOS[scenarioName]

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const dataDir = join(process.cwd(), '.data')
mkdirSync(dataDir, { recursive: true })
// A path that has never been used, so every invocation starts from an empty database.
const dbPath = join(dataDir, `${scenarioName}-${stamp}-${process.pid}.sqlite`)

const run = await runScenario(scenarioName, dbPath)
const { checkout } = run

const line = (at: number, kind: string, detail: string) =>
  `  ${String(at).padStart(4)}ms  ${kind.padEnd(20)} ${detail}`

console.log('')
console.log(`CHECKOUT REPLAY - scenario: ${scenarioName} (${scenario.label})`)
console.log(scenario.summary)
console.log(`Database (fresh): ${relative(process.cwd(), dbPath)}`)
console.log(`Checkout id:      ${checkout.id}`)
console.log('')
console.log('Timeline (virtual clock)')
for (const event of run.events) console.log(line(event.at_ms, event.kind, event.detail))

console.log('')
console.log('Result')
console.log(`  Client outcome:   ${run.flow.clientOutcome} after ${run.flow.attempts} attempt(s)`)
console.log(`  Attempts:         ${run.attempts.length}`)
for (const attempt of run.attempts) {
  const timeout = attempt.client_timed_out === 1 ? 'client timed out, response arrived late' : 'within deadline'
  console.log(`    #${attempt.attempt_number}  ${attempt.outcome.padEnd(9)} ${timeout}`)
}
console.log(`  Provider charges: ${run.charges.length}`)
for (const charge of run.charges) {
  console.log(`    ${charge.reference}  attempt ${charge.attempt_number}  ${charge.amount}  at ${charge.charged_at_ms}ms`)
}
console.log(`  Orders for ${checkout.id}: ${run.orderCount}`)
for (const order of run.orders) {
  console.log(`    ${order.id}  attempt ${order.attempt_number}  ${order.charge_reference}  ${order.status}`)
}

if (run.orderCount > 1) {
  console.log('')
  console.log(`  DUPLICATE: ${run.orderCount} orders share one checkout id (${checkout.id}).`)
  console.log('  One purchase intent produced two confirmed orders. See PROJECT_STATUS.md.')
} else {
  console.log('')
  console.log(`  OK: one checkout id produced ${run.orderCount} order.`)
}

console.log('')
