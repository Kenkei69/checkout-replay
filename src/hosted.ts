import { startDemoServer } from './web/server.ts'

/**
 * Entry point for the hosted demo.
 *
 * The platform supplies PORT and expects the process to listen on 0.0.0.0.
 * This mode never writes to disk: the recording, every replay database and the
 * exported test are built in memory, and each visitor's latest comparison is
 * kept under a session cookie.
 */
const portArg = process.env.PORT ?? '8080'
const port = Number(portArg)

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`invalid PORT: ${JSON.stringify(portArg)}`)
  process.exit(2)
}

try {
  const demo = await startDemoServer({ root: process.cwd(), port, host: '0.0.0.0', hosted: true })

  console.log('')
  console.log('checkout-replay — hosted demo')
  console.log(`  URL:                http://0.0.0.0:${port}`)
  console.log(`  Recording:          ${demo.info.recording.path} (in memory)`)
  console.log(`  Original orders:    ${demo.info.recording.orderCount}`)
  console.log(`  Original charges:   ${demo.info.recording.chargeCount}`)
  console.log('  Storage:            in-memory SQLite, no files written')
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
  console.error(`could not start the hosted demo: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
