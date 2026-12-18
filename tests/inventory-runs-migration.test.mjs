import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { migrateCatalog } from '../dist/server/server/migrations.js'

test('adds nullable check-run links without removing version 7 inventory history', () => {
  const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  try {
    database.exec(`
      CREATE TABLE marketplace_listings (
        marketplace TEXT NOT NULL,
        project_code TEXT NOT NULL,
        country TEXT NOT NULL,
        partner_sku TEXT NOT NULL,
        listing_status TEXT,
        last_fetched_at TEXT NOT NULL,
        PRIMARY KEY (marketplace, project_code, country, partner_sku)
      ) STRICT;
      CREATE TABLE noon_catalog_imports (
        project_code TEXT NOT NULL, export_code TEXT NOT NULL, country TEXT NOT NULL,
        total_rows INTEGER NOT NULL, inserted INTEGER NOT NULL, updated INTEGER NOT NULL,
        duplicates INTEGER NOT NULL, errors INTEGER NOT NULL, imported_at TEXT NOT NULL,
        PRIMARY KEY (project_code, export_code)
      ) STRICT;
      CREATE TABLE noon_inventory (
        marketplace TEXT NOT NULL,
        project_code TEXT NOT NULL,
        country TEXT NOT NULL,
        partner_sku TEXT NOT NULL,
        warehouse_code TEXT NOT NULL,
        warehouse_name TEXT NOT NULL,
        fulfillment_system_code TEXT NOT NULL,
        warehouse_active INTEGER NOT NULL,
        quantity INTEGER,
        stock_updated_at TEXT,
        processing_time TEXT,
        fetched_at TEXT NOT NULL,
        outcome TEXT NOT NULL,
        status_code TEXT,
        PRIMARY KEY (marketplace, project_code, country, partner_sku, warehouse_code, fetched_at),
        FOREIGN KEY (marketplace, project_code, country, partner_sku)
          REFERENCES marketplace_listings (marketplace, project_code, country, partner_sku)
          ON DELETE CASCADE
      ) STRICT;
      INSERT INTO noon_catalog_imports VALUES
        ('project-a', 'old-report', 'ae', 4, 3, 1, 0, 0, '2026-11-25T10:00:00.000Z');
      INSERT INTO marketplace_listings VALUES ('Noon', 'project-a', 'ae', 'SKU-A', NULL, '2026-11-25T10:00:00.000Z');
      INSERT INTO noon_inventory VALUES ('Noon', 'project-a', 'ae', 'SKU-A', 'WH-A', 'Warehouse A',
        'FBPI', 1, 0, NULL, NULL, '2026-11-26T01:00:00.000Z', 'confirmed', 'OK');
      PRAGMA user_version = 7;
    `)

    migrateCatalog(database)

    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 22)
    assert.deepEqual({ ...database.prepare(`
      SELECT partner_sku, warehouse_code, quantity, outcome, run_id FROM noon_inventory
    `).get() }, {
      partner_sku: 'SKU-A', warehouse_code: 'WH-A', quantity: 0, outcome: 'confirmed', run_id: null,
    })
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(database.prepare('SELECT count(*) AS count FROM amazon_listing_details').get().count, 0)
    assert.deepEqual({ ...database.prepare(`
      SELECT report_source, report_scope, unique_partner_skus, rows_with_description,
        rows_with_image_url, cached_listing_count
      FROM noon_catalog_imports WHERE export_code = 'old-report'
    `).get() }, {
      report_source: 'legacy_unknown', report_scope: 'legacy_unknown', unique_partner_skus: 4,
      rows_with_description: null, rows_with_image_url: null, cached_listing_count: null,
    })
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally {
    database.close()
  }
})
