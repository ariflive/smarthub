import { createReadOnlyApp } from './readonly-app.js'
import { openReadOnlyCatalogRepository } from './readonly-catalog.js'

const host = '127.0.0.1'
const port = 4311

try {
  const catalog = openReadOnlyCatalogRepository()
  const server = createReadOnlyApp(catalog, `${host}:${port}`).listen(port, host)
  server.once('listening', () => {
    console.log(`SmartHub read-only API listening at http://${host}:${port}`)
  })
  server.once('close', () => catalog.close())
  server.once('error', error => {
    catalog.close()
    console.error(`SmartHub read-only API could not start: ${error.message}`)
    process.exitCode = 1
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => server.close())
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown startup error.'
  console.error(`SmartHub read-only startup refused: ${message}`)
  process.exitCode = 1
}
