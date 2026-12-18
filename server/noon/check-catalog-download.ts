import { inspectCatalogExport } from './catalog-download.js'
import { CatalogReportError } from './catalog-report.js'
import { NoonError, openNoonProductSession } from './client.js'
import { loadNoonCredentials } from './credentials.js'
import type { NoonRequestCoordinator } from './request-coordinator.js'

async function main() {
  const [exportCode, trustedHost] = process.argv.slice(2)
  if (process.argv.length !== 4 || !/^[a-z0-9_.-]{1,256}$/i.test(exportCode) || !trustedHost.trim()) {
    throw new CatalogReportError('Provide an existing Noon export code and trusted report download hostname.')
  }
  const credentials = await loadNoonCredentials().catch(() => {
    throw new CatalogReportError('Could not load the protected Noon credentials for this Windows user.')
  })
  // This one-off process performs at most one login and one export status lookup, serially.
  const remaining = new Set([
    'https://noon-api-gateway.noon.partners/identity/public/v1/api/login',
    'https://noon-api-gateway.noon.partners/impex/v1/export/status',
  ])
  const request: typeof fetch = (url, options) => {
    if (options?.method !== 'POST' || !remaining.delete(String(url))) {
      throw new CatalogReportError('Unexpected Noon diagnostic request.')
    }
    return fetch(url, options)
  }
  const coordinator: NoonRequestCoordinator = { request: (_endpoint, run) => run() }
  const session = await openNoonProductSession(credentials, coordinator, request)
  const summary = await inspectCatalogExport(session, exportCode, trustedHost)
  console.log(JSON.stringify(summary, null, 2))
}

main().catch(error => {
  if (error instanceof CatalogReportError) console.error(error.message)
  else if (error instanceof NoonError && error.upstreamStatus !== undefined) {
    console.error(`Noon returned HTTP ${error.upstreamStatus}.`)
    if (error.retryAfterSeconds !== undefined) {
      console.error(`Wait at least ${error.retryAfterSeconds} seconds before retrying.`)
    } else if (error.upstreamStatus === 429) {
      console.error('Wait for the rate-limit window to reset before retrying.')
    }
  } else console.error('The Noon catalogue download diagnostic could not complete.')
  process.exitCode = 1
})
