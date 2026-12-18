import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { migrateCatalog } from '../dist/server/server/migrations.js'
import { openAmazonRepository } from '../dist/server/server/amazon/repository.js'
import { mapAmazonFbaInventoryItem } from '../dist/server/server/amazon/contracts.js'
import { fbaInventory } from './fixtures/amazon-contracts.mjs'

test('migration adds product_name to amazon_inventory_snapshots and FBA save succeeds', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-migration-product-name-'))
  const filename = join(directory, 'smarthub.sqlite')

  // Pre-create a version-14 database: amazon_inventory_snapshots WITHOUT product_name.
  // This mirrors the Production database that fails on startup.
  const seed = new DatabaseSync(filename, { enableForeignKeyConstraints: true })
  try {
    seed.exec(`
      CREATE TABLE marketplace_listings (
        marketplace TEXT NOT NULL,
        project_code TEXT NOT NULL,
        country TEXT NOT NULL,
        partner_sku TEXT NOT NULL,
        asin TEXT,
        title TEXT,
        image_url TEXT,
        last_fetched_at TEXT,
        PRIMARY KEY (marketplace, project_code, country, partner_sku)
      ) STRICT;
      CREATE TABLE amazon_sync_runs (
        id TEXT PRIMARY KEY,
        marketplace TEXT NOT NULL CHECK (marketplace = 'Amazon'),
        project_code TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        listing_count INTEGER NOT NULL DEFAULT 0 CHECK (listing_count >= 0),
        catalog_count INTEGER NOT NULL DEFAULT 0 CHECK (catalog_count >= 0),
        fba_count INTEGER NOT NULL DEFAULT 0 CHECK (fba_count >= 0),
        fba_skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (fba_skipped_count >= 0),
        CHECK ((status = 'running' AND ended_at IS NULL) OR
          (status IN ('completed', 'partial', 'failed') AND ended_at IS NOT NULL))
      ) STRICT;
      CREATE TABLE amazon_inventory_snapshots (
        id INTEGER PRIMARY KEY,
        marketplace TEXT NOT NULL CHECK (marketplace = 'Amazon'),
        project_code TEXT NOT NULL,
        country TEXT NOT NULL CHECK (country = 'ae'),
        partner_sku TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('listing', 'fba')),
        asin TEXT,
        fn_sku TEXT,
        fulfillment_channel_code TEXT,
        quantity INTEGER CHECK (quantity IS NULL OR quantity >= 0),
        total_quantity INTEGER CHECK (total_quantity IS NULL OR total_quantity >= 0),
        fulfillable_quantity INTEGER CHECK (fulfillable_quantity IS NULL OR fulfillable_quantity >= 0),
        inbound_working_quantity INTEGER CHECK (inbound_working_quantity IS NULL OR inbound_working_quantity >= 0),
        inbound_shipped_quantity INTEGER CHECK (inbound_shipped_quantity IS NULL OR inbound_shipped_quantity >= 0),
        inbound_receiving_quantity INTEGER CHECK (inbound_receiving_quantity IS NULL OR inbound_receiving_quantity >= 0),
        total_reserved_quantity INTEGER CHECK (total_reserved_quantity IS NULL OR total_reserved_quantity >= 0),
        pending_customer_order_quantity INTEGER CHECK (pending_customer_order_quantity IS NULL OR pending_customer_order_quantity >= 0),
        pending_transshipment_quantity INTEGER CHECK (pending_transshipment_quantity IS NULL OR pending_transshipment_quantity >= 0),
        fc_processing_quantity INTEGER CHECK (fc_processing_quantity IS NULL OR fc_processing_quantity >= 0),
        total_researching_quantity INTEGER CHECK (total_researching_quantity IS NULL OR total_researching_quantity >= 0),
        total_unfulfillable_quantity INTEGER CHECK (total_unfulfillable_quantity IS NULL OR total_unfulfillable_quantity >= 0),
        customer_damaged_quantity INTEGER CHECK (customer_damaged_quantity IS NULL OR customer_damaged_quantity >= 0),
        warehouse_damaged_quantity INTEGER CHECK (warehouse_damaged_quantity IS NULL OR warehouse_damaged_quantity >= 0),
        distributor_damaged_quantity INTEGER CHECK (distributor_damaged_quantity IS NULL OR distributor_damaged_quantity >= 0),
        carrier_damaged_quantity INTEGER CHECK (carrier_damaged_quantity IS NULL OR carrier_damaged_quantity >= 0),
        defective_quantity INTEGER CHECK (defective_quantity IS NULL OR defective_quantity >= 0),
        expired_quantity INTEGER CHECK (expired_quantity IS NULL OR expired_quantity >= 0),
        fetched_at TEXT NOT NULL,
        run_id TEXT,
        CHECK ((source = 'listing' AND fulfillment_channel_code IS NOT NULL) OR source = 'fba'),
        FOREIGN KEY (marketplace, project_code, country, partner_sku)
          REFERENCES marketplace_listings (marketplace, project_code, country, partner_sku)
          ON DELETE CASCADE,
        FOREIGN KEY (run_id) REFERENCES amazon_sync_runs (id) ON DELETE SET NULL
      ) STRICT;
      INSERT INTO marketplace_listings VALUES ('Amazon', 'project-a', 'ae', 'SELLER-SKU-1',
        'B0AMAZON001', 'Fixture Title', NULL, '2026-01-01T00:00:00.000Z');
      PRAGMA user_version = 14;
    `)
    assert.equal(seed.prepare('PRAGMA user_version').get().user_version, 14)
    assert.ok(!seed.prepare(`PRAGMA table_info(amazon_inventory_snapshots)`).all()
      .some(col => col.name === 'product_name'), 'product_name column should NOT exist before migration')
  } finally {
    seed.close()
  }

  // Run the migration directly on the same file.
  const database = new DatabaseSync(filename, { enableForeignKeyConstraints: true })
  try {
    migrateCatalog(database)
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 15)
    assert.ok(database.prepare(`PRAGMA table_info(amazon_inventory_snapshots)`).all()
      .some(col => col.name === 'product_name'), 'product_name column should exist after migration')
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')

    // The previously failing path: saveFbaInventory with product_name.
    const repository = openAmazonRepository(database)
    const item = mapAmazonFbaInventoryItem(fbaInventory.payload.inventorySummaries[0])
    const result = repository.saveFbaInventory('project-a', [item],
      '2026-02-01T00:00:00.000Z')
    assert.deepEqual(result, { saved: 1, skipped: 0 })
    const stored = database.prepare(`SELECT product_name, total_quantity, fn_sku
      FROM amazon_inventory_snapshots WHERE source = 'fba'`).get()
    assert.equal(stored.product_name, 'Fixture FBA Title')
    assert.equal(stored.total_quantity, 18)
    assert.equal(stored.fn_sku, 'X00FNSKU001')
    assert.equal(database.prepare("SELECT count(*) AS count FROM marketplace_listings WHERE marketplace = 'Amazon'").get().count, 1)
  } finally {
    database.close()
  }
})
