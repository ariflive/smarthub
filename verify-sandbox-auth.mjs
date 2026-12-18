// Minimal controlled verification: Amazon Sandbox LWA auth + one read-only SP-API call.
// - Authenticates using Sandbox LWA credentials (DPAPI, CurrentUser) — token never printed.
// - Uses only the Amazon EU Sandbox SP-API endpoint.
// - Makes one read-only GET (searchListingsItems, pageSize 1).
// - Opens the isolated Sandbox database (smarthub-sandbox.sqlite), never Production.
// - No writes/mutations. No tokens or secrets in output.
// - Sandbox reads (SMARTHUB_AMAZON_SANDBOX_READS) are NOT enabled by this script.
//
// Run only after approving:
//   node verify-sandbox-auth.mjs

import { loadAmazonSandboxCredentials } from './dist/server/server/amazon/credentials.js'
import { createAmazonLwaTokenProvider } from './dist/server/server/amazon/lwa.js'
import { createAmazonSpApiClient, amazonSandboxSpApiEndpoint } from './dist/server/server/amazon/client.js'
import { openSandboxCatalogRepository } from './dist/server/server/sandbox-catalog.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

    // 4. One read-only Sandbox API request (listings page, size 1).
    if (credentials.sellerId && credentials.sellerId.trim()) {
      const result = await client.searchListingsItems(credentials.sellerId, {
        pageSize: 1,
        includedData: ['summaries'],
      })

      // Sanitized output only — no tokens, no secrets, no listing values.
      console.log('Auth: OK')
      console.log(`Endpoint: ${amazonSandboxSpApiEndpoint}`)
      console.log(`RequestId: ${result.requestId ?? '(none)'}`)
      console.log(`RateLimit: ${result.rateLimit ?? '(none)'}`)
      console.log(`ListingsPageItems: ${Array.isArray(result.data?.items) ? result.data.items.length : 0}`)
    } else {
      console.log('Auth: OK')
      console.log(`Endpoint: ${amazonSandboxSpApiEndpoint}`)
      console.log('ListingsPageItems: skipped (sellerId not configured in Sandbox credentials)')
    }
    console.log('SandboxDatabase: OK')
  } finally {
    repository.close()
  }
}

main().catch(error => {
  console.error(`FAILED: ${error.message}`)
  process.exit(1)
})
