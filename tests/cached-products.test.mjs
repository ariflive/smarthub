import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isCachedProductsResponse,
  filterCachedProducts,
  summarizeCachedProducts,
  noonListingStock,
} from '../dist/server/shared/cached-products.js'
import { summarizeAmazonStock, summarizeNoonStore } from '../dist/server/shared/store-dashboard.js'

test('validates cached Amazon listings without treating channel-specific inventory as missing Noon stock', () => {
  const response = {
    source: 'sqlite-cache',
    products: [{
      id: 1,
      marketplace: 'Amazon UAE',
      sellerSku: 'SELLER-SKU-1',
      asin: 'B0FIXTURE01',
      title: 'Cached Amazon listing',
      imageUrl: null,
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
      marketplaceUpdatedAt: null,
    }],
  }

  assert.equal(isCachedProductsResponse(response), true)
  assert.deepEqual(summarizeCachedProducts(response.products), {
    listings: 1, marketplaces: 1, missingQuantity: 0, cachedUnits: null,
  })
  assert.equal(isCachedProductsResponse({
    ...response,
    products: [{ ...response.products[0], sellerSku: '' }],
  }), false)
})

test('keeps the Products filters, search and cross-market newest-first order', () => {
  const earlier = '2026-01-01T00:00:00.000Z'
  const later = '2026-01-02T00:00:00.000Z'
  const noon = { id: 1, marketplace: 'Noon UAE', partnerSku: 'N-1', pskuCode: 'P-1',
    title: 'First', listingStatus: 'live', imageUrl: null, quantity: null, stockFetchedAt: null,
    lastFetchedAt: later, marketplaceUpdatedAt: null, productionConfirmedAt: earlier }
  const amazon = { id: 2, marketplace: 'Amazon UAE', sellerSku: 'A-1', asin: 'ASIN',
    title: 'Second', imageUrl: null, lastFetchedAt: later, marketplaceUpdatedAt: null }
  const excluded = { ...noon, id: 3, partnerSku: 'N-2', productionConfirmedAt: null }
  const unverified = { ...noon, id: 4, partnerSku: 'N-3', productionConfirmedAt: undefined }
  const ksa = { ...noon, id: 5, marketplace: 'Noon KSA', storeCountry: 'sa', productionConfirmedAt: later }
  const products = [noon, amazon, excluded, unverified, ksa]
  assert.deepEqual(filterCachedProducts(products, '', '', true), [amazon, ksa, noon])
  assert.deepEqual(filterCachedProducts(products, 'Noon', 'p-1', true, '', 'oldest'), [noon, ksa])
  const untitled = { ...noon, id: 6, title: ' ' }
  const earlierTitle = { ...ksa, title: 'A listing' }
  assert.deepEqual(filterCachedProducts([untitled, noon, earlierTitle, excluded], '', '', true, '', 'title'),
    [earlierTitle, noon, untitled])
  assert.deepEqual(filterCachedProducts(products, 'Noon UAE', ' p-1 ', true), [noon])
  assert.deepEqual(filterCachedProducts(products, 'Noon', '', true, 'sa'), [ksa])
  assert.deepEqual(filterCachedProducts(products, 'Amazon UAE', 'n-1', true), [])
  assert.deepEqual(filterCachedProducts(products, 'Amazon UAE', 'asin', true), [amazon])
  assert.deepEqual(filterCachedProducts(products, 'Amazon UAE', 'asin', false), [amazon])
  assert.deepEqual(filterCachedProducts(products, '', 'n-2', false), [excluded])
})

test('counts Production listings and confirmed active warehouse quantities per Noon store', () => {
  const time = '2026-01-01T00:00:00.000Z'
  const warehouse = { warehouseCode: 'WH-PRIMARY', selectedForUae: true, warehouseActive: true, confirmedAt: time, quantity: 4, outcome: 'failed' }
  const listing = { marketplace: 'Noon UAE', productionConfirmedAt: time, quantity: 99 }
  const products = [
    { ...listing, warehouseStock: [warehouse, { ...warehouse, warehouseCode: 'WH-OTHER', selectedForUae: false, quantity: 9 }, { ...warehouse, warehouseActive: false }] },
    { ...listing, warehouseStock: [{ ...warehouse, confirmedAt: null }] },
    { ...listing, productionConfirmedAt: null, warehouseStock: [warehouse] },
    { ...listing, marketplace: 'Noon KSA', warehouseStock: [{ ...warehouse, quantity: 0 }] },
  ]
  assert.deepEqual(summarizeNoonStore(products, 'Noon UAE'), {
    listings: 2, coveredListings: 1, stockUnits: 4, catalogueAt: time,
  })
  assert.deepEqual(summarizeNoonStore(products, 'Noon KSA'), {
    listings: 1, coveredListings: 1, stockUnits: 0, catalogueAt: time,
  })
  assert.equal(summarizeNoonStore(products.slice(1), 'Noon UAE').stockUnits, null)
})

test('uses the latest Amazon stock per target without counting AFN listing availability twice', () => {
  const listing = { id: 1, projectCode: 'fixture', sellerSku: 'A', source: 'listing', fnSku: null,
    fulfillmentChannelCode: 'DEFAULT', quantity: 20, fetchedAt: '2026-01-01T00:00:00.000Z' }
  const latest = { ...listing, id: 2, quantity: 0, fetchedAt: '2026-01-02T00:00:00.000Z' }
  const afn = { ...latest, id: 3, fulfillmentChannelCode: 'AMAZON_UAE', quantity: 7 }
  const fba = { ...latest, id: 4, source: 'fba', fnSku: 'FBA-A', fulfillableQuantity: 7 }
  assert.equal(summarizeAmazonStock([latest, afn, fba, listing]), 7)
  assert.equal(summarizeAmazonStock([latest, listing]), 0)
  assert.equal(summarizeAmazonStock([afn]), null)
})

test('UAE card and totals use only the selected warehouse without offer fallback', () => {
  const time = '2026-01-01T00:00:00.000Z'
  const shop = { warehouseCode: 'WH-OTHER', warehouseActive: true, confirmedAt: time, quantity: 8, outcome: 'confirmed' }
  const selected = { ...shop, warehouseCode: 'WH-PRIMARY', selectedForUae: true, quantity: 0 }
  const product = { marketplace: 'Noon UAE', productionConfirmedAt: time, quantity: 99, warehouseStock: [shop, selected] }
  assert.equal(noonListingStock(product).selected, selected)
  assert.equal(noonListingStock({ ...product, warehouseStock: [selected, selected] }).quantity, null)
  assert.equal(summarizeCachedProducts([product]).cachedUnits, 0)
  assert.equal(summarizeNoonStore([product], 'Noon UAE').stockUnits, 0)
  for (const warehouseStock of [[shop], [shop, { ...selected, warehouseActive: false }], []]) {
    const listing = { ...product, warehouseStock }
    assert.equal(noonListingStock(listing).quantity, null)
    assert.equal(summarizeCachedProducts([listing]).cachedUnits, null)
    assert.equal(summarizeNoonStore([listing], 'Noon UAE').coveredListings, 0)
  }
  const ksa = { ...product, marketplace: 'Noon KSA', warehouseStock: [
    { ...shop, warehouseCode: 'ksa-1' }, { ...selected, warehouseCode: 'ksa-2', quantity: 2 },
  ] }
  assert.equal(noonListingStock(ksa).quantity, 10)
})
