import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  compareRuns,
  describeDivergence,
  type RunAttempt,
  type RunOrderWrite,
  type RunSummary,
} from '../compare.ts'
import { TraceValidationError, parseTrace, type CheckoutTrace } from '../trace.ts'

const args = process.argv.slice(2)

if (args.length !== 2) {
  console.error('usage: node src/cli/compare.ts <left.json> <right.json>')
  console.error('example: npm run compare -- .data/traces/duplicate.json .data/traces/duplicate-fast.json')
  process.exit(2)
}

const [leftArg, rightArg] = args as [string, string]
const left = loadRecording(leftArg)
const right = loadRecording(rightArg)
const comparison = compareRuns(left, right)

console.log('')
console.log(`Comparing ${leftArg} with ${rightArg}`)
console.log(`  A ${summaryLine(comparison.expected)}`)
console.log(`  B ${summaryLine(comparison.actual)}`)
console.log('')

const difference = comparison.firstTimelineDifference ?? comparison.divergences[0]
if (difference) console.log(`First difference: ${describeDivergence(difference)}`)
else console.log('No differences: both runs match')

console.log('')
for (const run of [comparison.expected, comparison.actual]) {
  console.log(`${run.label} attempts: ${run.attempts.length === 0 ? 'none' : run.attempts.map(formatAttempt).join('; ')}`)
  console.log(
    `${run.label} order writes: ${run.orderWrites.length === 0 ? 'none' : run.orderWrites.map(formatOrderWrite).join('; ')}`,
  )
}

console.log('')
console.log(`Final orders: A ${comparison.expected.orderCount}, B ${comparison.actual.orderCount}`)
console.log(`Provider charges: A ${comparison.expected.chargeCount}, B ${comparison.actual.chargeCount}`)
console.log(`Provider calls: A ${comparison.expected.providerCalls}, B ${comparison.actual.providerCalls}`)
console.log(`Field differences: ${comparison.divergences.length} (divergent runs are a normal comparison)`)
console.log('')

function loadRecording(pathArg: string): CheckoutTrace {
  try {
    return parseTrace(readFileSync(resolve(process.cwd(), pathArg), 'utf8'))
  } catch (error) {
    if (error instanceof TraceValidationError) {
      console.error(`invalid trace ${pathArg}: ${error.message}`)
      process.exit(1)
    }
    const message = error instanceof Error ? error.message : String(error)
    console.error(`could not read trace ${pathArg}: ${message}`)
    process.exit(1)
  }
}

function summaryLine(run: RunSummary): string {
  return `${run.traceId} (${run.scenario}, ${run.clientOutcome}): orders ${run.orderCount}, provider charges ${run.chargeCount}, provider calls ${run.providerCalls}${run.duplicate ? ', duplicate' : ''}`
}

function formatAttempt(attempt: RunAttempt): string {
  const reference = attempt.paymentReference ? `, ${attempt.paymentReference}` : ''
  const timeout = attempt.clientTimedOut ? ', timed out' : ''
  return `#${attempt.attemptNumber} ${attempt.outcome} ${attempt.startedAtMs}..${attempt.finishedAtMs ?? '?'}ms${reference}${timeout}`
}

function formatOrderWrite(write: RunOrderWrite): string {
  const attempt = write.attemptNumber === null ? '' : ` (attempt ${write.attemptNumber})`
  return `${write.atMs}ms ${write.action} ${write.orderId}${attempt}`
}
