import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { forkTrace } from '../replay.ts'
import { TraceValidationError, parseTrace, type CheckoutTrace } from '../trace.ts'

const args = process.argv.slice(2)

if (args.length !== 4) {
  console.error('usage: node src/cli/fork.ts <trace.json> <attemptNumber> <delayMs> <output.json>')
  console.error('example: npm run fork -- .data/traces/duplicate.json 1 120 .data/traces/duplicate-fast.json')
  process.exit(2)
}

const [traceArg, attemptArg, delayArg, outputArg] = args as [string, string, string, string]
const attemptNumber = parseInteger(attemptArg, 'attempt number', 1)
const delayMs = parseInteger(delayArg, 'response delay in ms', 0)

const tracePath = resolve(process.cwd(), traceArg)
const outputPath = resolve(process.cwd(), outputArg)

if (samePath(tracePath, outputPath)) {
  console.error('refusing to overwrite the source trace: choose a different output path')
  process.exit(1)
}

const recording = loadRecording(traceArg)
const recordedCall = recording.provider.calls.find((call) => call.attemptNumber === attemptNumber)
if (!recordedCall) {
  const attempts = [...new Set(recording.provider.calls.map((call) => call.attemptNumber))].join(', ')
  console.error(`invalid argument: attempt ${attemptNumber} has no recorded provider call (recorded attempts: ${attempts})`)
  process.exit(1)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8)
const dataDir = join(process.cwd(), '.data')
mkdirSync(dataDir, { recursive: true })
const dbPath = join(dataDir, `fork-${recording.scenario.name}-${stamp}-${process.pid}-${suffix}.sqlite`)

const result = await forkTrace(recording, dbPath, attemptNumber, delayMs).catch((error: unknown) =>
  failRun(error, 'fork'),
)

// Write, then re-read and validate the file that is actually on disk.
mkdirSync(dirname(outputPath), { recursive: true })
writeFileSync(outputPath, `${JSON.stringify(result.trace, null, 2)}\n`, 'utf8')
const written = parseTrace(readFileSync(outputPath, 'utf8'))

console.log('')
console.log(`Forked ${written.scenario.name} trace: ${relative(process.cwd(), outputPath)}`)
console.log(`  Format:            ${written.format} v${written.version} (validated on disk)`)
console.log(`  Parent trace:      ${written.fork?.parentTraceId ?? '(missing)'}`)
console.log(`  Override:          attempt ${attemptNumber} responds after ${delayMs}ms (recorded ${recordedCall.request.delayMs}ms)`)
console.log(`  Checkout id:       ${written.scenario.checkout.id}`)
console.log(`  Events:            ${written.events.length} (virtual 0..${written.events.at(-1)?.atMs ?? 0}ms)`)
console.log(`  Database writes:   ${written.database.writes.length}`)
console.log(`  Provider calls:    ${written.provider.calls.length} (${result.provider.unused} recorded call(s) unused)`)
console.log(`  Provider charges:  ${written.database.finalState.charges.length}`)
console.log(`  Persisted orders:  ${written.summary.orderCount}${written.summary.duplicate ? ' (duplicate)' : ''}`)
console.log(`  Client outcome:    ${written.summary.clientOutcome}`)
console.log(`  Fresh database:    ${relative(process.cwd(), dbPath)}`)
console.log('')

function parseInteger(value: string, label: string, minimum: number): number {
  if (!/^\d+$/.test(value)) {
    console.error(`invalid argument: ${label} must be an integer, found ${JSON.stringify(value)}`)
    process.exit(2)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    console.error(`invalid argument: ${label} must be an integer >= ${minimum}, found ${value}`)
    process.exit(2)
  }
  return parsed
}

function loadRecording(pathArg: string): CheckoutTrace {
  try {
    return parseTrace(readFileSync(resolve(process.cwd(), pathArg), 'utf8'))
  } catch (error) {
    if (error instanceof TraceValidationError) {
      console.error(`invalid trace: ${error.message}`)
      process.exit(1)
    }
    const message = error instanceof Error ? error.message : String(error)
    console.error(`could not read trace ${pathArg}: ${message}`)
    process.exit(1)
  }
}

function failRun(error: unknown, label: string): never {
  if (error instanceof TraceValidationError) {
    console.error(`invalid trace: ${error.message}`)
    process.exit(1)
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(`${label} failed: ${message}`)
  process.exit(1)
}

/** True when both arguments name the same file, including Windows case aliases. */
function samePath(left: string, right: string): boolean {
  const canonical = (path: string): string => {
    try {
      return realpathSync.native(path)
    } catch {
      return resolve(path)
    }
  }
  const a = canonical(left)
  const b = canonical(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
