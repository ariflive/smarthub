import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createApp } from '../dist/server/server/app.js'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { isInventorySnapshotsResponse, inventoryOutcomeText, inventoryQuantityText }
  from '../dist/server/shared/inventory.js'
import { isInventoryRunsResponse } from '../dist/server/shared/inventory-runs.js'
import { loadInventoryRuns, loadInventorySnapshots } from '../dist/server/shared/inventory-client.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { openNoonProductSession } from '../dist/server/server/noon/client.js'
import { retrieveNoonInventory } from '../dist/server/server/noon/inventory.js'

const project = 'inventory-e2e-fixture'
const credentials = {
  keyId: 'fixture-key', projectCode: project,
  privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
}

test('mocked Noon response flows through inventory persistence, read-only APIs, and Inventory display model', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-inventory-e2e-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  let server
  try {
    repository.noonImports.importReport(project, 'ae', parseCatalogReport(Buffer.from([
      'partner_sku,title', 'SKU-A,Alpha', 'SKU-B,Beta',
    ].join('\n'))), '2026-11-28T04:00:00.000Z')
    const calls = []
    const request = async (input, options) => {
      const url = new URL(input)
      const method = options.method ?? 'GET'
      calls.push({ path: url.pathname, method })
      if (url.pathname.endsWith('/login')) {
        assert.equal(method, 'POST')
        return new Response(null, { status: 200, headers: { 'Set-Cookie': 'fixture=private; Path=/' } })
      }
      assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
      assert.equal(options.headers.Cookie, 'fixture=private')
      assert.equal(method, 'POST') // These documented read operations use POST.
      if (url.pathname.endsWith('/warehouses/list')) return Response.json({
        next_token: null,
        warehouses: [
          { warehouse_code: 'WH-A', display_name: 'Warehouse A', fulfillment_system_code: 'FBPI', is_active: true },
          { warehouse_code: 'WH-B', display_name: 'Warehouse B', fulfillment_system_code: 'OTHER', is_active: true },
        ],
      })
      assert.equal(url.pathname, '/stock/v1/stock-list')
      const requested = JSON.parse(options.body).items
      const responseItems = []
      for (const pair of requested) {
        if (pair.partner_sku === 'SKU-A' && pair.warehouse_code === 'WH-A') {
          responseItems.push({ ...pair, status: { status_code: 'OK' }, qty: 0,
            stock_updated_at: '2026-11-28T03:59:00Z', processing_time: null })
        } else if (pair.partner_sku === 'SKU-B' && pair.warehouse_code === 'WH-A') {
          responseItems.push({ ...pair, status: { status_code: 'NOT_FOUND' } })
        } else if (pair.partner_sku === 'SKU-B' && pair.warehouse_code === 'WH-B') {
          responseItems.push({ ...pair, status: { status_code: 'OK' }, qty: 5 },
            { ...pair, status: { status_code: 'OK' }, qty: 6 })
        }
        // SKU-A / WH-B is omitted to exercise an incomplete response.
      }
      return Response.json({ items: responseItems })
    }
    const session = await openNoonProductSession(credentials, repository.noonRequests(project), request)
    const summary = await retrieveNoonInventory(repository, project, async () => session,
      async () => {}, () => Date.parse('2026-11-28T04:01:00Z'))
    assert.deepEqual([summary.confirmed, summary.unavailable, summary.failed, summary.ambiguous], [1, 1, 1, 1])
    assert.equal(calls.some(call => /\/export\/(?:create|status)$/.test(call.path)), false)

    const reservation = createServer()
    reservation.listen(0, '127.0.0.1')
    await once(reservation, 'listening')
    const port = reservation.address().port
    await new Promise(resolve => reservation.close(resolve))
    server = createApp(repository, `127.0.0.1:${port}`).listen(port, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${port}`
    const healthResponse = await fetch(`${base}/api/health`)
    assert.equal(healthResponse.status, 200)
    assert.deepEqual(await healthResponse.json(), { status: 'ok' })
    const responses = []
    const apiFetch = async (path, init) => {
      const response = await fetch(new URL(path, base), init)
      responses.push(response)
      return response
    }
    const signal = new AbortController().signal
    const [snapshots, runs] = await Promise.all([
      loadInventorySnapshots(new URLSearchParams({ limit: '10', offset: '0' }), signal, apiFetch),
      loadInventoryRuns(new URLSearchParams({ limit: '10', offset: '0' }), signal, apiFetch),
    ])
    assert.deepEqual(responses.map(response => response.status), [200, 200])
    assert.equal(isInventorySnapshotsResponse(snapshots), true)
    assert.equal(isInventoryRunsResponse(runs), true)
    assert.equal(snapshots.total, 4)
    assert.equal(runs.total, 1)
    assert.equal(runs.items[0].status, 'completed')
    const zero = snapshots.items.find(row => row.partnerSku === 'SKU-A' && row.warehouseCode === 'WH-A')
    assert.equal(zero.quantity, 0)
    assert.equal(inventoryQuantityText(zero), '0')
    const display = snapshots.items.map(row => ({ quantity: inventoryQuantityText(row), outcome: inventoryOutcomeText(row) }))
    assert.deepEqual(display, [
      { quantity: '—', outcome: 'ambiguous' },
      { quantity: '—', outcome: 'failed' },
      { quantity: '—', outcome: 'unavailable' },
      { quantity: '0', outcome: 'confirmed' },
    ])
    assert.ok(responses.every(response => response.headers.get('cache-control') === 'no-store'))
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    database.close()
    repository.close()
  }
})
