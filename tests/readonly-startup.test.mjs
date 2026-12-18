import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createReadOnlyApp } from '../dist/server/server/readonly-app.js'
import { openReadOnlyCatalogRepository } from '../dist/server/server/readonly-catalog.js'

const databaseName = 'smarthub.sqlite'
const sidecars = ['-wal', '-shm', '-journal']

function fixture(journalMode = 'DELETE', version = 15, keepOpen = false) {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-readonly-fixture-'))
  const filename = join(directory, databaseName)
  const database = new DatabaseSync(filename)
  const actualJournalMode = database.prepare(`PRAGMA journal_mode = ${journalMode}`).get().journal_mode
  database.exec(`
    CREATE TABLE marketplace_listings (
      marketplace TEXT NOT NULL, project_code TEXT NOT NULL, country TEXT NOT NULL,
      partner_sku TEXT NOT NULL, psku_code TEXT, asin TEXT, title TEXT, listing_status TEXT,
      image_url TEXT, last_fetched_at TEXT NOT NULL
    );
    CREATE TABLE noon_product_samples (
      project_code TEXT NOT NULL, partner_sku TEXT NOT NULL, stock_quantity INTEGER,
      last_fetched_at TEXT NOT NULL
    );
    CREATE TABLE noon_inventory (
      marketplace TEXT NOT NULL, project_code TEXT NOT NULL, country TEXT NOT NULL,
      partner_sku TEXT NOT NULL, warehouse_code TEXT NOT NULL, warehouse_name TEXT NOT NULL,
      fulfillment_system_code TEXT NOT NULL, warehouse_active INTEGER NOT NULL,
      quantity INTEGER, outcome TEXT NOT NULL, fetched_at TEXT NOT NULL, stock_updated_at TEXT
    );
    CREATE TABLE noon_inventory_runs (
      id TEXT PRIMARY KEY, marketplace TEXT NOT NULL, project_code TEXT NOT NULL,
      status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
      checked_sku_count INTEGER NOT NULL, confirmed_count INTEGER NOT NULL,
      unavailable_count INTEGER NOT NULL, failed_count INTEGER NOT NULL,
      ambiguous_count INTEGER NOT NULL, error_code TEXT, error_detail TEXT
    );
    CREATE TABLE amazon_inventory_snapshots (
      id INTEGER PRIMARY KEY, marketplace TEXT NOT NULL, project_code TEXT NOT NULL,
      country TEXT NOT NULL, partner_sku TEXT NOT NULL, source TEXT NOT NULL, asin TEXT,
      fn_sku TEXT, product_name TEXT, fulfillment_channel_code TEXT, quantity INTEGER,
      total_quantity INTEGER, fulfillable_quantity INTEGER, inbound_working_quantity INTEGER,
      inbound_shipped_quantity INTEGER, inbound_receiving_quantity INTEGER,
      total_reserved_quantity INTEGER, pending_customer_order_quantity INTEGER,
      pending_transshipment_quantity INTEGER, fc_processing_quantity INTEGER,
      total_researching_quantity INTEGER, total_unfulfillable_quantity INTEGER,
      customer_damaged_quantity INTEGER, warehouse_damaged_quantity INTEGER,
      distributor_damaged_quantity INTEGER, carrier_damaged_quantity INTEGER,
      defective_quantity INTEGER, expired_quantity INTEGER, fetched_at TEXT NOT NULL,
      run_id TEXT
    );
    CREATE TABLE amazon_sync_runs (
      id TEXT PRIMARY KEY, marketplace TEXT NOT NULL, project_code TEXT NOT NULL,
      status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
      listing_count INTEGER NOT NULL, catalog_count INTEGER NOT NULL,
      listing_details_count INTEGER NOT NULL, fba_count INTEGER NOT NULL, fba_skipped_count INTEGER NOT NULL
    );
    CREATE TABLE amazon_listing_details (
      marketplace TEXT NOT NULL, project_code TEXT NOT NULL, country TEXT NOT NULL,
      partner_sku TEXT NOT NULL, details_json TEXT, status TEXT NOT NULL,
      last_attempted_at TEXT NOT NULL, last_fetched_at TEXT, error_code TEXT
    );
    CREATE TABLE amazon_sync_run_errors (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, phase TEXT NOT NULL,
      code TEXT NOT NULL, detail TEXT NOT NULL, status_code INTEGER
    );
    PRAGMA user_version = ${version};
  `)
  database.prepare(`INSERT INTO marketplace_listings
    (marketplace, project_code, country, partner_sku, psku_code, title, listing_status, last_fetched_at)
    VALUES ('Noon', 'fixture-project', 'ae', 'SKU-READONLY', 'PSKU-1', 'Fixture cached product',
      'Active', '2026-01-01T00:00:00.000Z')`).run()
  database.prepare(`INSERT INTO noon_product_samples
    (project_code, partner_sku, stock_quantity, last_fetched_at)
    VALUES ('fixture-project', 'SKU-READONLY', 7, '2026-01-02T00:00:00.000Z')`).run()
  database.prepare(`INSERT INTO noon_inventory
    (marketplace, project_code, country, partner_sku, warehouse_code, warehouse_name,
     fulfillment_system_code, warehouse_active, quantity, outcome, fetched_at)
    VALUES ('Noon', 'fixture-project', 'ae', 'SKU-READONLY', 'WH-1', 'Fixture Warehouse',
      'SELLER', 1, 7, 'confirmed', '2026-01-03T00:00:00.000Z')`).run()
  database.prepare(`INSERT INTO noon_inventory_runs
    (id, marketplace, project_code, status, started_at, ended_at, checked_sku_count,
     confirmed_count, unavailable_count, failed_count, ambiguous_count)
    VALUES ('run-1', 'Noon', 'fixture-project', 'completed', '2026-01-03T00:00:00.000Z',
      '2026-01-03T00:01:00.000Z', 1, 1, 0, 0, 0)`).run()
  database.prepare(`INSERT INTO marketplace_listings
    (marketplace, project_code, country, partner_sku, asin, title, image_url, last_fetched_at)
    VALUES ('Amazon', 'fixture-project', 'ae', 'AMAZON-SKU', 'B0FIXTURE01', 'Fixture Amazon product',
      'https://images.example.test/product.jpg', '2026-01-04T00:00:00.000Z')`).run()
  database.prepare(`INSERT INTO amazon_listing_details
    (marketplace, project_code, country, partner_sku, details_json, status,
     last_attempted_at, last_fetched_at)
    VALUES ('Amazon', 'fixture-project', 'ae', 'AMAZON-SKU', ?, 'complete',
      '2026-01-06T00:00:00.000Z', '2026-01-06T00:00:00.000Z')`).run(JSON.stringify({
    sellerSku: 'AMAZON-SKU', asin: 'B0FIXTURE01', title: 'Cached Amazon detail title',
    attributes: { product_description: [{ value: 'Cached detail fixture.' }] },
  }))
  database.prepare(`INSERT INTO amazon_inventory_snapshots
    (id, marketplace, project_code, country, partner_sku, source, asin, fn_sku,
     product_name, total_quantity, fulfillable_quantity, fetched_at, run_id)
    VALUES (1, 'Amazon', 'fixture-project', 'ae', 'AMAZON-SKU', 'fba', 'B0FIXTURE01',
      'X00FIXTURE1', 'Fixture FBA product', 8, 4, '2026-01-05T00:00:00.000Z', 'amazon-run-1')`).run()
  database.prepare(`INSERT INTO amazon_sync_runs
    (id, marketplace, project_code, status, started_at, ended_at, listing_count,
     catalog_count, listing_details_count, fba_count, fba_skipped_count)
    VALUES ('amazon-run-1', 'Amazon', 'fixture-project', 'partial',
      '2026-01-05T00:00:00.000Z', '2026-01-05T00:01:00.000Z', 1, 1, 1, 1, 0)`).run()
  database.prepare(`INSERT INTO amazon_sync_run_errors
    (run_id, phase, code, detail, status_code)
    VALUES ('amazon-run-1', 'fba', 'upstream_http_error', 'Amazon FBA inventory returned HTTP 503.', 503)`).run()
  if (!keepOpen) database.close()
      return { directory, filename, database: keepOpen ? database : undefined, journalMode: actualJournalMode }
}

function setDatabaseDirectory(directory) {
  process.env.SMARTHUB_DATA_DIR = directory
}

function fileState(filename) {
  return Object.fromEntries([databaseName, ...sidecars.map(suffix => `${databaseName}${suffix}`)].map(name => {
    const path = join(dirname(filename), name)
    try {
      const stat = lstatSync(path)
      return [name, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      }]
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [name, null]
      throw error
    }
  }))
}

function readDatabaseMetadata(filename) {
  const uri = pathToFileURL(filename)
  uri.searchParams.set('immutable', '1')
  const database = new DatabaseSync(uri.href, { readOnly: true })
  try {
    const header = readFileSync(filename)
    return {
      journalMode: header[18] === 2 && header[19] === 2 ? 'wal' : 'delete',
      userVersion: database.prepare('PRAGMA user_version').get().user_version,
      products: database.prepare(`SELECT partner_sku, title FROM marketplace_listings
        WHERE marketplace = 'Noon' AND country = 'ae' ORDER BY partner_sku`).all(),
    }
  } finally {
    database.close()
  }
}

function cleanup(testFixture) {
  testFixture.database?.close()
  rmSync(testFixture.directory, { recursive: true, force: true })
}

for (const journalMode of ['DELETE', 'WAL']) {
  test(`reads schema-15 cached products in ${journalMode} mode without changing database files`, () => {
    const testFixture = fixture(journalMode)
    try {
      const beforeFiles = fileState(testFixture.filename)
      const beforeMetadata = readDatabaseMetadata(testFixture.filename)
      assert.equal(testFixture.journalMode.toUpperCase(), journalMode)
      assert.equal(beforeMetadata.journalMode.toUpperCase(), journalMode)
      if (journalMode === 'WAL') {
        assert.equal(beforeFiles[`${databaseName}-wal`], null)
        assert.equal(beforeFiles[`${databaseName}-shm`], null)
      }

      setDatabaseDirectory(testFixture.directory)
      const repository = openReadOnlyCatalogRepository()
      try {
        assert.deepEqual(repository.readCachedProducts().products.map(product => product.marketplace),
          ['Noon UAE', 'Amazon UAE'])
      } finally {
        repository.close()
      }

      assert.deepEqual(fileState(testFixture.filename), beforeFiles)
      assert.deepEqual(readDatabaseMetadata(testFixture.filename), beforeMetadata)
    } finally {
      cleanup(testFixture)
    }
  })
}

test('refuses startup when a WAL sidecar exists without touching database or sidecars', () => {
    const testFixture = fixture('WAL', 15, true)
  try {
    const beforeRecords = testFixture.database.prepare(`SELECT partner_sku, title
      FROM marketplace_listings WHERE marketplace = 'Noon'`).all()
    const beforeFiles = fileState(testFixture.filename)
    assert.ok(beforeFiles[`${databaseName}-wal`])
    assert.ok(beforeFiles[`${databaseName}-shm`])

    setDatabaseDirectory(testFixture.directory)
    assert.throws(openReadOnlyCatalogRepository, /SQLite sidecar exists/)

    assert.deepEqual(testFixture.database.prepare(`SELECT partner_sku, title
      FROM marketplace_listings WHERE marketplace = 'Noon'`).all(), beforeRecords)
    assert.deepEqual(fileState(testFixture.filename), beforeFiles)
  } finally {
    cleanup(testFixture)
  }
})

for (const version of [13, 23]) {
  test(`refuses schema version ${version} without running migrations or changing records`, () => {
    const testFixture = fixture('DELETE', version)
    try {
      const beforeFiles = fileState(testFixture.filename)
      const beforeMetadata = readDatabaseMetadata(testFixture.filename)
      setDatabaseDirectory(testFixture.directory)
      assert.throws(openReadOnlyCatalogRepository, /requires database schema version 15/)
      assert.deepEqual(fileState(testFixture.filename), beforeFiles)
      assert.deepEqual(readDatabaseMetadata(testFixture.filename), beforeMetadata)
    } finally {
      cleanup(testFixture)
    }
  })
}

test('refuses a missing database without creating its directory or database file', () => {
  const parent = mkdtempSync(join(tmpdir(), 'smarthub-readonly-missing-'))
  const directory = join(parent, 'missing')
  try {
    setDatabaseDirectory(directory)
    assert.throws(openReadOnlyCatalogRepository, /requires an existing database/)
    assert.deepEqual(readdirSync(parent), [])
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('refuses an inaccessible database path without creating a database file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-readonly-inaccessible-'))
  const notDirectory = join(directory, 'not-a-directory')
  writeFileSync(notDirectory, 'fixture')
  try {
    setDatabaseDirectory(notDirectory)
    assert.throws(openReadOnlyCatalogRepository, /accessible database directory/)
    assert.deepEqual(readdirSync(directory), ['not-a-directory'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('exposes cached Amazon and Noon reads but no operation routes', async () => {
  const testFixture = fixture()
  let repository
  let server
  let reservation
  try {
    setDatabaseDirectory(testFixture.directory)
    const beforeFiles = fileState(testFixture.filename)
    const beforeMetadata = readDatabaseMetadata(testFixture.filename)
    repository = openReadOnlyCatalogRepository()
    reservation = createServer().listen(0, '127.0.0.1')
    await new Promise((resolve, reject) => {
      reservation.once('listening', resolve)
      reservation.once('error', reject)
    })
    const port = reservation.address().port
    await new Promise(resolve => reservation.close(resolve))
    reservation = undefined

    server = createReadOnlyApp(repository, `127.0.0.1:${port}`).listen(port, '127.0.0.1')
    const base = `http://127.0.0.1:${port}`
    const health = await fetch(`${base}/api/health`)
    assert.deepEqual(await health.json(), { status: 'ok', mode: 'read-only' })
    const products = await fetch(`${base}/api/products`)
    assert.equal(products.status, 200)
    assert.equal((await products.json()).products[0].partnerSku, 'SKU-READONLY')
    assert.equal((await fetch(`${base}/api/products/cached`)).status, 200)
    const inventory = await fetch(`${base}/api/inventory?limit=1&offset=0&search=SKU-READONLY`)
    assert.equal((await inventory.json()).items[0].warehouseCode, 'WH-1')
    assert.equal((await (await fetch(`${base}/api/inventory-runs?limit=10&offset=0`)).json()).items[0].id, 'run-1')
    const amazonStatus = await fetch(`${base}/api/amazon/status`)
    assert.deepEqual(await amazonStatus.json(), { marketplace: 'Amazon UAE', liveReadsEnabled: false })
    const amazonListings = await fetch(`${base}/api/amazon/listings?limit=10&offset=0`)
    const amazonListing = (await amazonListings.json()).items[0]
    assert.equal(amazonListing.sellerSku, 'AMAZON-SKU')
    const amazonDetails = await fetch(`${base}/api/amazon/listing-details/${amazonListing.id}`)
    const details = await amazonDetails.json()
    assert.equal(details.status, 'complete')
    assert.equal(details.details.title, 'Cached Amazon detail title')
    assert.deepEqual(details.details.attributes.product_description, [{ value: 'Cached detail fixture.' }])
    const amazonInventory = await fetch(`${base}/api/amazon/inventory?source=fba`)
    assert.equal((await amazonInventory.json()).items[0].totalQuantity, 8)
    const amazonRuns = await fetch(`${base}/api/amazon/sync-runs`)
    const amazonRun = (await amazonRuns.json()).items[0]
    assert.equal(amazonRun.id, 'amazon-run-1')
    assert.equal(amazonRun.errors[0].statusCode, 503)
    assert.equal((await fetch(`${base}/api/amazon/sync`, { method: 'POST' })).status, 404)
    assert.equal((await fetch(`${base}/api/amazon/listing-details/${amazonListing.id}`, {
      method: 'POST',
    })).status, 404)
    assert.equal((await fetch(`${base}/api/noon/offer-lookup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).status, 404)
    assert.equal((await fetch(`${base}/api/noon/import`, { method: 'POST' })).status, 404)
    assert.deepEqual(fileState(testFixture.filename), beforeFiles)
    assert.deepEqual(readDatabaseMetadata(testFixture.filename), beforeMetadata)
  } finally {
    if (reservation?.listening) await new Promise(resolve => reservation.close(resolve))
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    repository?.close()
    cleanup(testFixture)
  }
})
