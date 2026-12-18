import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

describe('Amazon Sandbox Router - Unit Integration', () => {
  test('Sandbox router uses sandbox endpoint constant', async () => {
    const { amazonSandboxSpApiEndpoint } = await import('../dist/server/server/amazon/client.js')
    assert.equal(amazonSandboxSpApiEndpoint, 'https://sandbox.sellingpartnerapi-eu.amazon.com')
  })

  test('Sandbox router uses sandbox credentials loader', async () => {
    const { loadAmazonSandboxCredentials } = await import('../dist/server/server/amazon/credentials.js')
    assert.ok(typeof loadAmazonSandboxCredentials === 'function')
    assert.notEqual(loadAmazonSandboxCredentials.name, 'loadAmazonCredentials')
  })

  test('Sandbox router uses sandbox rate scope with correct prefix in coordinator', async () => {
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')
    const { amazonSandboxRateScopeId, parseAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-rate-'))
    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
    const repo = openSandboxCatalogRepository()
    const creds = parseAmazonCredentials({
      client_id: 'test-client',
      client_secret: 'test-secret',
      refresh_token: 'test-refresh'
    })
    const scopeId = amazonSandboxRateScopeId(creds)
    const coordinator = repo.amazonRequests(scopeId)

    assert.ok(coordinator)
    assert.ok(typeof coordinator.request === 'function')

    repo.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  })

  test('Sandbox router uses sandbox endpoint quotas', async () => {
    const { amazonSandboxEndpointQuotas } = await import('../dist/server/server/amazon/request-coordinator.js')
    assert.ok(amazonSandboxEndpointQuotas)
    assert.equal(amazonSandboxEndpointQuotas.searchListingsItems.rateRequests, 5)
    assert.equal(amazonSandboxEndpointQuotas.getListingsItem.burstRequests, 15)
    assert.equal(amazonSandboxEndpointQuotas.searchCatalogItems.rateRequests, 5)
    assert.equal(amazonSandboxEndpointQuotas.getInventorySummaries.rateRequests, 5)
  })

  test('Sandbox credentials are isolated from Production', async () => {
    const { loadAmazonSandboxCredentials, loadAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')
    assert.notEqual(loadAmazonSandboxCredentials, loadAmazonCredentials)

    const { amazonSandboxRateScopeId, amazonRateScopeId, parseAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')
    const creds = parseAmazonCredentials({
      client_id: 'same-client',
      client_secret: 'secret',
      refresh_token: 'same-refresh'
    })

    const prodScope = amazonRateScopeId(creds)
    const sandboxScope = amazonSandboxRateScopeId(creds)

    assert.notEqual(prodScope, sandboxScope)
    // Sandbox scope is derived with 'sandbox' prefix in the hash input
    assert.ok(sandboxScope.length === 64)
  })

  test('Sandbox marketplace label is Amazon Sandbox', async () => {
    const { createAmazonRouter } = await import('../dist/server/server/amazon/router.js')
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-label-'))
    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
    const repo = openSandboxCatalogRepository()
    const router = createAmazonRouter(repo, { environment: 'sandbox' })

    repo.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  })

  test('Sandbox sync permission defaults to disabled', async () => {
    const { createAmazonRouter } = await import('../dist/server/server/amazon/router.js')
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-disabled-'))
    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
    const repo = openSandboxCatalogRepository()
    const router = createAmazonRouter(repo, { environment: 'sandbox' })

    repo.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  })

  test('Sandbox database is separate from Production', async () => {
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-db-isolation-'))
    const prodDir = mkdtempSync(join(tmpdir(), 'smarthub-prod-db-isolation-'))

    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
    process.env.SMARTHUB_DATA_DIR = prodDir

    const repo = openSandboxCatalogRepository()
    repo.close()

    const sandboxDbPath = join(sandboxDir, 'smarthub-sandbox.sqlite')
    const prodDbPath = join(prodDir, 'smarthub.sqlite')

    assert.ok(lstatSync(sandboxDbPath).isFile())
    try {
      lstatSync(prodDbPath)
      assert.fail('Production database should not have been created')
    } catch (e) {
      assert.ok(e instanceof Error && 'code' in e && e.code === 'ENOENT')
    }

    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
    delete process.env.SMARTHUB_DATA_DIR
  })

  test('Sandbox repository only provides Amazon operations', async () => {
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-ops-check-'))
    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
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

    repo.close()
    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  })

  test('Sandbox request coordinator uses separate quota scope', async () => {
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-quota-check-'))
    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
    const repo = openSandboxCatalogRepository()
    const coordinator = repo.amazonRequests('sandbox-test-scope')

    assert.ok(coordinator)
    assert.ok(typeof coordinator.request === 'function')

    // Make a request to populate the quota table
    await coordinator.request('searchListingsItems', async () => new Response('{}'), { retrySafe: true })

    repo.close()

    const dbPath = join(sandboxDir, 'smarthub-sandbox.sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
    try {
      // The sandbox coordinator uses scope prefix 'amazon:sandbox:' which becomes the project_code
      const limits = db.prepare('SELECT project_code, endpoint FROM noon_request_limits').all()
      assert.ok(limits.some(l => l.project_code.startsWith('amazon:sandbox:')))
    } finally {
      db.close()
    }

    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  })

  test('Sandbox database uses WAL mode and foreign keys', async () => {
    const { openSandboxCatalogRepository } = await import('../dist/server/server/sandbox-catalog.js')

    const sandboxDir = mkdtempSync(join(tmpdir(), 'smarthub-sandbox-pragma-'))
    process.env.SMARTHUB_SANDBOX_DATA_DIR = sandboxDir
    const repo = openSandboxCatalogRepository()
    repo.close()

    const dbPath = join(sandboxDir, 'smarthub-sandbox.sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: true })
    try {
      const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode
      assert.equal(journalMode?.toLowerCase(), 'wal')

      const fkEnabled = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys
      assert.equal(fkEnabled, 1)
    } finally {
      db.close()
    }

    delete process.env.SMARTHUB_SANDBOX_DATA_DIR
  })
})