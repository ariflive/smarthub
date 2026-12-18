import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { summarizeCachedProducts } from '../dist/server/shared/cached-products.js'
import { mockCatalog } from './fixtures/mock-catalog.mjs'

const report = text => parseCatalogReport(Buffer.from(text))
const first = '2026-11-26T00:00:00.000Z'
const second = '2026-11-26T01:00:00.000Z'

test('imports all rows and records each manual report import with source, timestamp, and coverage', () => {
  process.env.SMARTHUB_DATA_DIR = mkdtempSync(join(tmpdir(), 'smarthub-import-test-'))
  const store = openCatalogRepository()
  try {
    const rows = Array.from({ length: 157 }, (_, i) => `000${i},P${i},live`)
    const parsed = report(['partner_sku,psku_code,noon_status', ...rows].join('\n'))
    assert.equal(parsed.products.length, 10)
    const imported = store.noonImports.importReport('test', 'ae', parsed, first)
    assert.equal(imported.totalRowsProcessed, 157)
    assert.equal(imported.newRecordsInserted, 157)
    assert.equal(imported.databaseRecordCount, 157)
    assert.equal(imported.reportSource, 'seller_lab_partner_catalog')
    assert.equal(imported.reportScope, 'unknown_or_filtered')
    assert.equal(imported.uniquePartnerSkus, 157)
    const refreshed = store.noonImports.importReport('test', 'ae', parsed, second)
    assert.equal(refreshed.newRecordsInserted, 0)
    assert.equal(refreshed.existingRecordsUpdated, 157)
    assert.equal(refreshed.databaseRecordCount, 157)
    assert.equal(refreshed.lastSuccessfulImportTime, second)
  } finally {
    store.close()
  }
})

test('merges duplicates, preserves optional metadata, and rolls back rows and history on failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-import-rollback-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const store = openCatalogRepository()
  const sql = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  try {
    const initial = report('partner_sku,title,description,image_url\n001,Original,Description,https://images.example.com/a\n002,,,')
    store.noonImports.importReport('test', 'ae', initial, first)
    const filtered = report('partner_sku,psku_code,title\n001,P1,\n001,,\n,,')
    const summary = store.noonImports.importReport('test', 'ae', filtered, second)
    assert.equal(summary.existingRecordsUpdated, 1)
    assert.equal(summary.duplicateRecordsMerged, 1)
    assert.equal(summary.importErrors, 1)
    assert.equal(summary.rowsWithDescription, 0)
    assert.equal(summary.rowsWithImageUrl, 0)
    assert.equal(summary.reportScope, 'unknown_or_filtered')
    assert.equal(summary.databaseRecordCount, 2)
    const rows = sql.prepare('SELECT partner_sku, title, description, psku_code, image_url FROM marketplace_listings ORDER BY partner_sku').all()
    assert.equal(rows[0].partner_sku, '001')
    assert.equal(rows[0].title, 'Original')
    assert.equal(rows[0].description, 'Description')
    assert.equal(rows[0].psku_code, 'P1')
    assert.equal(rows[0].image_url, 'https://images.example.com/a')
    assert.equal(rows[1].title, null)

    sql.exec("CREATE TRIGGER reject_test BEFORE INSERT ON marketplace_listings WHEN new.partner_sku = 'FAIL' BEGIN SELECT RAISE(ABORT, 'test failure'); END")
    assert.throws(() => store.noonImports.importReport(
      'test', 'ae', report('partner_sku,title\n003,Inserted before failure\nFAIL,Rejected'), second,
    ), /rolled back/)
    assert.equal(sql.prepare('SELECT count(*) AS count FROM marketplace_listings').get().count, 2)
    assert.equal(sql.prepare('SELECT count(*) AS count FROM noon_catalog_imports').get().count, 2)
    assert.equal(store.readCachedProducts().products.length, 2)
  } finally {
    sql.close()
    store.close()
  }
})

test('reads each Noon store separately and keeps cached UAE offer stock scoped to its seller project', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-cached-products-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const store = openCatalogRepository()
  const sql = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  try {
    assert.equal(sql.prepare("SELECT name FROM sqlite_schema WHERE name = 'mock_products'").get(), undefined)
    sql.exec('CREATE TABLE mock_products (sku TEXT PRIMARY KEY, quantity INTEGER)')
    const seed = sql.prepare('INSERT INTO mock_products VALUES (?, ?)')
    for (const product of mockCatalog.products) seed.run(product.sku, product.quantity)
    assert.deepEqual(store.readCachedProducts(), { source: 'sqlite-cache', products: [] })
    store.noonImports.importReport('test', 'ae', report('partner_sku,psku_code,noon_sku\n001,P1,N70211556V-1\n002,P2,'), first)
    store.noonImports.importReport('test', 'sa', report('partner_sku\n003'), first)
    const sample = { partnerSku: '001', noonProductId: 'fixture', title: 'Offer fixture',
      listingStatus: true, stockQuantity: 0, lastFetchedAt: second }
    store.saveNoonSample('test', sample)
    store.saveNoonSample('other-project', { ...sample, partnerSku: '002', stockQuantity: 5 })
    const cached = store.readCachedProducts()
    assert.equal(cached.source, 'sqlite-cache')
    assert.deepEqual(cached.products.map(product => [product.partnerSku, product.storeCountry]), [
      ['001', 'ae'], ['002', 'ae'], ['003', 'sa'],
    ])
    assert.equal(cached.products[0].projectCode, 'test')
    assert.equal(cached.products[0].noonSku, 'N70211556V-1')
    assert.equal(cached.products[0].quantity, 0)
    assert.equal(cached.products[0].stockFetchedAt, second)
    assert.equal(cached.products[0].lastFetchedAt, first)
    assert.equal(cached.products[1].quantity, null)
    assert.equal(cached.products[1].title, null)
    assert.equal(cached.products[1].imageUrl, null)
    assert.deepEqual(summarizeCachedProducts(cached.products), {
      listings: 3, marketplaces: 1, missingQuantity: 3, cachedUnits: null,
    })
    assert.equal(summarizeCachedProducts(cached.products.slice(1)).cachedUnits, null)
    assert.equal(sql.prepare('SELECT count(*) AS count FROM mock_products').get().count, mockCatalog.products.length)
  } finally {
    sql.close()
    store.close()
  }
})
