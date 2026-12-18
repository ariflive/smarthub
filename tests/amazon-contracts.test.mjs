import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  mapAmazonCatalogItem,
  mapAmazonFbaInventoryItem,
  mapAmazonFbaInventoryPage,
  mapAmazonListingDetails,
  mapAmazonListingItem,
  mapAmazonListingsPage,
} from '../dist/server/server/amazon/contracts.js'
import { catalog, fbaInventory, listing, listingDetails } from './fixtures/amazon-contracts.mjs'

test('maps seller listing identifiers, localized summary, main image, and channel quantities', () => {
  assert.deepEqual(mapAmazonListingItem(listing), {
    sellerSku: 'SELLER-SKU-1', asin: 'B0AMAZON001', title: 'Fixture Listing Title',
    imageUrl: 'https://images.example/main.jpg',
    fulfillmentAvailability: [
      { fulfillmentChannelCode: 'DEFAULT', quantity: 0 },
      { fulfillmentChannelCode: 'AMAZON_EU', quantity: 7 },
    ],
  })
})

test('maps documented listing details and filters attribute values to Amazon UAE', () => {
  const result = mapAmazonListingDetails(listingDetails, 'SELLER-SKU-1', 'A2VIGQ35RCS4UG', 'B0AMAZON001')
  assert.equal(result.status, 'complete')
  assert.deepEqual(result.details, {
    sellerSku: 'SELLER-SKU-1',
    asin: 'B0AMAZON001',
    title: 'Fixture Amazon listing detail title',
    productType: 'ELECTRONICS',
    conditionType: 'new_new',
    status: ['BUYABLE'],
    createdDate: '2025-01-01T00:00:00Z',
    lastUpdatedDate: '2026-05-01T00:00:00Z',
    mainImageUrl: 'https://images.example/details-main.jpg',
    attributes: {
      product_description: [
        { value: 'Verified fixture description.', language_tag: 'en_AE', marketplace_id: 'A2VIGQ35RCS4UG' },
      ],
      bullet_point: [
        { value: 'Fixture bullet point.', language_tag: 'en_AE', marketplace_id: 'A2VIGQ35RCS4UG' },
      ],
      external_product_identifier: [
        { value: '6290000000000', marketplace_id: 'A2VIGQ35RCS4UG' },
      ],
    },
    issues: [{ code: '18027', message: 'Fixture issue', marketplaceIds: ['A2VIGQ35RCS4UG'] }],
    relationships: [{ marketplaceId: 'A2VIGQ35RCS4UG', type: 'VARIATION' }],
    productTypes: [{ marketplaceId: 'A2VIGQ35RCS4UG', productType: 'ELECTRONICS' }],
  })
})

test('accepts partial and unavailable detail datasets but rejects mismatched and malformed identities', () => {
  assert.deepEqual(mapAmazonListingDetails({
    sku: 'SKU', summaries: [{ marketplaceId: 'A2VIGQ35RCS4UG', itemName: 'Only summary' }],
  }, 'SKU', 'A2VIGQ35RCS4UG'), {
    details: {
      sellerSku: 'SKU',
      title: 'Only summary',
    },
    status: 'partial',
  })
  assert.deepEqual(mapAmazonListingDetails({ sku: 'SKU' }, 'SKU', 'A2VIGQ35RCS4UG'), {
    details: null, status: 'unavailable',
  })
  assert.throws(() => mapAmazonListingDetails({ ...listingDetails, sku: 'OTHER' },
    'SELLER-SKU-1', 'A2VIGQ35RCS4UG'), /requested seller SKU/)
  assert.throws(() => mapAmazonListingDetails(listingDetails,
    'SELLER-SKU-1', 'A2VIGQ35RCS4UG', 'B0DIFFERENT'), /cached ASIN/)
  assert.throws(() => mapAmazonListingDetails({ sku: 'SKU', attributes: [] },
    'SKU', 'A2VIGQ35RCS4UG'), /invalid listing attributes/)
  assert.throws(() => mapAmazonListingDetails({
    sku: 'SKU', attributes: { description: [{ value: 'x'.repeat(1_000_001) }] },
  }, 'SKU', 'A2VIGQ35RCS4UG'), /supported cache size/)
})

test('maps catalog title and MAIN image for the requested marketplace', () => {
  assert.deepEqual(mapAmazonCatalogItem(catalog, 'A2VIGQ35RCS4UG'), {
    asin: 'B0AMAZON001', title: 'Fixture Catalog Title',
    mainImageUrl: 'https://images.example/catalog-main.jpg',
  })
})

test('maps FBA identifiers and all documented inventory quantity categories including zero', () => {
  assert.deepEqual(mapAmazonFbaInventoryItem(fbaInventory.payload.inventorySummaries[0]), {
    sellerSku: 'SELLER-SKU-1', asin: 'B0AMAZON001', fnSku: 'X00FNSKU001',
    productName: 'Fixture FBA Title', totalQuantity: 18,
    inventoryDetails: {
      fulfillableQuantity: 4, inboundWorkingQuantity: 1, inboundShippedQuantity: 2,
      inboundReceivingQuantity: 3, totalReservedQuantity: 5,
      pendingCustomerOrderQuantity: 2, pendingTransshipmentQuantity: 1,
      fcProcessingQuantity: 2, totalResearchingQuantity: 1,
      totalUnfulfillableQuantity: 2, customerDamagedQuantity: 1,
      warehouseDamagedQuantity: 1, distributorDamagedQuantity: 0,
      carrierDamagedQuantity: 0, defectiveQuantity: 0, expiredQuantity: 0,
    },
  })
})

test('leaves unavailable optional data missing and rejects malformed or negative quantities', () => {
  assert.deepEqual(mapAmazonListingItem({ sku: 'SKU', fulfillmentAvailability: [
    { fulfillmentChannelCode: 'DEFAULT' },
  ] }), {
    sellerSku: 'SKU',
    fulfillmentAvailability: [
      { fulfillmentChannelCode: 'DEFAULT' },
    ],
  })
  assert.throws(() => mapAmazonListingItem({ sku: 'SKU', fulfillmentAvailability: [
    { fulfillmentChannelCode: 'DEFAULT', quantity: -1 },
  ] }), /invalid inventory quantity/)
  assert.throws(() => mapAmazonFbaInventoryItem({
    sellerSku: 'SKU', totalQuantity: '3', inventoryDetails: {},
  }), /invalid inventory quantity/)
  assert.throws(() => mapAmazonFbaInventoryItem({
    sellerSku: 'SKU', inventoryDetails: { reservedQuantity: 'malformed' },
  }), /invalid reservedQuantity value/)
  assert.deepEqual(mapAmazonCatalogItem({}, 'A2VIGQ35RCS4UG'), {})
})

test('preserves next and previous page tokens and maps optional page item arrays', () => {
  assert.deepEqual(mapAmazonListingsPage({ items: [listing], pagination: {
    nextToken: 'listings-next', previousToken: 'listings-previous',
  } }), {
    items: [mapAmazonListingItem(listing)], nextToken: 'listings-next', previousToken: 'listings-previous',
  })
  assert.deepEqual(mapAmazonFbaInventoryPage(fbaInventory), {
    items: [mapAmazonFbaInventoryItem(fbaInventory.payload.inventorySummaries[0])],
    nextToken: 'fba-next-page', previousToken: undefined,
  })
  assert.deepEqual(mapAmazonListingsPage({ pagination: { nextToken: '' } }), {
    items: undefined, nextToken: undefined, previousToken: undefined,
  })
})
