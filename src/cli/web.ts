import { startDemoServer } from '../web/server.ts'

// Deliberately not PORT: shells and hosts often preset that to an occupied port.
const portArg = process.env.DEMO_PORT
const port = portArg === undefined ? 4173 : Number(portArg)

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`invalid DEMO_PORT: ${JSON.stringify(portArg)}`)
  process.exit(2)
}

try {
  const demo = await startDemoServer({ root: process.cwd(), port, host: '127.0.0.1' })

  console.log('')
  console.log('checkout-replay — Phase 5 browser demo')
  console.log(`  URL:                ${demo.url}`)
  console.log(
    `  Recording:          ${demo.info.recording.path}${demo.info.recording.generated ? ' (generated at startup)' : ' (loaded)'}`,
  )
  console.log(`  Original orders:    ${demo.info.recording.orderCount}`)
  console.log(`  Original charges:   ${demo.info.recording.chargeCount}`)
  console.log(`  Exported test:      ${demo.info.export.path}`)
  console.log(`  Fixed handler:      ${demo.info.export.command}   # passes`)
  console.log(`  Buggy handler:      ${demo.info.export.buggyCommand}   # fails one-order assertion`)
  console.log('')

  const shutdown = () => {
    demo.close().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
} catch (error) {
  console.error(`could not start demo: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
