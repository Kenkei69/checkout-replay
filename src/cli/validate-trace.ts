import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TraceValidationError, parseTrace } from '../trace.ts'

const fileArg = process.argv[2]

if (!fileArg) {
  console.error('usage: npm run trace:validate -- <path/to/trace.json>')
  console.error('example: npm run trace:validate -- .data/traces/duplicate.json')
  process.exit(2)
}

const path = resolve(process.cwd(), fileArg)

let trace
try {
  trace = parseTrace(readFileSync(path, 'utf8'))
} catch (error) {
  if (error instanceof TraceValidationError) {
    console.error(`invalid trace: ${error.message}`)
    process.exit(1)
  }
  const message = error instanceof Error ? error.message : String(error)
  console.error(`could not read trace ${fileArg}: ${message}`)
  process.exit(1)
}

console.log('')
console.log(`Valid trace: ${fileArg}`)
console.log(`  Format:           ${trace.format} v${trace.version}`)
console.log(`  Scenario:         ${trace.scenario.name} - ${trace.scenario.label}`)
console.log(`  Checkout id:      ${trace.scenario.checkout.id}`)
console.log(`  Settings:         timeout ${trace.scenario.settings.clientTimeoutMs}ms, retry ${trace.scenario.settings.retryDelayMs}ms, max ${trace.scenario.settings.maxAttempts} attempts`)
console.log(`  Events:           ${trace.events.length}`)
console.log(`  Database writes:  ${trace.database.writes.length}`)
console.log(`  Provider calls:   ${trace.provider.calls.length}`)
console.log(`  Persisted orders: ${trace.summary.orderCount}${trace.summary.duplicate ? ' (duplicate)' : ''}`)
console.log('')
