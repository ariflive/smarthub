import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isAmazonListingDetailsResponse,
  isAmazonInventoryResponse,
  isAmazonListingsResponse,
} from '../dist/server/shared/amazon.js'
import {
  loadAmazonListingDetails,
  loadAmazonInventory,
  loadAmazonListings,
  loadAmazonStatus,
} from '../dist/server/shared/amazon-client.js'

test('loads Amazon status with only the read permission for its environment', async () => {
  const signal = new AbortController().signal
  const load = body => loadAmazonStatus(signal, async () => Response.json(body))

  for (const enabled of [false, true]) {
    const sandbox = { marketplace: 'Amazon Sandbox', sandboxReadsEnabled: enabled }
    const production = { marketplace: 'Amazon UAE', liveReadsEnabled: enabled }
    assert.deepEqual(await load(sandbox), sandbox)
    assert.deepEqual(await load(production), production)
  }

  for (const body of [
    { marketplace: 'Amazon Sandbox', liveReadsEnabled: true },
    { marketplace: 'Amazon UAE', sandboxReadsEnabled: true },
    { marketplace: 'Amazon Sandbox', sandboxReadsEnabled: false, liveReadsEnabled: true },
    { marketplace: 'Amazon UAE', liveReadsEnabled: false, sandboxReadsEnabled: true },
    { marketplace: 'Amazon Sandbox', sandboxReadsEnabled: 'true' },
  ]) {
    await assert.rejects(load(body), /Invalid Amazon read status/)
  }
})

const listingResponse = {
  source: 'sqlite-amazon-listings', total: 2, limit: 1, offset: 1,
  items: [{ id: 2, marketplace: 'Amazon UAE', projectCode: 'project-a', sellerSku: 'SKU-B',
    asin: null, title: 'Beta', imageUrl: null, lastFetchedAt: '2026-05-01T00:00:00.000Z' }],
}

const listingInventory = {
  id: 1, marketplace: 'Amazon UAE', projectCode: 'project-a', sellerSku: 'SKU-A', source: 'listing',
  asin: 'B0AMAZON001', fnSku: null, productName: null, fulfillmentChannelCode: 'DEFAULT', quantity: 0,
  totalQuantity: null, fulfillableQuantity: null, inboundWorkingQuantity: null,
  inboundShippedQuantity: null, inboundReceivingQuantity: null, totalReservedQuantity: null,
  pendingCustomerOrderQuantity: null, pendingTransshipmentQuantity: null, fcProcessingQuantity: null,
  totalResearchingQuantity: null, totalUnfulfillableQuantity: null, customerDamagedQuantity: null,
  warehouseDamagedQuantity: null, distributorDamagedQuantity: null, carrierDamagedQuantity: null,
  defectiveQuantity: null, expiredQuantity: null, fetchedAt: '2026-05-01T00:00:00.000Z', runId: null,
}

const fbaInventory = {
  ...listingInventory, id: 2, sellerSku: 'SKU-B', source: 'fba', asin: null,
  fnSku: 'FNSKU-B', productName: 'FBA Product', fulfillmentChannelCode: null, quantity: null,
  totalQuantity: 0, fulfillableQuantity: 0, inboundWorkingQuantity: 0,
}

test('validates and loads cached Amazon listing details without exposing a write operation', async () => {
  const response = {
    source: 'sqlite-amazon-listing-details',
    listingId: 12,
    marketplace: 'Amazon UAE',
    sellerSku: 'SKU-DETAIL',
    asin: 'B0DETAIL',
    details: {
      sellerSku: 'SKU-DETAIL',
      asin: 'B0DETAIL',
      title: 'Cached detail',
      attributes: { bullet_point: [{ value: 'Bullet text.' }] },
    },
    status: 'complete',
    lastAttemptedAt: '2026-05-01T00:00:00.000Z',
    lastFetchedAt: '2026-05-01T00:00:00.000Z',
    lastErrorCode: null,
  }
  assert.equal(isAmazonListingDetailsResponse(response), true)
  let called
  const result = await loadAmazonListingDetails(12, new AbortController().signal, async (url, init) => {
    called = { url, init }
    return Response.json(response)
  })
  assert.equal(called.url, '/api/amazon/listing-details/12')
  assert.ok(called.init.signal instanceof AbortSignal)
  assert.deepEqual(result, response)
  assert.equal(isAmazonListingDetailsResponse({ ...response, details: { ...response.details, sellerSku: '' } }), false)
  await assert.rejects(loadAmazonListingDetails(12, new AbortController().signal,
    async () => Response.json({ ...response, marketplace: 'Noon UAE' })), /Invalid cached Amazon listing details/)
})

test('validates and loads paginated Amazon listings with all supported query filters', async () => {
  assert.equal(isAmazonListingsResponse(listingResponse), true)
  let called
  const result = await loadAmazonListings(new URLSearchParams({
    limit: '1', offset: '1', search: 'SKU-B', marketplace: 'Amazon UAE',
  }), new AbortController().signal, async (url, init) => {
    called = { url, init }
    return Response.json(listingResponse)
  })
  assert.equal(called.url, '/api/amazon/listings?limit=1&offset=1&search=SKU-B&marketplace=Amazon+UAE')
  assert.ok(called.init.signal instanceof AbortSignal)
  assert.deepEqual(result, listingResponse)
})

test('validates empty pages and rejects malformed listing responses and HTTP errors', async () => {
  const empty = { source: 'sqlite-amazon-listings', items: [], total: 0, limit: 25, offset: 0 }
  assert.equal(isAmazonListingsResponse(empty), true)
  assert.deepEqual(await loadAmazonListings(new URLSearchParams(), new AbortController().signal,
    async () => Response.json(empty)), empty)
  assert.equal(isAmazonListingsResponse({ ...empty, items: [{ ...listingResponse.items[0], id: 0 }] }), false)
  await assert.rejects(loadAmazonListings(new URLSearchParams(), new AbortController().signal,
    async () => Response.json({ ...empty, items: [{ ...listingResponse.items[0], marketplace: 'Noon UAE' }] })),
  /Invalid cached Amazon listings/)
  await assert.rejects(loadAmazonListings(new URLSearchParams(), new AbortController().signal,
    async () => new Response('failure', { status: 503 })), /Amazon API request failed/)
})

test('validates and loads Amazon inventory including zero quantities, NULLs, and source filters', async () => {
  const response = { source: 'sqlite-amazon-inventory', items: [listingInventory, fbaInventory],
    total: 2, limit: 25, offset: 0 }
  assert.equal(isAmazonInventoryResponse(response), true)
  let calledUrl
  const result = await loadAmazonInventory(new URLSearchParams({
    limit: '25', offset: '0', search: 'SKU', marketplace: 'Amazon UAE', source: 'fba',
  }), new AbortController().signal, async url => {
    calledUrl = url
    return Response.json(response)
  })
  assert.match(calledUrl, /^\/api\/amazon\/inventory\?/)
  assert.match(calledUrl, /source=fba/)
  assert.equal(result.items[0].quantity, 0)
  assert.equal(result.items[1].quantity, null)
  assert.equal(result.items[1].totalQuantity, 0)
  assert.equal(result.items[0].totalQuantity, null)
})

test('accepts empty inventory pages and safely rejects malformed inventory and JSON', async () => {
  const empty = { source: 'sqlite-amazon-inventory', items: [], total: 0, limit: 25, offset: 0 }
  assert.equal(isAmazonInventoryResponse(empty), true)
  assert.deepEqual(await loadAmazonInventory(new URLSearchParams(), new AbortController().signal,
    async () => Response.json(empty)), empty)
  assert.equal(isAmazonInventoryResponse({ ...empty, items: [
    { ...listingInventory, quantity: -1 },
  ] }), false)
  assert.equal(isAmazonInventoryResponse({ ...empty, items: [
    { ...listingInventory, totalQuantity: 1 },
  ] }), false)
  await assert.rejects(loadAmazonInventory(new URLSearchParams(), new AbortController().signal,
    async () => Response.json({ ...empty, offset: '0' })), /Invalid cached Amazon inventory/)
  await assert.rejects(loadAmazonInventory(new URLSearchParams(), new AbortController().signal,
    async () => ({ ok: true, json: async () => { throw new SyntaxError('untrusted detail') } })),
  /Amazon API returned invalid JSON/)
})
