import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { migrateCatalog } from '../dist/server/server/migrations.js'
import { stockPolicy, openStockWrites, stockRouter } from '../dist/server/server/noon/stock-writes.js'
import { openNoonProductSession } from '../dist/server/server/noon/client.js'
import { validQuantity } from '../dist/server/shared/stock-update.js'

test('stock writes require explicit scope and integer bounds', () => {
  assert.equal(stockPolicy({}), undefined)
  assert.equal(validQuantity(2 ** 31, Number.MAX_SAFE_INTEGER), false)
  assert.equal(stockPolicy({ SMARTHUB_NOON_UAE_WRITES: 'true' }), undefined)
  for (const value of [-1, 1.1, '1', null, 11, Infinity]) assert.equal(validQuantity(value, 10), false)
  for (const value of [0, 10]) assert.equal(validQuantity(value, 10), true)
})

test('Noon absolute update uses a single non-retryable request and exact acknowledgement', async t => {
  const scope = {
    SMARTHUB_NOON_UAE_PROJECT: 'p', SMARTHUB_NOON_UAE_WAREHOUSE: 'WH-PRIMARY',
    SMARTHUB_NOON_UAE_WRITES: 'true', SMARTHUB_NOON_UAE_WRITE_PROJECT: 'p',
    SMARTHUB_NOON_UAE_WRITE_WAREHOUSES: 'WH-PRIMARY', SMARTHUB_NOON_UAE_WRITE_FULFILLMENT: 'directship_v2',
  }
  const previous = Object.fromEntries(Object.keys(scope).map(key => [key, process.env[key]]))
  Object.assign(process.env, scope)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  const calls = []
  let warehouse = 'other'
  const session = await openNoonProductSession({ projectCode: 'p', keyId: 'fixture', privateKey: key }, {
    request(endpoint, operation, options) {
      calls.push([endpoint, options.retrySafe])
      return operation()
    },
  }, async (url, options) => {
    if (url.endsWith('/login')) return new Response('', { headers: { 'Set-Cookie': 'session=fixture' } })
    assert.ok(url.endsWith('/stock/v1/stock-update'))
    assert.deepEqual(JSON.parse(options.body), { items: [{ warehouse_code: 'WH-PRIMARY', partner_sku: 's', qty: 0 }] })
    return Response.json({ items: [{ warehouse_code: warehouse, partner_sku: 's', status: { status_code: 'OK' } }] })
  })
  const pair = { warehouseCode: 'WH-PRIMARY', partnerSku: 's' }
  await assert.rejects(session.updateStock({ ...pair, warehouseCode: 'WH-OTHER' }, 0), /Unauthorized/)
  assert.equal(calls.length, 1)
  assert.equal(await session.updateStock(pair, 0), 'uncertain')
  warehouse = 'WH-PRIMARY'
  assert.equal(await session.updateStock(pair, 0), 'accepted')
  assert.deepEqual(calls.slice(1), [['stock-update', false], ['stock-update', false]])
})

test('Production configuration enables only the explicitly selected target', () => {
  const env = {
    SMARTHUB_NOON_UAE_PROJECT: 'fixture-project', SMARTHUB_NOON_UAE_WAREHOUSE: 'WH-PRIMARY',
    SMARTHUB_NOON_UAE_WRITES: 'true', SMARTHUB_NOON_UAE_WRITE_PROJECT: 'fixture-project',
    SMARTHUB_NOON_UAE_WRITE_WAREHOUSES: 'WH-PRIMARY', SMARTHUB_NOON_UAE_WRITE_FULFILLMENT: 'directship_v2',
    SMARTHUB_NOON_UAE_WRITE_MAX: '10',
  }
  assert.equal(stockPolicy(env).maximum, 10)
  for (const change of [{ SMARTHUB_NOON_UAE_WRITE_PROJECT: 'other' }, { SMARTHUB_AMAZON_ENV: 'sandbox' },
    { SMARTHUB_NOON_UAE_WRITE_WAREHOUSES: 'WH-OTHER' }, { SMARTHUB_NOON_UAE_WRITE_MAX: '2147483648' },
    { SMARTHUB_NOON_UAE_PROJECT: '' }, { SMARTHUB_NOON_UAE_WAREHOUSE: '' },
    { SMARTHUB_NOON_UAE_WRITE_WAREHOUSES: 'WH-PRIMARY,WH-OTHER' },
    { SMARTHUB_NOON_UAE_WRITE_FULFILLMENT: 'other' }, { SMARTHUB_NOON_UAE_WRITES: 'false' }]) {
    assert.equal(stockPolicy({ ...env, ...change }), undefined)
  }
})

for (const scenario of ['confirmed', 'zero', 'failed', 'timeout', 'mismatch', 'wrong warehouse', 'missing', 'read timeout', 'stale']) {
  const outcome = ['confirmed', 'zero'].includes(scenario) ? 'confirmed' :
    ['failed', 'stale'].includes(scenario) ? 'failed' : 'uncertain'
  const intended = scenario === 'zero' ? 0 : 10
  test('warehouse update and duplicate protection / ' + scenario, async t => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    migrateCatalog(db)
    db.exec(`INSERT INTO marketplace_listings (marketplace,project_code,country,partner_sku,last_fetched_at)
      VALUES ('Noon','p','ae','s','2025');
      INSERT INTO noon_catalog_imports (project_code, export_code, country, total_rows, inserted, updated,
        duplicates, errors, imported_at, report_source) VALUES ('p','e','ae',1,1,0,0,0,'2025','noon_production_api');
      INSERT INTO noon_catalog_import_members VALUES ('p','e','s');
      INSERT INTO noon_inventory (marketplace,project_code,country,partner_sku,warehouse_code,warehouse_name,
        fulfillment_system_code,warehouse_active,quantity,fetched_at,outcome)
        VALUES ('Noon','p','ae','s','WH-OTHER','Other warehouse','seller',1,1,'2025','confirmed'),
          ('Noon','p','ae','s','WH-PRIMARY','Warehouse','seller',1,2,'2025','confirmed')`)
    const stockWrites = openStockWrites(db, { project: 'p', warehouse: 'WH-PRIMARY',
      warehouses: ['WH-PRIMARY'], fulfillment: 'seller', maximum: 10 })
    let calls = 0
    let reads = 0
    const app = express()
    const origin = 'http://127.0.0.1:4310'
    app.use(stockRouter({ stockWrites, noonRequests() {} }, [origin], async () => ({ projectCode: 'p' }), async () => ({
      async readStock([pair]) {
        reads++
        const row = { ...pair, outcome: 'confirmed', statusCode: 'OK', quantity: 2,
          stockUpdatedAt: null, processingTime: null }
        if (reads === 1) return [{ ...row, quantity: scenario === 'stale' ? 3 : 2 }]
        if (scenario === 'missing') return []
        if (scenario === 'read timeout') throw new Error('read timeout')
        return [{ ...row, quantity: scenario === 'mismatch' ? 9 : intended,
          warehouseCode: scenario === 'wrong warehouse' ? 'WH-OTHER' : pair.warehouseCode }]
      },
      async updateStock(pair, quantity) {
        calls++
        assert.equal(quantity, intended)
        if (scenario === 'timeout') throw new Error('timeout')
        return scenario === 'failed' ? 'failed' : 'accepted'
      },
    })))
    const body = { id: randomUUID(), marketplace: 'Noon UAE', sku: 's', warehouse: 'WH-PRIMARY', checkedAt: '2025',
      listingId: 1, confirmed: true, quantity: intended }
    const post = overrides => request(app).post('/stock').set('Origin', origin).send({ ...body, ...overrides })
    await post({ marketplace: 'Noon KSA' }).expect(400)
    await post({ confirmed: false }).expect(400)
    await post({ quantity: 11 }).expect(400)
    await post({ warehouse: 'WH-OTHER' }).expect(409)
    assert.equal(calls, 0)
    await post({ warehouse: 'other' }).expect(409)
    const response = await post({})
    assert.equal(response.body.state, outcome)
    assert.equal(response.body.quantity, outcome === 'confirmed' ? intended : undefined)
    assert.equal(reads, ['stale', 'failed', 'timeout'].includes(scenario) ? 1 : 2)
    await post({}).expect(409)
    if (outcome === 'uncertain') await post({ id: randomUUID() }).expect(409)
    assert.deepEqual(db.prepare("SELECT quantity FROM noon_inventory WHERE warehouse_code = 'WH-OTHER'")
      .all().map(row => row.quantity), [1])
    assert.equal(calls, scenario === 'stale' ? 0 : 1)
    assert.equal(db.prepare('SELECT state FROM stock_operations').get().state, outcome)
    assert.equal(db.prepare('SELECT quantity FROM noon_inventory ORDER BY rowid DESC LIMIT 1').get().quantity,
      outcome === 'confirmed' ? intended : 2)
  })
}
