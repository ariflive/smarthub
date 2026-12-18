import { createApp } from './app.js'
import { openCatalogRepository } from './catalog-repository.js'
import { openSandboxCatalogRepository } from './sandbox-catalog.js'

const host = '127.0.0.1'
const port = Number(process.env.SMARTHUB_API_PORT ?? 4310)
if (!Number.isFinite(port) || port < 1 || port > 65_535) {
  console.error(`SmartHub could not start: invalid SMARTHUB_API_PORT '${process.env.SMARTHUB_API_PORT}'`)
  process.exitCode = 1
} else {
  const isSandbox = process.env.SMARTHUB_AMAZON_ENV === 'sandbox'
  const serveClient = process.argv.includes('--serve-client')
  let catalog
  try {
    catalog = isSandbox ? openSandboxCatalogRepository() : openCatalogRepository({ production: serveClient })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown startup error.'
    console.error(`SmartHub startup refused: ${message}`)
    process.exitCode = 1
  }
  if (catalog) {
    const devOrigin = isSandbox ? 'http://127.0.0.1:5176' : 'http://127.0.0.1:5173'
    const amazonOptions = isSandbox ? { environment: 'sandbox' as const } : undefined
    const app = createApp(catalog, `${host}:${port}`, serveClient, amazonOptions, devOrigin)
    const server = app.listen(port, host)
    server.once('listening', () => {
      console.log(`SmartHub API listening at http://${host}:${port}${isSandbox ? ' (SANDBOX MODE)' : ''}`)
    })
    server.once('close', () => catalog.close())
    server.once('error', error => {
      catalog.close()
      console.error(`SmartHub could not start: ${error.message}`)
      process.exitCode = 1
    })
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => server.close())
    }
  }
}
