import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import {
  mapAmazonFbaInventoryItem,
  mapAmazonListingDetails,
  mapAmazonListingItem,
} from '../dist/server/server/amazon/contracts.js'
import { fbaInventory, listing, listingDetails } from './fixtures/amazon-contracts.mjs'

test('persists Amazon listing identity and per-channel snapshots without changing Noon listings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-amazon-persistence-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'), { enableForeignKeyConstraints: true })
  try {
    database.prepare(`INSERT INTO marketplace_listings
      (marketplace, project_code, country, partner_sku, title, last_fetched_at)
      VALUES ('Noon', 'project-a', 'ae', 'NOON-SKU', 'Noon title', '2026-01-01T00:00:00.000Z')`).run()
    assert.deepEqual(repository.amazon.saveListing('project-a', mapAmazonListingItem(listing),
      '2026-02-01T00:00:00.000Z'), { listingSaved: true, snapshotsSaved: 2 })

    const storedListing = database.prepare(`SELECT asin, title, image_url FROM marketplace_listings
      WHERE marketplace = 'Amazon' AND partner_sku = 'SELLER-SKU-1'`).get()
    assert.deepEqual({ ...storedListing }, {
      asin: 'B0AMAZON001', title: 'Fixture Listing Title', image_url: 'https://images.example/main.jpg',
    })
    const channelRows = database.prepare(`SELECT fulfillment_channel_code, quantity, source
      FROM amazon_inventory_snapshots WHERE source = 'listing' ORDER BY fulfillment_channel_code`).all()
    assert.deepEqual(channelRows.map(row => ({ ...row })), [
      { fulfillment_channel_code: 'AMAZON_EU', quantity: 7, source: 'listing' },
      { fulfillment_channel_code: 'DEFAULT', quantity: 0, source: 'listing' },
    ])
    assert.equal(database.prepare("SELECT count(*) AS count FROM marketplace_listings WHERE marketplace = 'Noon'").get().count, 1)
    assert.throws(() => repository.amazon.saveListing('project-a', {}, '2026-02-02T00:00:00.000Z'), /seller SKU/)

    const mappedDetails = mapAmazonListingDetails(listingDetails, 'SELLER-SKU-1',
      'A2VIGQ35RCS4UG', 'B0AMAZON001')
    repository.amazon.saveListingDetails('project-a', 'SELLER-SKU-1', mappedDetails.details,
      mappedDetails.status, '2026-02-01T01:00:00.000Z')
    const listingId = repository.amazon.readListings().items[0].id
    const initialDetails = repository.amazon.readListingDetails(listingId)
    assert.equal(initialDetails.status, 'complete')
    repository.amazon.saveListingDetails('project-a', 'SELLER-SKU-1', {
      sellerSku: 'SELLER-SKU-1',
      title: 'Updated title from partial response',
      attributes: { bullet_point: [{ value: 'New bullet.' }] },
    }, 'partial', '2026-02-01T01:30:00.000Z')
    const storedDetails = repository.amazon.readListingDetails(listingId)
    assert.equal(storedDetails.status, 'partial')
    assert.equal(storedDetails.details.title, 'Updated title from partial response')
    assert.equal(storedDetails.details.attributes.product_description[0].value, 'Verified fixture description.')
    assert.equal(storedDetails.details.attributes.bullet_point[0].value, 'New bullet.')
    assert.equal(repository.amazon.needsListingDetails('project-a', 'SELLER-SKU-1',
      Date.parse('2026-02-01T02:00:00.000Z')), false)
    repository.amazon.recordListingDetailsFailure('project-a', 'SELLER-SKU-1',
      '2026-02-01T01:45:00.000Z', 'listing_details_upstream_timeout')
    const afterFailure = repository.amazon.readListingDetails(listingId)
    assert.equal(afterFailure.status, 'failed')
    assert.equal(afterFailure.details.title, storedDetails.details.title)
    assert.equal(afterFailure.lastFetchedAt, storedDetails.lastFetchedAt)
    assert.equal(afterFailure.lastErrorCode, 'listing_details_upstream_timeout')
    assert.equal(repository.amazon.needsListingDetails('project-a', 'SELLER-SKU-1',
      Date.parse('2026-02-01T02:15:00.000Z')), false)
    assert.equal(repository.amazon.needsListingDetails('project-a', 'SELLER-SKU-1',
      Date.parse('2026-02-01T02:46:00.000Z')), true)
  } finally {
    database.close()
    repository.close()
  }
})
test('stores FBA categories independently, retains confirmed zero and leaves absent values NULL', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-amazon-fba-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'), { enableForeignKeyConstraints: true })
  try {
    repository.amazon.saveListing('project-b', { sellerSku: 'SELLER-SKU-1' }, '2026-03-01T00:00:00.000Z')
    const item = mapAmazonFbaInventoryItem(fbaInventory.payload.inventorySummaries[0])
    assert.deepEqual(repository.amazon.saveFbaInventory('project-b', [item, { asin: 'missing-sku' },
      { sellerSku: 'UNIMPORTED-SKU' }], '2026-03-02T00:00:00.000Z'), { saved: 1, skipped: 2 })
    const stored = database.prepare(`SELECT source, fulfillment_channel_code, asin, fn_sku, product_name,
      total_quantity, fulfillable_quantity, inbound_working_quantity, inbound_shipped_quantity,
      inbound_receiving_quantity, total_reserved_quantity, pending_customer_order_quantity,
      pending_transshipment_quantity, fc_processing_quantity, total_researching_quantity,
      total_unfulfillable_quantity, customer_damaged_quantity, warehouse_damaged_quantity,
      distributor_damaged_quantity, carrier_damaged_quantity, defective_quantity, expired_quantity
      FROM amazon_inventory_snapshots WHERE source = 'fba'`).get()
    assert.deepEqual({ ...stored }, {
      source: 'fba', fulfillment_channel_code: null, asin: 'B0AMAZON001', fn_sku: 'X00FNSKU001',
      product_name: 'Fixture FBA Title', total_quantity: 18, fulfillable_quantity: 4,
      inbound_working_quantity: 1, inbound_shipped_quantity: 2, inbound_receiving_quantity: 3,
      total_reserved_quantity: 5, pending_customer_order_quantity: 2,
      pending_transshipment_quantity: 1, fc_processing_quantity: 2,
      total_researching_quantity: 1, total_unfulfillable_quantity: 2,
      customer_damaged_quantity: 1, warehouse_damaged_quantity: 1,
      distributor_damaged_quantity: 0, carrier_damaged_quantity: 0,
      defective_quantity: 0, expired_quantity: 0,
    })

    repository.amazon.saveFbaInventory('project-b', [{ sellerSku: 'SELLER-SKU-1' }],
      '2026-03-03T00:00:00.000Z')
    const unknown = database.prepare(`SELECT total_quantity, fulfillable_quantity, total_reserved_quantity
      FROM amazon_inventory_snapshots WHERE source = 'fba' ORDER BY id DESC LIMIT 1`).get()
    assert.deepEqual({ ...unknown }, {
      total_quantity: null, fulfillable_quantity: null, total_reserved_quantity: null,
    })
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally {
    database.close()
    repository.close()
  }
})
