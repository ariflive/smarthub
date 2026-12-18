import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../dist/server/server/app.js'
import { openSandboxCatalogRepository } from '../dist/server/server/sandbox-catalog.js'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { createAmazonSpApiClient, amazonSandboxSpApiEndpoint } from '../dist/server/server/amazon/client.js'
import { listing, listingDetails, secondCatalog, secondFbaInventory, secondListing,
  secondListingDetails, fbaInventory, catalog } from './fixtures/amazon-contracts.mjs'

const credentials = {
  clientId: 'sandbox-fixture-client-id',
  clientSecret: 'sandbox-fixture-client-secret',
  refreshToken: 'sandbox-fixture-refresh-token',
  sellerId: 'sandbox-fixture-seller-id',
  projectCode: 'sandbox-fixture-project',
}
const tokenProvider = { getAccessToken: async () => 'sandbox-fixture-access-token' }

async function openApi(repository, options) {
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const server = createApp(repository, `127.0.0.1:${port}`, false, options).listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function sandboxFixtureClient(calls, alwaysFail = false) {
  const coordinator = { request: (_operation, operation) => operation() }
  const request = async (input, init) => {
    calls.push({ url: input, method: init.method })
    const url = new URL(input)
    if (alwaysFail) throw new Error('boom')
    if (url.pathname.includes('/listings/')) {
      const segments = url.pathname.split('/')
      const itemsIndex = segments.indexOf('items')
      if (segments[itemsIndex + 1] && segments[itemsIndex + 2]) {
        const sellerSku = decodeURIComponent(segments[itemsIndex + 2])
        return Response.json(sellerSku === 'SELLER-SKU-1' ? listingDetails : secondListingDetails)
      }
      if (url.searchParams.get('pageToken') === 'listing-next') {
        return Response.json({ items: [secondListing] })
      }
      return Response.json({ items: [listing], pagination: { nextToken: 'listing-next' } })
    }
    if (url.pathname.includes('/catalog/')) {
      const items = url.searchParams.get('identifiers').split(',').map(asin =>
        asin === 'B0AMAZON001' ? catalog : secondCatalog)
      return Response.json({ items })
    }
    if (url.pathname.includes('/fba/inventory/')) {
      if (url.searchParams.get('nextToken') === 'fba-next-page') {
        return Response.json(secondFbaInventory)
      }
      return Response.json(fbaInventory)
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`)
  }
  return createAmazonSpApiClient(credentials, coordinator, request, { tokenProvider, endpoint: amazonSandboxSpApiEndpoint })
}

function sandboxSyncCalls() {
  const calls = []
  return { calls, client: sandboxFixtureClient(calls) }
}

async function postSync(api) {
  const response = await fetch(new URL('/api/amazon/sync', api.base), {
    method: 'POST',
    headers: { Origin: api.base, 'Sec-Fetch-Site': 'same-origin' },
  })
  return { status: response.status, body: await response.json() }
}

test('Sandbox sync is disabled by default and reads no credentials', async () => {
  delete process.env.SMARTHUB_AMAZON_SANDBOX_READS
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-disabled-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory
  let credentialReads = 0
  const repository = openSandboxCatalogRepository()
  const api = await openApi(repository, {
    environment: 'sandbox',
    loadCredentials: async () => { credentialReads++; return credentials },
  })
  try {
    const sync = await postSync(api)
    assert.equal(sync.status, 503)
    assert.deepEqual(sync.body, {
      error: 'Amazon Sandbox reads are disabled. Set SMARTHUB_AMAZON_SANDBOX_READS=true to enable.',
    })
    assert.equal(credentialReads, 0)
    assert.equal(repository.amazon.readSyncRuns().total, 0)
  } finally {
    await api.close()
    repository.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  }
})

test('Sandbox sync runs with explicit permission and uses only the Sandbox endpoint and database', async () => {
  process.env.SMARTHUB_AMAZON_SANDBOX_READS = 'true'
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-enabled-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory
  const { calls, client } = sandboxSyncCalls()
  let timestamp = Date.parse('2026-06-01T00:00:00.000Z')
  const repository = openSandboxCatalogRepository()
  const api = await openApi(repository, {
    environment: 'sandbox',
    loadCredentials: async () => credentials,
    createClient: () => client,
    now: () => timestamp++,
  })
  const get = async path => {
    const response = await fetch(new URL(path, api.base))
    return { status: response.status, body: await response.json() }
  }
  try {
    assert.equal(calls.length, 0, 'sync must not run when the API server starts')
    const status = await get('/api/amazon/status')
    assert.equal(status.status, 200)
    assert.deepEqual(status.body, { marketplace: 'Amazon Sandbox', sandboxReadsEnabled: true })

    const sync = await postSync(api)
    assert.equal(sync.status, 200)
    assert.deepEqual({
      status: sync.body.status,
      listingCount: sync.body.listingCount,
      catalogCount: sync.body.catalogCount,
      listingDetailsCount: sync.body.listingDetailsCount,
      fbaCount: sync.body.fbaCount,
      fbaSkippedCount: sync.body.fbaSkippedCount,
      errors: sync.body.errors,
    }, {
      status: 'completed', listingCount: 2, catalogCount: 2, listingDetailsCount: 2, fbaCount: 2,
      fbaSkippedCount: 0, errors: [],
    })
    assert.ok(calls.every(call => call.method === 'GET' && call.url.startsWith(amazonSandboxSpApiEndpoint)))
    assert.ok(!calls.some(call => call.url.startsWith('https://sellingpartnerapi-eu.amazon.com')))

    const listings = await get('/api/amazon/listings')
    assert.equal(listings.status, 200)
    assert.equal(listings.body.total, 2)
    const skus = listings.body.items.map(item => item.sellerSku).sort()
    assert.deepEqual(skus, ['SELLER-SKU-1', 'SELLER-SKU-2'])

    const details = await get(`/api/amazon/listing-details/${listings.body.items[0].id}`)
    assert.equal(details.body.details.title, 'Fixture Amazon listing detail title')

    const listingInventory = await get('/api/amazon/inventory?source=listing')
    assert.equal(listingInventory.body.total, 3)
    assert.ok(listingInventory.body.items.every(item => item.source === 'listing'))

    const fba = await get('/api/amazon/inventory?source=fba')
    assert.equal(fba.body.total, 2)

    const runs = await get('/api/amazon/sync-runs')
    assert.equal(runs.body.total, 1)
    assert.equal(runs.body.items[0].status, 'completed')
    assert.equal(runs.body.items[0].id, sync.body.runId)

    // Sandbox-only alias routes serve the same isolated Sandbox data
    const sandboxListings = await get('/api/amazon-sandbox/listings')
    assert.equal(sandboxListings.body.total, 2)
  } finally {
    await api.close()
    repository.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
    delete process.env.SMARTHUB_AMAZON_SANDBOX_READS
  }

  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  const { lstatSync } = await import('node:fs')
  assert.ok(lstatSync(dbPath).isFile())
  const database = new (await import('node:sqlite')).DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(database.prepare('SELECT count(*) AS count FROM amazon_sync_runs WHERE marketplace = \'Amazon\'').get().count, 1)
  } finally {
    database.close()
  }
})

test('Production data never appears in Sandbox responses', async () => {
  process.env.SMARTHUB_AMAZON_SANDBOX_READS = 'true'
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-isolated-'))
  const prodDir = mkdtempSync(join(tmpdir(), 'smarthub-prod-isolated-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
  process.env.SMARTHUB_DATA_DIR = prodDir

  const sandboxRepository = openSandboxCatalogRepository()
  const prodRepository = openCatalogRepository()
  prodRepository.amazon.saveListing('prod-project', {
    sellerSku: 'PROD-SKU-1', asin: 'B0PROD001', title: 'Production listing', imageUrl: null,
    fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 5 }],
  }, new Date('2026-01-01T00:00:00.000Z').toISOString())
  prodRepository.close()

  const api = await openApi(sandboxRepository, { environment: 'sandbox' })
  try {
    const listings = await fetch(new URL('/api/amazon/listings', api.base))
      .then(response => response.json())
    assert.equal(listings.total, 0)
    const status = await fetch(new URL('/api/amazon/status', api.base)).then(response => response.json())
    assert.equal(status.marketplace, 'Amazon Sandbox')
  } finally {
    await api.close()
    sandboxRepository.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
    delete process.env.SMARTHUB_DATA_DIR
    delete process.env.SMARTHUB_AMAZON_SANDBOX_READS
  }

  const { lstatSync } = await import('node:fs')
  assert.ok(lstatSync(join(sandboxDir, 'smarthub-sandbox.sqlite')).isFile())
  assert.ok(lstatSync(join(prodDir, 'smarthub.sqlite')).isFile())
  assert.notEqual(join(sandboxDir, 'smarthub-sandbox.sqlite'), join(prodDir, 'smarthub.sqlite'))
})

test('Sandbox read permission cannot enable Production live reads', async () => {
  process.env.SMARTHUB_AMAZON_SANDBOX_READS = 'true'
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-prod-not-enabled-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const api = await openApi(repository, { environment: 'production' })
  try {
    const status = await fetch(new URL('/api/amazon/status', api.base)).then(response => response.json())
    assert.deepEqual(status, { marketplace: 'Amazon UAE', liveReadsEnabled: false })

    const sync = await postSync(api)
    assert.equal(sync.status, 503)
    assert.deepEqual(sync.body, { error: 'Amazon live reads are disabled.' })
    assert.equal(repository.amazon.readSyncRuns().total, 0)
  } finally {
    await api.close()
    repository.close()
    delete process.env.SMARTHUB_DATA_DIR
    delete process.env.SMARTHUB_AMAZON_SANDBOX_READS
  }
})

test('Sandbox sync failures are sanitized without raw upstream details', async () => {
  process.env.SMARTHUB_AMAZON_SANDBOX_READS = 'true'
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-sanitized-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory
  const { calls, client } = sandboxSyncCalls()
  const failing = sandboxFixtureClient(calls, true)
  const repository = openSandboxCatalogRepository()
  const api = await openApi(repository, {
    environment: 'sandbox',
    loadCredentials: async () => credentials,
    createClient: () => failing,
  })
  try {
    const sync = await postSync(api)
    assert.equal(sync.status, 200)
    assert.equal(sync.body.status, 'failed')
    assert.equal(sync.body.listingCount, 0)
    assert.equal(sync.body.errors.length, 2)
    for (const error of sync.body.errors) {
      assert.equal(error.code, 'amazon_sync_failed')
      assert.equal(error.statusCode, null)
      assert.ok(!error.detail.includes('boom'), 'raw error must not leak into the response')
    }
    assert.ok(calls.length >= 2)
    assert.ok(calls.every(call => call.url.startsWith(amazonSandboxSpApiEndpoint)))
  } finally {
    await api.close()
    repository.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
    delete process.env.SMARTHUB_AMAZON_SANDBOX_READS
  }
})

test('Sandbox startup configuration uses separate ports and routes frontend exclusively to the Sandbox API', async () => {
  const packageJson = JSON.parse(await (await import('node:fs/promises')).readFile('package.json', 'utf8'))
  const scripts = packageJson.scripts
  assert.equal(typeof scripts.dev, 'string')
  assert.equal(typeof scripts.start, 'string')
  assert.ok(!scripts.dev.includes('SMARTHUB_AMAZON_ENV=sandbox'), 'Production dev must not select Sandbox')
  assert.ok(!scripts.start.includes('SMARTHUB_AMAZON_ENV=sandbox'), 'Production start must not select Sandbox')
  assert.ok(scripts['dev:api:sandbox'].includes('SMARTHUB_AMAZON_ENV=sandbox'))
  assert.ok(scripts['dev:api:sandbox'].includes('SMARTHUB_API_PORT=4312'))
  assert.ok(scripts['dev:api:sandbox'].includes('SMARTHUB_AMAZON_SANDBOX_READS=false'))
  assert.ok(scripts['dev:sandbox'].includes('npm:dev:api:sandbox'))
  assert.ok(scripts['dev:sandbox'].includes('npm:dev:web:sandbox'))
  assert.ok(scripts['dev:web:sandbox'].includes('vite.sandbox.config.ts'))
  assert.ok(scripts['start:sandbox'].includes('SMARTHUB_API_PORT=4312'))
  assert.ok(scripts['start:sandbox'].includes('SMARTHUB_AMAZON_SANDBOX_READS=false'))
  assert.ok(!scripts['dev:sandbox'].includes('SMARTHUB_AMAZON_SANDBOX_READS=true'))
  assert.ok(!scripts['start:sandbox'].includes('SMARTHUB_AMAZON_SANDBOX_READS=true'))

  const fsPromises = await import('node:fs/promises')
  const dev = await fsPromises.readFile('vite.config.ts', 'utf8')
  assert.ok(dev.includes('port: 5173'))
  assert.ok(dev.includes("target: 'http://127.0.0.1:4310'"))

  const sandboxVite = await fsPromises.readFile('vite.sandbox.config.ts', 'utf8')
  assert.ok(sandboxVite.includes('port: 5176'))
  assert.ok(sandboxVite.includes("host: '127.0.0.1'"))
  assert.ok(sandboxVite.includes('strictPort: true'))
  assert.ok(sandboxVite.includes("target: 'http://127.0.0.1:4312'"))
  assert.ok(sandboxVite.includes('smarthub-sandbox-vite-cache'))
  assert.ok(sandboxVite.includes("outDir: 'dist/client'"))
  assert.ok(sandboxVite.includes('tmpdir'))
})
