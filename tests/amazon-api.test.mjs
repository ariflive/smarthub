import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../dist/server/server/app.js'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import {
  mapAmazonFbaInventoryItem,
  mapAmazonListingDetails,
  mapAmazonListingItem,
} from '../dist/server/server/amazon/contracts.js'
import { fbaInventory, listing, listingDetails } from './fixtures/amazon-contracts.mjs'

test('read-only Amazon APIs paginate, filter, preserve zeros and NULLs, and return safe errors', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-amazon-api-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  let repositoryClosed = false
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const server = createApp(repository, `127.0.0.1:${port}`, false, { enabled: false })
    .listen(port, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${port}`
  const get = async path => {
    const response = await fetch(new URL(path, base))
    return { status: response.status, body: await response.json() }
  }
  try {
    repository.amazon.saveListing('project-a', mapAmazonListingItem(listing), '2026-04-01T00:00:00.000Z')
    repository.amazon.saveListing('project-a', {
      sellerSku: 'SKU-B', title: 'Beta listing',
      fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 0 }],
    }, '2026-04-02T00:00:00.000Z')
    const mappedDetails = mapAmazonListingDetails(listingDetails, 'SELLER-SKU-1',
      'A2VIGQ35RCS4UG', 'B0AMAZON001')
    repository.amazon.saveListingDetails('project-a', 'SELLER-SKU-1', mappedDetails.details,
      mappedDetails.status, '2026-04-01T01:00:00.000Z')
    const fba = mapAmazonFbaInventoryItem(fbaInventory.payload.inventorySummaries[0])
    repository.amazon.saveFbaInventory('project-a', [fba], '2026-04-03T00:00:00.000Z')
    repository.amazon.saveFbaInventory('project-a', [{ sellerSku: 'SELLER-SKU-1' }], '2026-04-04T00:00:00.000Z')

    const cachedProducts = await get('/api/products')
    const cachedAmazonProduct = cachedProducts.body.products.find(product => product.marketplace === 'Amazon UAE')
    assert.deepEqual({
      sellerSku: cachedAmazonProduct.sellerSku,
      asin: cachedAmazonProduct.asin,
      title: cachedAmazonProduct.title,
    }, {
      sellerSku: 'SELLER-SKU-1',
      asin: 'B0AMAZON001',
      title: 'Fixture Listing Title',
    })
    const amazonStatus = await get('/api/amazon/status')
    assert.equal(amazonStatus.body.marketplace, 'Amazon UAE')
    assert.equal(amazonStatus.body.liveReadsEnabled, false)
    const disabledSync = await fetch(new URL('/api/amazon/sync', base), { method: 'POST' })
    assert.equal(disabledSync.status, 503)
    assert.deepEqual(await disabledSync.json(), { error: 'Amazon live reads are disabled.' })
    assert.equal((await get('/api/amazon/sync-runs')).body.total, 0)

    const listingPage = await get('/api/amazon/listings?limit=1&offset=1')
    assert.equal(listingPage.status, 200)
    assert.deepEqual({ total: listingPage.body.total, limit: listingPage.body.limit,
      offset: listingPage.body.offset, sellerSku: listingPage.body.items[0].sellerSku },
    { total: 2, limit: 1, offset: 1, sellerSku: 'SKU-B' })
    const listingSearch = await get('/api/amazon/listings?search=fixture%20listing')
    assert.equal(listingSearch.body.total, 1)
    assert.equal(listingSearch.body.items[0].asin, 'B0AMAZON001')
    const cachedDetails = await get(`/api/amazon/listing-details/${cachedAmazonProduct.id}`)
    assert.equal(cachedDetails.status, 200)
    assert.equal(cachedDetails.body.details.title, 'Fixture Amazon listing detail title')
    assert.equal((await get('/api/amazon/listing-details/not-an-id')).status, 400)

    const fbaPage = await get('/api/amazon/inventory?source=fba&limit=10&offset=0')
    assert.equal(fbaPage.status, 200)
    assert.equal(fbaPage.body.total, 2)
    assert.equal(fbaPage.body.items[0].totalQuantity, null)
    assert.equal(fbaPage.body.items[0].fulfillableQuantity, null)
    assert.equal(fbaPage.body.items[1].fulfillableQuantity, 4)
    assert.equal(fbaPage.body.items[1].distributorDamagedQuantity, 0)
    assert.equal(fbaPage.body.items[1].fnSku, 'X00FNSKU001')

    const listingInventoryPage = await get('/api/amazon/inventory?source=listing&search=DEFAULT&limit=1&offset=1')
    assert.equal(listingInventoryPage.body.total, 2)
    assert.equal(listingInventoryPage.body.items[0].quantity, 0)
    assert.equal(listingInventoryPage.body.items[0].fulfillmentChannelCode, 'DEFAULT')

    const empty = await get('/api/amazon/inventory?search=does-not-exist')
    assert.equal(empty.status, 200)
    assert.deepEqual({ items: empty.body.items, total: empty.body.total }, { items: [], total: 0 })
    const otherMarketplace = await get('/api/amazon/listings?marketplace=Trendyol')
    assert.deepEqual({ items: otherMarketplace.body.items, total: otherMarketplace.body.total },
      { items: [], total: 0 })

    const invalid = await get('/api/amazon/inventory?source=other')
    assert.equal(invalid.status, 400)
    assert.deepEqual(invalid.body, { error: 'Invalid Amazon inventory pagination or filter.' })
    assert.equal((await get('/api/amazon/listings?limit=101')).status, 400)

    repository.close()
    repositoryClosed = true
    const unavailable = await get('/api/amazon/listings')
    assert.equal(unavailable.status, 503)
    assert.deepEqual(unavailable.body, {
      error: 'Could not read cached Amazon listings. Retry or restart SmartHub.',
    })
  } finally {
    await new Promise(resolve => server.close(resolve))
    if (!repositoryClosed) repository.close()
  }
})
