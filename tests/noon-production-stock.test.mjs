import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { openNoonProductSession } from '../dist/server/server/noon/client.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { retrieveNoonInventory } from '../dist/server/server/noon/inventory.js'
import { isCachedProductsResponse } from '../dist/server/shared/cached-products.js'

test('Production stock batches only confirmed members and preserves zero, past confirmations and catalogue data', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-production-stock-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const db = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  t.after(() => { db.close(); repository.close() })
  const project = 'fixture-project'
  const credentials = {
    projectCode: project, keyId: 'fixture-key',
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
  const skus = ['A', 'B', 'C', 'D', 'E', 'F']
  let now = Date.now()
  const importedAt = new Date(now).toISOString()
  const report = parseCatalogReport(Buffer.from(['partner_sku,noon_status,title,description',
    ...skus.map(sku => `${sku},live,Title ${sku},Description ${sku}`)].join('\n')))
  repository.noonImports.importReport(project, 'ae',
    parseCatalogReport(Buffer.from('partner_sku,noon_status,title\n0-EXCLUDED,live,Excluded')), importedAt)
  assert.equal(repository.reserveNoonSample(project, now), true)
  repository.noonImports.importReport(project, 'ae', report, importedAt,
    { exportCode: 'fixture-production-export', reservationUntil: now + 60_000 })
  now += 61_000
  const catalogue = () => db.prepare('SELECT * FROM marketplace_listings ORDER BY rowid').all()
  const membership = () => db.prepare('SELECT * FROM noon_catalog_import_members ORDER BY partner_sku').all()
  const before = catalogue()
  const membersBefore = membership()
  const expected = skus.slice(0, 5).flatMap(partner_sku =>
    ['WH-A', 'WH-B'].map(warehouse_code => ({ partner_sku, warehouse_code })))
  let stockCalls = 0
  const paths = []
  const mock = async (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
    assert.equal(init.method, 'POST')
    paths.push(url.pathname)
    if (url.pathname.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'stock=fixture' } })
    assert.equal(init.headers.Cookie, 'stock=fixture')
    if (url.pathname.endsWith('/warehouses/list')) {
      const token = JSON.parse(init.body).next_token
      return Response.json({ next_token: token ? '' : 'next', warehouses: [{
        warehouse_code: token ? 'WH-B' : 'WH-A', display_name: token ? 'Warehouse B' : 'Warehouse A',
        fulfillment_system_code: token ? 'system-b' : 'system-a', is_active: true,
      }] })
    }
    assert.equal(url.pathname, '/stock/v1/stock-list')
    stockCalls++
    assert.deepEqual(JSON.parse(init.body).items, expected)
    return Response.json({ items: expected.flatMap(item => {
      if (item.partner_sku === 'A' && item.warehouse_code === 'WH-B') return []
      if (stockCalls === 2 && item.partner_sku === 'A') return [{ ...item, status: { status_code: 'ERROR' } }]
      return [{ ...item, status: { status_code: 'OK' }, qty: item.partner_sku === 'A' ? 0 : 8,
        stock_updated_at: item.partner_sku === 'A' ? { seconds: 100, nanos: 0 } : '2026-01-01T00:00:00Z' }]
    }) })
  }
  const run = () => retrieveNoonInventory(repository, project,
    () => openNoonProductSession(credentials, repository.noonRequests(project), mock),
    async ms => { now += ms }, () => now, { productionOnly: true })
  const initial = await run()
  assert.equal(initial.total, 6)
  assert.equal(initial.testedListings, 5)
  assert.equal(initial.confirmed, 9)
  assert.equal(initial.unavailable, 1)
  assert.equal(db.prepare("SELECT stock_updated_at AS time FROM noon_inventory WHERE partner_sku='A' AND outcome='confirmed'").get().time, null)
  const initialSync = new Date(now).toISOString()
  now += 61_000
  const next = await run()
  assert.equal(next.failed, 1)
  assert.equal(stockCalls, 2)
  assert.equal(paths.filter(path => path.endsWith('/warehouses/list')).length, 4)
  assert.deepEqual(catalogue(), before)
  assert.deepEqual(membership(), membersBefore)
  const response = repository.readCachedProducts()
  assert.ok(isCachedProductsResponse(response))
  const a = response.products.find(product => product.partnerSku === 'A')
  assert.deepEqual(a.warehouseStock.map(stock => [
    stock.warehouseCode, stock.quantity, stock.outcome, stock.checkedAt, stock.confirmedAt,
  ]), [
    ['WH-A', 0, 'failed', new Date(now).toISOString(), initialSync],
    ['WH-B', null, 'unavailable', new Date(now).toISOString(), null],
  ])
  assert.equal(response.products.find(product => product.partnerSku === 'F').warehouseStock, undefined)
  assert.equal(response.products.find(product => product.partnerSku === '0-EXCLUDED').warehouseStock, undefined)
})
