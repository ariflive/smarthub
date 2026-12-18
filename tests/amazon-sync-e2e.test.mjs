import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { createApp } from '../dist/server/server/app.js'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import {
  createAmazonSpApiClient,
  amazonEuSpApiEndpoint,
} from '../dist/server/server/amazon/client.js'
import {
  catalog,
  fbaInventory,
  listing,
  listingDetails,
  secondCatalog,
  secondFbaInventory,
  secondListing,
  secondListingDetails,
} from './fixtures/amazon-contracts.mjs'

const credentials = {
  clientId: 'fixture-client-id',
  clientSecret: 'fixture-client-secret',
  refreshToken: 'fixture-refresh-token',
  sellerId: 'fixture-seller-id',
  projectCode: 'fixture-project',
}
const tokenProvider = { getAccessToken: async () => 'fixture-access-token' }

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

function fixtureClient(calls, behavior = {}) {
  const coordinator = { request: (_operation, operation) => operation() }
  const request = async (input, init) => {
    calls.push({ url: input, method: init.method })
    const url = new URL(input)
    if (url.pathname.includes('/listings/')) {
      if (url.pathname.includes('/items/fixture-seller-id/')) {
        const sellerSku = decodeURIComponent(url.pathname.split('/').pop())
        if (behavior.failDetailSku === sellerSku) {
          return new Response('private seller payload', { status: 503 })
        }
        if (behavior.malformedDetailSku === sellerSku) {
          return Response.json({ sku: 'unexpected-sku' })
        }
        return Response.json(sellerSku === 'SELLER-SKU-1' ? listingDetails : secondListingDetails)
      }
      if (url.searchParams.get('pageToken') === 'listing-next') {
        return behavior.failSecondListing
          ? new Response('private seller payload', { status: 503 })
          : Response.json({ items: [behavior.malformedSecondListing
            ? { ...secondListing, fulfillmentAvailability: [
              { fulfillmentChannelCode: 'DEFAULT', quantity: 'not-a-quantity' },
            ] }
            : secondListing] })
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
      const firstPage = behavior.failSecondListing
        ? { ...fbaInventory, pagination: {} }
        : fbaInventory
      return Response.json(firstPage)
    }
    throw new Error(`Unexpected fixture request: ${url.pathname}`)
  }
  return createAmazonSpApiClient(credentials, coordinator, request, { tokenProvider })
}

function createRepository() {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-amazon-sync-e2e-'))
  process.env.SMARTHUB_DATA_DIR = directory
  return { directory, repository: openCatalogRepository() }
}

test('manual fixture sync maps all pages into SQLite and exposes distinct read-only results', async () => {
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const { directory, repository } = createRepository()
  const calls = []
  const client = fixtureClient(calls)
  let timestamp = Date.parse('2026-06-01T00:00:00.000Z')
  const api = await openApi(repository, {
    enabled: true,
    loadCredentials: async () => credentials,
    createClient: () => client,
    now: () => timestamp++,
  })
  const get = async path => {
    const response = await fetch(new URL(path, api.base))
    return { status: response.status, body: await response.json() }
  }
  let runId
  try {
    assert.equal(calls.length, 0, 'sync must not run when the API server starts')
    assert.deepEqual(await get('/api/health'), {
      status: 200,
      body: { status: 'ok' },
    })
    const sync = await fetch(new URL('/api/amazon/sync', api.base), {
      method: 'POST',
      headers: { Origin: api.base, 'Sec-Fetch-Site': 'same-origin' },
    })
    const result = await sync.json()
    runId = result.runId
    assert.equal(sync.status, 200)
    assert.deepEqual({
      status: result.status,
      listingCount: result.listingCount,
      catalogCount: result.catalogCount,
      listingDetailsCount: result.listingDetailsCount,
      fbaCount: result.fbaCount,
      fbaSkippedCount: result.fbaSkippedCount,
      errors: result.errors,
    }, {
      status: 'completed', listingCount: 2, catalogCount: 2, listingDetailsCount: 2, fbaCount: 2,
      fbaSkippedCount: 0, errors: [],
    })
    assert.ok(calls.every(call => call.method === 'GET' && call.url.startsWith(amazonEuSpApiEndpoint)))
    assert.equal(calls.length, 7)
    const detailUrl = new URL(calls.find(call => call.url.includes('/items/fixture-seller-id/SELLER-SKU-1')).url)
    assert.equal(detailUrl.searchParams.get('marketplaceIds'), 'A2VIGQ35RCS4UG')
    assert.equal(detailUrl.searchParams.get('includedData'), 'summaries,attributes,issues,relationships,productTypes')
    const catalogUrl = new URL(calls.find(call => call.url.includes('/catalog/')).url)
    assert.equal(catalogUrl.searchParams.get('identifiers'), 'B0AMAZON001,B0AMAZON002')

    const listings = await get('/api/amazon/listings')
    assert.equal(listings.body.total, 2)
    assert.equal(listings.body.items[0].title, 'Fixture Catalog Title')
    assert.equal(listings.body.items[1].imageUrl, 'https://images.example/second-main.jpg')
    const firstListing = listings.body.items.find(item => item.sellerSku === 'SELLER-SKU-1')
    const details = await get(`/api/amazon/listing-details/${firstListing.id}`)
    assert.equal(details.body.status, 'complete')
    assert.equal(details.body.details.title, 'Fixture Amazon listing detail title')
    assert.deepEqual(details.body.details.attributes.product_description, [
      { value: 'Verified fixture description.', language_tag: 'en_AE', marketplace_id: 'A2VIGQ35RCS4UG' },
    ])
    assert.deepEqual(details.body.details.attributes.bullet_point, [
      { value: 'Fixture bullet point.', language_tag: 'en_AE', marketplace_id: 'A2VIGQ35RCS4UG' },
    ])

    const listingInventory = await get('/api/amazon/inventory?source=listing')
    assert.equal(listingInventory.body.total, 3)
    assert.ok(listingInventory.body.items.every(item => item.source === 'listing'))
    assert.ok(listingInventory.body.items.some(item =>
      item.sellerSku === 'SELLER-SKU-2' && item.quantity === 0 && item.runId === result.runId))

    const fba = await get('/api/amazon/inventory?source=fba')
    assert.equal(fba.body.total, 2)
    assert.ok(fba.body.items.every(item => item.source === 'fba' && item.quantity === null &&
      item.runId === result.runId))
    assert.ok(fba.body.items.some(item => item.sellerSku === 'SELLER-SKU-2' &&
      item.totalQuantity === 0 && item.fulfillableQuantity === 0))

    const runs = await get('/api/amazon/sync-runs')
    assert.equal(runs.body.total, 1)
    assert.equal(runs.body.items[0].id, result.runId)
    assert.equal(runs.body.items[0].status, 'completed')
    assert.equal(runs.body.items[0].listingDetailsCount, 2)
  } finally {
    await api.close()
    repository.close()
  }
  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'), { enableForeignKeyConstraints: true })
  try {
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(database.prepare('SELECT count(*) AS count FROM amazon_listing_details').get().count, 2)
    assert.deepEqual(database.prepare(`
      SELECT DISTINCT source, run_id AS runId FROM amazon_inventory_snapshots ORDER BY source
    `).all().map(row => ({ ...row })), [
      { source: 'fba', runId },
      { source: 'listing', runId },
    ])
  } finally {
    database.close()
  }
})

test('partial sync retains successful pages and reports sanitized later-page failures', async () => {
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const { repository } = createRepository()
  const calls = []
  const client = fixtureClient(calls, { failSecondListing: true })
  const api = await openApi(repository, {
    enabled: true,
    loadCredentials: async () => credentials,
    createClient: () => client,
  })
  const get = async path => {
    const response = await fetch(new URL(path, api.base))
    return { status: response.status, body: await response.json() }
  }
  try {
    const sync = await fetch(new URL('/api/amazon/sync', api.base), {
      method: 'POST',
      headers: { Origin: api.base, 'Sec-Fetch-Site': 'same-origin' },
    })
    const result = await sync.json()
    assert.equal(sync.status, 200)
    assert.equal(result.status, 'partial')
    assert.equal(result.listingCount, 1)
    assert.equal(result.catalogCount, 1)
    assert.equal(result.fbaCount, 1)
    assert.deepEqual(result.errors, [{
      phase: 'listings',
      code: 'upstream_http_error',
      detail: 'Amazon Listings returned HTTP 503.',
      statusCode: 503,
    }])

    const listings = await get('/api/amazon/listings')
    assert.equal(listings.body.total, 1)
    assert.equal(listings.body.items[0].title, 'Fixture Catalog Title')
    const runs = await get('/api/amazon/sync-runs')
    assert.equal(runs.body.items[0].status, 'partial')
    assert.equal(runs.body.items[0].errors[0].detail.includes('private seller payload'), false)
  } finally {
    await api.close()
    repository.close()
  }
})

test('skips fresh listing details and retains cached fields after a later request failure', async () => {
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const { repository } = createRepository()
  const calls = []
  const behavior = {}
  const client = fixtureClient(calls, behavior)
  let timestamp = Date.parse('2026-06-01T00:00:00.000Z')
  const api = await openApi(repository, {
    enabled: true,
    loadCredentials: async () => credentials,
    createClient: () => client,
    now: () => timestamp++,
  })
  const sync = async () => {
    const response = await fetch(new URL('/api/amazon/sync', api.base), {
      method: 'POST',
      headers: { Origin: api.base, 'Sec-Fetch-Site': 'same-origin' },
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    const first = await sync()
    assert.equal(first.status, 200)
    assert.equal(first.body.listingDetailsCount, 2)
    const firstListing = repository.amazon.readListings().items.find(item => item.sellerSku === 'SELLER-SKU-1')
    const firstDetails = repository.amazon.readListingDetails(firstListing.id)
    const firstFetchedAt = firstDetails.lastFetchedAt
    assert.equal(calls.filter(call => call.url.includes('/items/fixture-seller-id/')).length, 2)

    const repeated = await sync()
    assert.equal(repeated.body.listingDetailsCount, 0)
    assert.equal(calls.filter(call => call.url.includes('/items/fixture-seller-id/')).length, 2)

    timestamp += 24 * 60 * 60_000
    behavior.failDetailSku = 'SELLER-SKU-1'
    const refreshed = await sync()
    assert.equal(refreshed.body.status, 'partial')
    assert.equal(refreshed.body.listingDetailsCount, 1)
    assert.deepEqual(refreshed.body.errors, [{
      phase: 'listings',
      code: 'listing_details_upstream_http_error',
      detail: 'Amazon listing details returned HTTP 503.',
      statusCode: 503,
    }])

    const retained = repository.amazon.readListingDetails(firstListing.id)
    assert.equal(retained.status, 'failed')
    assert.equal(retained.details.title, firstDetails.details.title)
    assert.deepEqual(retained.details.attributes, firstDetails.details.attributes)
    assert.equal(retained.lastFetchedAt, firstFetchedAt)
    assert.ok(Date.parse(retained.lastAttemptedAt) > Date.parse(firstFetchedAt))
    assert.equal(retained.lastErrorCode, 'listing_details_upstream_http_error')
  } finally {
    await api.close()
    repository.close()
  }
})

test('malformed upstream quantities fail the page instead of becoming NULL snapshots', async () => {
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const { repository } = createRepository()
  const calls = []
  const client = fixtureClient(calls, { malformedSecondListing: true })
  const api = await openApi(repository, {
    enabled: true,
    loadCredentials: async () => credentials,
    createClient: () => client,
  })
  const get = async path => {
    const response = await fetch(new URL(path, api.base))
    return { status: response.status, body: await response.json() }
  }
  try {
    const sync = await fetch(new URL('/api/amazon/sync', api.base), {
      method: 'POST',
      headers: { Origin: api.base, 'Sec-Fetch-Site': 'same-origin' },
    })
    const result = await sync.json()
    assert.equal(result.status, 'partial')
    assert.equal(result.listingCount, 1)
    assert.deepEqual(result.errors, [{
      phase: 'listings',
      code: 'invalid_response',
      detail: 'Amazon Listings returned an invalid response.',
      statusCode: null,
    }])
    const listings = await get('/api/amazon/listings')
    assert.equal(listings.body.total, 1)
    const snapshots = await get('/api/amazon/inventory?source=listing')
    assert.equal(snapshots.body.total, 2)
    assert.ok(snapshots.body.items.every(item => item.sellerSku === 'SELLER-SKU-1'))
  } finally {
    await api.close()
    repository.close()
  }
})

test('sync rejects cross-origin browser requests without loading credentials', async () => {
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const { repository } = createRepository()
  let credentialReads = 0
  const api = await openApi(repository, {
    enabled: true,
    loadCredentials: async () => { credentialReads++; return credentials },
  })
  try {
    const response = await fetch(new URL('/api/amazon/sync', api.base), {
      method: 'POST',
      headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
    })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'Same-origin Amazon sync request required.' })
    assert.equal(credentialReads, 0)
    assert.equal(repository.amazon.readSyncRuns().total, 0)
  } finally {
    await api.close()
    repository.close()
  }
})

test('sync endpoint is disabled by default and does not request credentials', async () => {
  delete process.env.SMARTHUB_AMAZON_LIVE_READS
  const { repository } = createRepository()
  const api = await openApi(repository)
  try {
    const response = await fetch(new URL('/api/amazon/sync', api.base), {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:5173', 'Sec-Fetch-Site': 'same-origin' },
    })
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'Amazon live reads are disabled.' })
    assert.equal(repository.amazon.readSyncRuns().total, 0)
  } finally {
    await api.close()
    repository.close()
  }
})
