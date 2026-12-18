// Minimal controlled verification: Amazon Sandbox LWA auth + one read-only
// getCatalogItem SP-API call (no sellerId required).
//
// - Authenticates using Sandbox LWA credentials (DPAPI, CurrentUser) — token never printed.
// - Uses only the Amazon EU Sandbox SP-API endpoint.
// - Makes one read-only GET /catalog/2022-04-01/items/{asin}.
// - Opens the isolated Sandbox database (smarthub-sandbox.sqlite), never Production.
// - No writes/mutations. No tokens or secrets in output.
//
// You must replace PLACEHOLDER_ASIN with a real ASIN from your Sandbox seller account.
//   node verify-sandbox-catalog.mjs <ASIN>

import { loadAmazonSandboxCredentials } from './dist/server/server/amazon/credentials.js'
import { createAmazonLwaTokenProvider } from './dist/server/server/amazon/lwa.js'
import { createAmazonSpApiClient, amazonSandboxSpApiEndpoint } from './dist/server/server/amazon/client.js'
import { openSandboxCatalogRepository } from './dist/server/server/sandbox-catalog.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const asin = process.argv[2]
if (!asin || !asin.trim() || asin.startsWith('PLACEHOLDER')) {
  console.error('Usage: node verify-sandbox-catalog.mjs <ASIN>')
  console.error('Replace <ASIN> with a real ASIN from your Amazon Sandbox seller account.')
  process.exit(1)
}

// Isolated disposable Sandbox data directory — never Production.
process.env.SMARTHUB_SANDBOX_DATA_DIR = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-verify-'))

const coordinator = {
  request: (_operation, operation) => operation(),
}

async function main() {
  // 1. Load Sandbox credentials from DPAPI. Secrets never logged or printed.
  const credentials = await loadAmazonSandboxCredentials()

  // 2. Open isolated Sandbox database (schema v14, WAL, foreign keys). Not Production.
  const repository = openSandboxCatalogRepository()
  try {
    // 3. LWA token provider + SP-API client targeting the Sandbox endpoint only.
    const client = createAmazonSpApiClient(credentials, coordinator, undefined, {
      endpoint: amazonSandboxSpApiEndpoint,
    })

    // 4. One read-only Sandbox API request: getCatalogItem (no sellerId required).
    const result = await client.getCatalogItem(asin.trim())

    // Sanitized output only — no tokens, no secrets, no item values.
    console.log('Auth: OK')
    console.log(`Endpoint: ${amazonSandboxSpApiEndpoint}`)
    console.log(`RequestId: ${result.requestId ?? '(none)'}`)
    console.log(`RateLimit: ${result.rateLimit ?? '(none)'}`)
    console.log(`CatalogItem: found`)
    console.log('SandboxDatabase: OK')
  } finally {
    repository.close()
  }
}

main().catch(error => {
  console.error(`FAILED: ${error.message}`)
  process.exit(1)
})
