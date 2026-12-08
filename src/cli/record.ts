import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { SCENARIOS, executeScenario, type ScenarioName } from '../scenarios.ts'
import { parseTrace } from '../trace.ts'

const [scenarioArg, outputArg] = process.argv.slice(2)

if (!scenarioArg || !Object.hasOwn(SCENARIOS, scenarioArg)) {
  console.error(`usage: node src/cli/record.ts <${Object.keys(SCENARIOS).join('|')}> <output.json>`)
  console.error('example: npm run record:duplicate -- .data/traces/duplicate.json')
  process.exit(2)
}

if (!outputArg) {
  console.error('usage: node src/cli/record.ts <scenario> <output.json>')
  console.error('the output path is required, for example .data/traces/normal.json')
  process.exit(2)
}

const scenarioName = scenarioArg as ScenarioName
const outputPath = resolve(process.cwd(), outputArg)

async function main(): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dataDir = join(process.cwd(), '.data')
  mkdirSync(dataDir, { recursive: true })
  // Unique path, so this recording never sees state from an earlier run.
  const dbPath = join(dataDir, `record-${scenarioName}-${stamp}-${process.pid}.sqlite`)

  const execution = await executeScenario(scenarioName, dbPath)
  const json = `${JSON.stringify(execution.trace, null, 2)}\n`

  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, json, 'utf8')

  // Read the file back and validate it, so the reported result is about the file
  // on disk rather than the object in memory.
  const written = parseTrace(readFileSync(outputPath, 'utf8'))

  console.log('')
  console.log(`Recorded ${written.scenario.name} trace: ${relative(process.cwd(), outputPath)}`)
  console.log(`  Format:            ${written.format} v${written.version} (validated on disk)`)
  console.log(`  Scenario:          ${written.scenario.name} - ${written.scenario.label}`)
  console.log(`  Checkout id:       ${written.scenario.checkout.id}`)
  console.log(`  Events:            ${written.events.length} (virtual 0..${written.events.at(-1)?.atMs ?? 0}ms)`)
  console.log(`  Database writes:   ${written.database.writes.length}`)
  console.log(`  Provider calls:    ${written.provider.calls.length}`)
  console.log(`  Persisted orders:  ${written.summary.orderCount}${written.summary.duplicate ? ' (duplicate)' : ''}`)
  console.log(`  Client outcome:    ${written.summary.clientOutcome}`)
  console.log(`  Fresh database:    ${relative(process.cwd(), dbPath)}`)
  console.log('')
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`record failed: ${message}`)
  process.exit(1)
})
