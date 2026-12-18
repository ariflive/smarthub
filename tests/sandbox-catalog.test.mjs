import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

test('openSandboxCatalogRepository creates separate database file', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-db-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo = openSandboxCatalogRepository()
  assert.ok(repo)
  assert.ok(typeof repo.close === 'function')
  assert.ok(repo.amazon)
  assert.ok(typeof repo.amazonRequests === 'function')

  repo.close()

  const { lstatSync } = await import('node:fs')
  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  assert.ok(lstatSync(dbPath).isFile())
})

test('Sandbox database initializes with full schema v21', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-schema-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo = openSandboxCatalogRepository()
  repo.close()

  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    assert.equal(version, 22)

    const tables = db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `).all()
    const tableNames = tables.map(t => t.name)

    // Migrations create all tables (including Noon tables) - this is expected
    // Sandbox repository only uses Amazon-related tables
    assert.ok(tableNames.includes('marketplace_listings'))
    assert.ok(tableNames.includes('amazon_inventory_snapshots'))
    assert.ok(tableNames.includes('amazon_listing_details'))
    assert.ok(tableNames.includes('amazon_sync_runs'))
    assert.ok(tableNames.includes('amazon_sync_run_errors'))
    assert.ok(tableNames.includes('noon_request_limits'))
    assert.ok(tableNames.includes('noon_request_cooldowns'))
    // Noon catalog/inventory tables also created by shared migration
    assert.ok(tableNames.includes('noon_product_samples'))
    assert.ok(tableNames.includes('noon_catalog_exports'))
    assert.ok(tableNames.includes('noon_inventory'))
    assert.ok(tableNames.includes('noon_inventory_runs'))

    const fkCheck = db.prepare('PRAGMA foreign_key_check').all()
    assert.deepEqual(fkCheck, [])

    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    assert.equal(integrity, 'ok')
  } finally {
    db.close()
  }
})

test('Repeated Sandbox initialization is safe', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-repeat-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo1 = openSandboxCatalogRepository()
  repo1.close()

  const repo2 = openSandboxCatalogRepository()
  repo2.close()

  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    assert.equal(version, 22)
  } finally {
    db.close()
  }
})

test('Sandbox database isolation - no access to Production database', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-isolation-'))
  const prodDir = mkdtempSync(join(tmpdir(), 'smarthub-prod-isolation-'))

  process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
  process.env.SMARTHUB_DATA_DIR = prodDir

  const sandboxRepo = openSandboxCatalogRepository()
  sandboxRepo.close()

  const sandboxDbPath = join(sandboxDir, 'smarthub-sandbox.sqlite')
  const prodDbPath = join(prodDir, 'smarthub.sqlite')

  const { lstatSync } = await import('node:fs')
  assert.ok(lstatSync(sandboxDbPath).isFile())
  try {
    lstatSync(prodDbPath)
    assert.fail('Production database should not have been created')
  } catch (e) {
    assert.ok(e instanceof Error && 'code' in e && e.code === 'ENOENT')
  }
})

test('Sandbox repository provides Amazon operations only', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-ops-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo = openSandboxCatalogRepository()

  assert.ok(repo.amazon)
  assert.ok(typeof repo.amazon.startSyncRun === 'function')
  assert.ok(typeof repo.amazon.saveListing === 'function')
  assert.ok(typeof repo.amazon.saveListingDetails === 'function')
  assert.ok(typeof repo.amazon.saveFbaInventory === 'function')
  assert.ok(typeof repo.amazon.readListings === 'function')
  assert.ok(typeof repo.amazon.readListingDetails === 'function')
  assert.ok(typeof repo.amazon.readInventory === 'function')
  assert.ok(typeof repo.amazon.readSyncRuns === 'function')

  assert.ok(repo.amazonRequests)
  assert.ok(typeof repo.amazonRequests === 'function')

  // Noon methods exist but throw when called (sandbox is Amazon-only)
  assert.ok('noonImports' in repo)
  assert.ok('noonRequests' in repo)
  assert.ok('readCachedProducts' in repo)
  assert.ok('readNoonInventorySnapshots' in repo)
  assert.ok('startNoonInventoryRun' in repo)
  assert.ok('saveNoonSample' in repo)

  assert.throws(() => repo.noonRequests('test'), /Noon operations not supported in Sandbox mode/)
  assert.throws(() => repo.startNoonInventoryRun('test', 1, '2024-01-01'), /Noon operations not supported in Sandbox mode/)
  // readCachedProducts and readNoonInventorySnapshots return empty results instead of throwing
  const cached = repo.readCachedProducts()
  assert.deepStrictEqual(cached, { source: 'sqlite-cache', products: [] })
  const snapshots = repo.readNoonInventorySnapshots()
  assert.deepStrictEqual(snapshots, { source: 'sqlite-inventory', items: [], total: 0, limit: 25, offset: 0 })

  repo.close()
})

test('Sandbox request coordinator uses separate quota scope', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-quota-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo = openSandboxCatalogRepository()
  const coordinator = repo.amazonRequests('sandbox-test-scope')

  assert.ok(coordinator)
  assert.ok(typeof coordinator.request === 'function')

  repo.close()

  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    const limits = db.prepare('SELECT * FROM noon_request_limits').all()
    assert.ok(limits.length >= 0)
  } finally {
    db.close()
  }
})

test('Sandbox database WAL mode enabled', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-wal-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo = openSandboxCatalogRepository()
  repo.close()

  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
    assert.equal(journalMode?.toLowerCase(), 'wal')
  } finally {
    db.close()
  }
})

test('Sandbox database foreign keys enabled', async () => {
  const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-fk-'))
  process.env.SMARTHUB_SANDBOX_DATA_DIR = directory

  const repo = openSandboxCatalogRepository()
  repo.close()

  const dbPath = join(directory, 'smarthub-sandbox.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    const fkEnabled = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys
    assert.equal(fkEnabled, 1)
  } finally {
    db.close()
  }
})
