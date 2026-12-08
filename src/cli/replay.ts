import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describeDivergence } from '../compare.ts'
import { replayFixed, replayTrace } from '../replay.ts'
import { TraceValidationError, parseTrace, type CheckoutTrace } from '../trace.ts'

type HandlerMode = 'buggy' | 'fixed'

const args = process.argv.slice(2)
const traceArg = args[0]

if (!traceArg) usage()

let handler: HandlerMode = 'buggy'
let outArg: string | undefined

for (let index = 1; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--handler') {
    const value = args[index + 1]
    if (value !== 'buggy' && value !== 'fixed') usage('--handler expects buggy or fixed')
    handler = value
    index += 1
  } else if (arg === '--out') {
    const value = args[index + 1]
    if (!value) usage('--out expects a path')
    outArg = value
    index += 1
  } else {
    usage(`unknown argument: ${arg}`)
  }
}

if (handler === 'buggy' && outArg !== undefined) usage('--out is only used with --handler fixed')

const tracePath = resolve(process.cwd(), traceArg)
const recording = loadRecording(traceArg)
const settings = recording.scenario.settings

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8)
const dataDir = join(process.cwd(), '.data')
mkdirSync(dataDir, { recursive: true })

if (handler === 'fixed') {
  const outputPath = resolve(
    process.cwd(),
    outArg ?? join('.data', 'traces', `fixed-${recording.scenario.name}-${stamp}-${process.pid}.json`),
  )
  if (samePath(tracePath, outputPath)) {
    console.error('refusing to overwrite the source trace: choose a different --out path')
    process.exit(1)
  }

  const dbPath = join(dataDir, `fixed-${recording.scenario.name}-${stamp}-${process.pid}-${suffix}.sqlite`)
  const result = await replayFixed(recording, dbPath).catch((error: unknown) => failRun(error, 'fixed replay'))

  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, `${JSON.stringify(result.trace, null, 2)}\n`, 'utf8')
  const written = parseTrace(readFileSync(outputPath, 'utf8'))

  console.log('')
  console.log(`Fixed replay of ${relative(process.cwd(), tracePath)}`)
  console.log(`  Format:            ${written.format} v${written.version} (validated on disk)`)
  console.log(`  Scenario:          ${written.scenario.name} - ${written.scenario.label}`)
  console.log('  Handler:           fixed (the buggy handler and schema remain for strict replay)')
  console.log('  Payment timing:    original recording (no override)')
  console.log(`  Settings:          timeout ${settings.clientTimeoutMs}ms, retry ${settings.retryDelayMs}ms, max ${settings.maxAttempts} attempts`)
  console.log(`  Fresh database:    ${relative(process.cwd(), dbPath)}`)
  console.log(`  Captured trace:    ${relative(process.cwd(), outputPath)}`)
  console.log(`  Replayed checkout: ${written.scenario.checkout.id}`)
  console.log('')
  console.log(`  Events:            ${written.events.length}`)
  console.log(`  Database writes:   ${written.database.writes.length}`)
  console.log(`  Provider calls:    ${result.provider.supplied} supplied, ${result.provider.unused} unused`)
  console.log(`  Provider charges:  ${result.charges}`)
  console.log(`  Persisted orders:  ${result.orders}${written.summary.duplicate ? ' (duplicate)' : ''}`)
  console.log(`  Attempts:          ${written.database.finalState.attempts.length}`)
  console.log(`  Client outcome:    ${written.summary.clientOutcome}`)
  console.log('')
} else {
  const dbPath = join(dataDir, `replay-${recording.scenario.name}-${stamp}-${process.pid}-${suffix}.sqlite`)
  const result = await replayTrace(recording, dbPath).catch((error: unknown) => failRun(error, 'replay'))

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
  console.log(`  Provider charges:  ${result.trace.database.finalState.charges.length}`)
  console.log(`  Events:            ${result.trace.events.length}`)
  console.log(`  Database writes:   ${result.trace.database.writes.length}`)
  console.log(`  Persisted orders:  ${result.trace.summary.orderCount}${result.trace.summary.duplicate ? ' (duplicate)' : ''}`)
  console.log(`  Client outcome:    ${result.trace.summary.clientOutcome}`)
  console.log('')
}

function usage(message?: string): never {
  if (message) console.error(message)
  console.error('usage: node src/cli/replay.ts <trace.json> [--handler buggy|fixed] [--out <fixed-trace.json>]')
  console.error('strict replay: npm run replay -- .data/traces/duplicate.json')
  console.error(
    'fixed replay:  npm run replay -- .data/traces/duplicate.json --handler fixed --out .data/traces/duplicate-fixed.json',
  )
  process.exit(2)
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
