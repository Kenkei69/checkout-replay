import { mkdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describeDivergence } from '../compare.ts'
import { replayTrace } from '../replay.ts'
import { TraceValidationError, parseTrace } from '../trace.ts'

const traceArg = process.argv[2]

if (!traceArg) {
  console.error('usage: node src/cli/replay.ts <trace.json>')
  console.error('example: npm run replay -- .data/traces/duplicate.json')
  process.exit(2)
}

const tracePath = resolve(process.cwd(), traceArg)

let recording
try {
  recording = parseTrace(readFileSync(tracePath, 'utf8'))
} catch (error) {
  if (error instanceof TraceValidationError) {
    console.error(`invalid trace: ${error.message}`)
    process.exit(1)
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(`could not read trace ${traceArg}: ${message}`)
  process.exit(1)
}

// A database file that has never been opened: every replay starts empty.
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8)
const dataDir = join(process.cwd(), '.data')
mkdirSync(dataDir, { recursive: true })
const dbPath = join(dataDir, `replay-${recording.scenario.name}-${stamp}-${process.pid}-${suffix}.sqlite`)

let result
try {
  result = await replayTrace(recording, dbPath)
} catch (error) {
  if (error instanceof TraceValidationError) {
    console.error(`invalid trace: ${error.message}`)
    process.exit(1)
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(`replay failed: ${message}`)
  process.exit(1)
}

const settings = recording.scenario.settings

console.log('')
console.log(`Replaying ${relative(process.cwd(), tracePath)}`)
console.log(`  Format:            ${recording.format} v${recording.version}`)
console.log(`  Scenario:          ${recording.scenario.name} - ${recording.scenario.label}`)
console.log(`  Recorded checkout: ${recording.scenario.checkout.id}`)
console.log(`  Settings:          timeout ${settings.clientTimeoutMs}ms, retry ${settings.retryDelayMs}ms, max ${settings.maxAttempts} attempts`)
console.log(`  Fresh database:    ${relative(process.cwd(), dbPath)}`)
console.log(`  Replayed checkout: ${result.trace.scenario.checkout.id}`)
console.log('')

if (!result.matched) {
  const [first] = result.divergences
  console.error(`Replay diverged from the recording (${result.divergences.length} divergence${result.divergences.length === 1 ? '' : 's'})`)
  console.error(`  First divergence: ${describeDivergence(first!)}`)
  for (const extra of result.divergences.slice(1, 5)) console.error(`  also: ${describeDivergence(extra)}`)
  if (result.divergences.length > 5) console.error(`  ... and ${result.divergences.length - 5} more`)
  console.error('')
  process.exit(1)
}

console.log('Replay matches the recording')
console.log(`  Provider calls:    ${result.provider.supplied} supplied, ${result.provider.unused} unused, ${result.provider.unexpected} unexpected`)
console.log(`  Events:            ${result.trace.events.length}`)
console.log(`  Database writes:   ${result.trace.database.writes.length}`)
console.log(`  Persisted orders:  ${result.trace.summary.orderCount}${result.trace.summary.duplicate ? ' (duplicate)' : ''}`)
console.log(`  Client outcome:    ${result.trace.summary.clientOutcome}`)
console.log('')
