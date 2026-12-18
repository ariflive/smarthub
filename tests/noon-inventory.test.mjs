import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { isInventorySnapshotsResponse } from '../dist/server/shared/inventory.js'
import { isInventoryRunsResponse } from '../dist/server/shared/inventory-runs.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { openNoonProductSession, NoonError } from '../dist/server/server/noon/client.js'
import { batchNoonStockPairs, maxNoonStockPairsPerBatch, parseStockResponse, parseWarehousePage,
  retrieveNoonInventory } from '../dist/server/server/noon/inventory.js'

const project = 'inventory-fixture'
const warehouses = [
  { warehouseCode: 'WH-A', displayName: 'Warehouse A', fulfillmentSystemCode: 'FBPI', active: true },
  { warehouseCode: 'WH-B', displayName: 'Warehouse B', fulfillmentSystemCode: 'OTHER-CODE', active: false },
]

function fixture(size) {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-inventory-test-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  const rows = Array.from({ length: size }, (_, index) => `SKU${String(index).padStart(3, '0')},P${index},live`)
  repository.noonImports.importReport(project, 'ae', parseCatalogReport(Buffer.from(
    ['partner_sku,psku_code,noon_status', ...rows].join('\n'),
  )), '2026-11-26T00:00:00.000Z')
  return { repository, database, close() {
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    database.close()
    repository.close()
  } }
}

test('partitions requested SKU/warehouse pairs into bounded lossless batches', () => {
  const pairs = Array.from({ length: 253 }, (_, index) => ({
    partnerSku: `SKU${Math.floor(index / 51)}`,
    warehouseCode: `WH${index}`,
  }))
  const batches = batchNoonStockPairs(pairs)
  assert.deepEqual(batches.map(batch => batch.length), [100, 100, 53])
  assert.ok(batches.every(batch => batch.length <= maxNoonStockPairsPerBatch))
  assert.deepEqual(batches.flat(), pairs)
  assert.throws(() => batchNoonStockPairs(pairs, 0), /positive integer/)
})

test('validates documented warehouse fields and fails closed on malformed responses', () => {
  assert.deepEqual(parseWarehousePage({ next_token: '', warehouses: [{
    warehouse_code: 'WH-A', display_name: 'Warehouse A', fulfillment_system_code: 'FBPI', is_active: true,
  }] }), { nextToken: '', warehouses: [warehouses[0]] })
  assert.throws(() => parseWarehousePage({ warehouses: [] }), /invalid warehouse data/)
  assert.throws(() => parseWarehousePage({ next_token: '', warehouses: [{ warehouse_code: 'WH-A' }] }), /invalid warehouse data/)
})

test('uses only the official read-only warehouse and stock endpoints with documented fields', async () => {
  const f = fixture(1)
  const requests = []
  const credentials = { keyId: 'fixture', projectCode: 'fixture',
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }) }
  const session = await openNoonProductSession(credentials, f.repository.noonRequests(credentials.projectCode), async (url, init) => {
    requests.push({ url: String(url), init })
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/warehouse-platform/v1/warehouses/list')) {
      return Response.json({ next_token: '', warehouses: [{
        warehouse_code: 'WH-A', display_name: 'Warehouse A', fulfillment_system_code: 'FBPI', is_active: true,
      }] })
    }
    if (String(url).endsWith('/stock/v1/stock-list')) {
      return Response.json({ items: [{ warehouse_code: 'WH-A', partner_sku: 'SKU000',
        status: { status_id: 0, status_code: 'OK', message: '', details: [] }, qty: 7,
        processing_time: null, stock_updated_at: '2026-11-26T01:00:00.000Z' }] })
    }
    assert.fail(`Unexpected endpoint: ${url}`)
  })
  const found = await session.readWarehouses(async () => {})
  const stock = await session.readStock([{ partnerSku: 'SKU000', warehouseCode: 'WH-A' }])
  assert.deepEqual(found, [warehouses[0]])
  assert.equal(stock[0].quantity, 7)
  assert.equal(requests.length, 3)
  assert.ok(requests.every(({ init }) => init.method === 'POST'))
  assert.deepEqual(JSON.parse(requests[1].init.body), { next_token: '', filters: null })
  assert.deepEqual(JSON.parse(requests[2].init.body), { items: [{ partner_sku: 'SKU000', warehouse_code: 'WH-A' }] })
  f.close()
})

test('stores only exact successful stock pairs and keeps failed or missing quantities NULL', () => {
  const requested = [
    { partnerSku: 'SKU000', warehouseCode: 'WH-A' },
    { partnerSku: 'SKU000', warehouseCode: 'WH-B' },
    { partnerSku: 'SKU001', warehouseCode: 'WH-A' },
  ]
  const parsed = parseStockResponse({ items: [
    { ...{ partner_sku: 'SKU000', warehouse_code: 'WH-A', qty: 4, status: { status_code: 'OK' }, stock_updated_at: null, processing_time: null } },
    { partner_sku: 'SKU000', warehouse_code: 'WH-B', qty: 99, status: { status_code: 'NOT_FOUND' } },
  ] }, requested)
  assert.deepEqual(parsed.map(row => [row.quantity, row.outcome]), [[4, 'confirmed'], [null, 'failed'], [null, 'unavailable']])
  assert.equal(parseStockResponse({ items: [
    { partner_sku: 'SKU000', warehouse_code: 'WH-A', qty: 1, status: { status_code: 'OK' } },
    { partner_sku: 'SKU000', warehouse_code: 'WH-A', qty: 2, status: { status_code: 'OK' } },
  ] }, requested.slice(0, 1))[0].outcome, 'ambiguous')
  assert.throws(() => parseStockResponse({ items: [{ partner_sku: 'SKU000', warehouse_code: 'WH-A' }] }, requested), /invalid stock data/)
})

test('accepts documented null and date-time timestamps, normalizes strings, and rejects unsupported values', () => {
  const pair = { partnerSku: 'SKU000', warehouseCode: 'WH-A' }
  const parse = stockUpdatedAt => parseStockResponse({ items: [{ partner_sku: pair.partnerSku,
    warehouse_code: pair.warehouseCode, status: { status_code: 'OK' }, qty: 0,
    processing_time: null, stock_updated_at: stockUpdatedAt }] }, [pair])[0]

  const nullable = parse(null)
  assert.equal(nullable.outcome, 'confirmed')
  assert.equal(nullable.quantity, 0)
  assert.equal(nullable.stockUpdatedAt, null)

  const dated = parse('2026-11-26T03:00:00+02:00')
  assert.equal(dated.outcome, 'confirmed')
  assert.equal(dated.quantity, 0)
  assert.equal(dated.stockUpdatedAt, '2026-11-26T01:00:00.000Z')

  for (const invalid of ['not-a-date', '2026-11-26', 123, [], {},
    { seconds: 1795654800, nanos: 0 }, { seconds: '1795654800', nanos: 0 },
    { seconds: 1795654800, nanos: 1_000_000_000 }]) {
    const result = parse(invalid)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.quantity, null)
    assert.equal(result.statusCode, 'INVALID_RESPONSE')
  }
})

test('queries no more than five cached identities and persists inventory separately from listing metadata', async () => {
  const f = fixture(8)
  const before = f.database.prepare(`
    SELECT partner_sku, psku_code, title, listing_status, last_fetched_at
    FROM marketplace_listings ORDER BY partner_sku
  `).all()
  try {
    let pairsRead
    const result = await retrieveNoonInventory(f.repository, project, async () => ({
      readWarehouses: async () => warehouses,
      readStock: async pairs => {
        pairsRead = pairs
        return parseStockResponse({ items: pairs.map((pair, index) => ({
          partner_sku: pair.partnerSku, warehouse_code: pair.warehouseCode,
          qty: index === 1 ? 0 : index + 1,
          status: { status_code: index === 3 ? 'NOT_FOUND' : 'OK' },
          stock_updated_at: '2026-11-26T01:00:00.000Z', processing_time: null,
        })) }, pairs)
      },
    }), async () => {})
    assert.equal(result.testedListings, 5)
    assert.equal(result.pairs, 10)
    assert.equal(pairsRead.length, 10)
    assert.equal(pairsRead.some(pair => pair.partnerSku === 'SKU005'), false)
    assert.equal(result.confirmed, 9)
    assert.equal(result.failed, 1)
    assert.equal(result.quantities.find(row => row.partnerSku === 'SKU000' && row.warehouseCode === 'WH-B').quantity, 0)
    assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory').get().count, 10)
    const run = f.repository.readNoonInventoryRuns().items[0]
    assert.equal(isInventoryRunsResponse(f.repository.readNoonInventoryRuns()), true)
    assert.equal(run.status, 'completed')
    assert.equal(run.checkedSkuCount, 5)
    assert.equal(run.confirmedCount, 9)
    assert.equal(run.failedCount, 1)
    assert.equal(f.database.prepare('SELECT count(DISTINCT run_id) AS count FROM noon_inventory').get().count, 1)
    const nullQuantity = f.database.prepare("SELECT quantity FROM noon_inventory WHERE outcome = 'failed'").get()
    assert.equal(nullQuantity.quantity, null)
    assert.deepEqual(f.database.prepare(`
      SELECT partner_sku, psku_code, title, listing_status, last_fetched_at
      FROM marketplace_listings ORDER BY partner_sku
    `).all(), before)
  } finally { f.close() }
})

test('persists every bounded batch before requesting the next and counts all outcome classes', async () => {
  const f = fixture(5)
  const manyWarehouses = Array.from({ length: 51 }, (_, index) => ({
    warehouseCode: `WH${String(index).padStart(3, '0')}`, displayName: `Warehouse ${index}`,
    fulfillmentSystemCode: index % 2 ? 'FULFILLMENT-B' : 'FULFILLMENT-A', active: true,
  }))
  let batchNumber = 0
  let clock = Date.parse('2026-11-26T04:00:00.000Z')
  try {
    const result = await retrieveNoonInventory(f.repository, project, async () => ({
      readWarehouses: async () => manyWarehouses,
      readStock: async pairs => {
        batchNumber++
        if (batchNumber > 1) {
          assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory').get().count,
            (batchNumber - 1) * 100)
          const partial = f.repository.readNoonInventoryRuns().items[0]
          assert.equal(partial.status, 'running')
          assert.equal(partial.confirmedCount + partial.unavailableCount + partial.failedCount +
            partial.ambiguousCount, (batchNumber - 1) * 100)
          assert.equal(partial.checkedSkuCount, Math.ceil(((batchNumber - 1) * 100) / manyWarehouses.length))
        }
        const items = pairs.flatMap((pair, index) => {
          const row = { partner_sku: pair.partnerSku, warehouse_code: pair.warehouseCode,
            status: { status_code: 'OK' }, qty: 4, processing_time: null, stock_updated_at: null }
          if (batchNumber === 1 && index === 1) return []
          if (batchNumber === 1 && index === 2) return [row, { ...row, qty: 7 }]
          if (batchNumber === 1 && index === 3) return [{ ...row, status: { status_code: 'NOT_FOUND' } }]
          if (batchNumber === 1 && index === 0) return [{ ...row, qty: 0 }]
          return [row]
        })
        return parseStockResponse({ items }, pairs)
      },
    }), async () => {}, () => clock++)
    assert.equal(batchNumber, 3)
    assert.equal(result.pairs, 255)
    assert.equal(result.confirmed, 252)
    assert.equal(result.unavailable, 1)
    assert.equal(result.failed, 1)
    assert.equal(result.ambiguous, 1)
    const runs = f.repository.readNoonInventoryRuns().items
    assert.equal(runs[0].status, 'completed')
    assert.equal(runs[0].checkedSkuCount, 5)
    assert.deepEqual([runs[0].confirmedCount, runs[0].unavailableCount, runs[0].failedCount,
      runs[0].ambiguousCount], [252, 1, 1, 1])
    assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory').get().count, 255)
    assert.equal(f.database.prepare('SELECT count(DISTINCT run_id) AS count FROM noon_inventory').get().count, 1)
    assert.equal(f.database.prepare("SELECT quantity FROM noon_inventory WHERE outcome = 'confirmed' ORDER BY fetched_at LIMIT 1").get().quantity, 0)
  } finally { f.close() }
})

test('retains completed batch snapshots and counts when a later batch request fails', async () => {
  const f = fixture(5)
  const manyWarehouses = Array.from({ length: 51 }, (_, index) => ({
    warehouseCode: `WH${String(index).padStart(3, '0')}`, displayName: `Warehouse ${index}`,
    fulfillmentSystemCode: 'FULFILLMENT-A', active: true,
  }))
  let batchNumber = 0
  let clock = Date.parse('2026-11-26T05:00:00.000Z')
  try {
    await assert.rejects(retrieveNoonInventory(f.repository, project, async () => ({
      readWarehouses: async () => manyWarehouses,
      readStock: async pairs => {
        batchNumber++
        if (batchNumber === 2) throw new NoonError(502, 'Temporary fixture failure.', undefined, 503)
        return parseStockResponse({ items: pairs.map(pair => ({ partner_sku: pair.partnerSku,
          warehouse_code: pair.warehouseCode, status: { status_code: 'OK' }, qty: 0,
          stock_updated_at: null, processing_time: null })) }, pairs)
      },
    }), async () => {}, () => clock++), /Temporary fixture failure/)
    assert.equal(batchNumber, 2)
    assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory').get().count, 200)
    assert.equal(f.database.prepare("SELECT count(*) AS count FROM noon_inventory WHERE outcome = 'confirmed' AND quantity = 0").get().count, 100)
    assert.equal(f.database.prepare("SELECT count(*) AS count FROM noon_inventory WHERE outcome = 'failed' AND quantity IS NULL AND status_code IS NULL").get().count, 100)
    const run = f.repository.readNoonInventoryRuns().items[0]
    assert.equal(run.status, 'failed')
    assert.equal(run.checkedSkuCount, 4)
    assert.equal(run.confirmedCount, 100)
    assert.equal(run.failedCount, 100)
    assert.equal(run.errorCode, 'upstream_http_error')
    assert.equal(f.database.prepare('SELECT count(DISTINCT run_id) AS count FROM noon_inventory').get().count, 1)
  } finally { f.close() }
})

test('keeps interrupted runs partial, then marks them recovered without deleting saved history', async () => {
  const f = fixture(1)
  const runStarted = '2026-11-26T06:00:00.000Z'
  const savedAt = '2026-11-26T06:01:00.000Z'
  const partialRunId = f.repository.startNoonInventoryRun(project, 0, runStarted)
  const pair = { partnerSku: 'SKU000', warehouseCode: 'WH-A' }
  const confirmed = parseStockResponse({ items: [{ partner_sku: pair.partnerSku,
    warehouse_code: pair.warehouseCode, status: { status_code: 'OK' }, qty: 0,
    stock_updated_at: null, processing_time: null }] }, [pair])[0]
  f.repository.saveNoonInventoryBatch(project, warehouses, [confirmed], savedAt, partialRunId)
  try {
    let partial = f.repository.readNoonInventoryRuns().items[0]
    assert.equal(partial.status, 'running')
    assert.equal(partial.checkedSkuCount, 1)
    assert.equal(partial.confirmedCount, 1)
    f.database.prepare('UPDATE noon_sample_limits SET next_run_at = 0 WHERE project_code = ?').run(project)
    const nextRun = await retrieveNoonInventory(f.repository, project, async () => ({
      readWarehouses: async () => [warehouses[0]],
      readStock: async requested => parseStockResponse({ items: requested.map(requestedPair => ({
        partner_sku: requestedPair.partnerSku, warehouse_code: requestedPair.warehouseCode,
        status: { status_code: 'OK' }, qty: 3, stock_updated_at: null,
      })) }, requested),
    }), async () => {}, () => Date.parse('2026-11-26T07:00:00.000Z'))
    assert.equal(nextRun.confirmed, 1)
    const runs = f.repository.readNoonInventoryRuns().items
    const recovered = runs.find(run => run.id === partialRunId)
    assert.equal(recovered.status, 'failed')
    assert.equal(recovered.errorCode, 'interrupted_run')
    assert.equal(recovered.checkedSkuCount, 1)
    assert.equal(recovered.confirmedCount, 1)
    assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory WHERE run_id = ?').get(partialRunId).count, 1)
    partial = f.repository.readNoonInventoryRuns().items.find(run => run.id === partialRunId)
    assert.equal(partial.confirmedCount, 1)
  } finally { f.close() }
})

test('preserves confirmed zero history when a later timestamp is invalid', () => {
  const f = fixture(1)
  try {
    const pair = { partnerSku: 'SKU000', warehouseCode: 'WH-A' }
    const confirmed = parseStockResponse({ items: [{ partner_sku: pair.partnerSku, warehouse_code: pair.warehouseCode,
      status: { status_code: 'OK' }, qty: 0, stock_updated_at: null }] }, [pair])[0]
    const invalid = parseStockResponse({ items: [{ partner_sku: pair.partnerSku, warehouse_code: pair.warehouseCode,
      status: { status_code: 'OK' }, qty: 8, stock_updated_at: 'not-a-date' }] }, [pair])[0]
    f.repository.saveNoonInventorySnapshot(project, [warehouses[0]], [confirmed], '2026-11-26T01:00:00.000Z')
    f.repository.saveNoonInventorySnapshot(project, [warehouses[0]], [invalid], '2026-11-26T02:00:00.000Z')
    assert.deepEqual(f.database.prepare(`
      SELECT quantity, outcome FROM noon_inventory ORDER BY fetched_at
    `).all().map(row => ({ quantity: row.quantity, outcome: row.outcome })),
    [{ quantity: 0, outcome: 'confirmed' }, { quantity: null, outcome: 'failed' }])
  } finally { f.close() }
})

test('reads every saved per-warehouse snapshot without collapsing history or null outcomes', () => {
  const f = fixture(1)
  try {
    const confirmed = parseStockResponse({ items: [{ partner_sku: 'SKU000', warehouse_code: 'WH-A',
      status: { status_code: 'OK' }, qty: 0, stock_updated_at: '2026-11-26T01:00:00.000Z' }] },
    [{ partnerSku: 'SKU000', warehouseCode: 'WH-A' }])[0]
    const unavailable = parseStockResponse({ items: [] }, [
      { partnerSku: 'SKU000', warehouseCode: 'WH-A' },
      { partnerSku: 'SKU000', warehouseCode: 'WH-B' },
    ])[1]
    f.repository.saveNoonInventorySnapshot(project, warehouses, [confirmed], '2026-11-26T01:00:00.000Z')
    f.repository.saveNoonInventorySnapshot(project, warehouses, [unavailable], '2026-11-26T02:00:00.000Z')

    const response = f.repository.readNoonInventorySnapshots()
    assert.equal(isInventorySnapshotsResponse(response), true)
    assert.deepEqual(response.items.map(({ partnerSku, warehouseCode, warehouseName,
      fulfillmentSystemCode, quantity, outcome, fetchedAt }) => ({ partnerSku, warehouseCode,
      warehouseName, fulfillmentSystemCode, quantity, outcome, fetchedAt })), [
      { partnerSku: 'SKU000', warehouseCode: 'WH-B', warehouseName: 'Warehouse B',
        fulfillmentSystemCode: 'OTHER-CODE', quantity: null, outcome: 'unavailable', fetchedAt: '2026-11-26T02:00:00.000Z' },
      { partnerSku: 'SKU000', warehouseCode: 'WH-A', warehouseName: 'Warehouse A',
        fulfillmentSystemCode: 'FBPI', quantity: 0, outcome: 'confirmed', fetchedAt: '2026-11-26T01:00:00.000Z' },
    ])
    assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory').get().count, 2)
    assert.equal(response.total, 2)
    assert.equal(isInventorySnapshotsResponse({ ...response, items: response.items.map(row =>
      row.outcome === 'confirmed' ? { ...row, quantity: null } : row) }), false)
  } finally { f.close() }
})

test('records a completed check with no targets and distinguishes it from never checked', async () => {
  const f = fixture(0)
  try {
    assert.deepEqual(f.repository.readNoonInventoryRuns().items, [])
    const summary = await retrieveNoonInventory(f.repository, project,
      async () => assert.fail('No session is needed without cached SKU targets.'), async () => {}, () => Date.parse('2026-11-26T03:00:00.000Z'))
    assert.equal(summary.testedListings, 0)
    const runs = f.repository.readNoonInventoryRuns()
    assert.equal(runs.items.length, 1)
    assert.equal(runs.items[0].status, 'completed')
    assert.equal(runs.items[0].checkedSkuCount, 0)
    assert.equal(runs.items[0].confirmedCount + runs.items[0].failedCount +
      runs.items[0].unavailableCount + runs.items[0].ambiguousCount, 0)
  } finally { f.close() }
})

test('paginates inventory snapshots and check runs in SQLite while retaining filters and totals', () => {
  const f = fixture(30)
  try {
    for (let index = 0; index < 30; index++) {
      f.repository.saveNoonInventorySnapshot(project, [warehouses[0]], [{
        partnerSku: `SKU${String(index).padStart(3, '0')}`, warehouseCode: 'WH-A', quantity: index,
        stockUpdatedAt: null, processingTime: null, outcome: 'confirmed', statusCode: 'OK',
      }], new Date(Date.parse('2026-11-26T01:00:00.000Z') + index * 1000).toISOString())
    }
    const filteredPage = f.repository.readNoonInventorySnapshots({
      limit: 5, offset: 2, search: 'SKU02', marketplace: 'Noon UAE',
    })
    assert.equal(filteredPage.total, 10)
    assert.equal(filteredPage.limit, 5)
    assert.equal(filteredPage.offset, 2)
    assert.equal(filteredPage.items.length, 5)
    assert.ok(filteredPage.items.every(row => row.partnerSku.includes('SKU02')))
    assert.deepEqual(f.repository.readNoonInventorySnapshots({
      limit: 5, offset: 2, search: 'SKU02', marketplace: 'Amazon UAE',
    }), { source: 'sqlite-inventory', items: [], total: 0, limit: 5, offset: 2 })

    const runIds = []
    for (let index = 0; index < 4; index++) {
      const startedAt = new Date(Date.parse('2026-11-26T02:00:00.000Z') + index * 1000).toISOString()
      const id = f.repository.startNoonInventoryRun(project, 0, startedAt)
      f.repository.completeNoonInventoryRun(id, startedAt, {
        confirmed: 0, unavailable: 0, failed: 0, ambiguous: 0,
      })
      runIds.push(id)
    }
    const runPage = f.repository.readNoonInventoryRuns({ limit: 2, offset: 1 })
    assert.equal(runPage.total, 4)
    assert.equal(runPage.items.length, 2)
    assert.deepEqual(runPage.items.map(run => run.id), [runIds[2], runIds[1]])
    assert.deepEqual(f.repository.readNoonInventoryRuns({ limit: 2, offset: 0, marketplace: 'Trendyol' }), {
      source: 'sqlite-inventory-runs', items: [], total: 0, limit: 2, offset: 0,
    })
  } finally { f.close() }
})

test('honors a stock API Retry-After by retaining the project cooldown', async () => {
  const f = fixture(1)
  const retryAt = Date.parse('2026-11-26T02:00:00.000Z')
  try {
    await assert.rejects(retrieveNoonInventory(f.repository, project, async () => ({
      readWarehouses: async () => { throw new NoonError(429, 'Noon rate limited the request.', 120, 429) },
      readStock: async () => assert.fail('Stock must not be queried after warehouse throttling.'),
    }), async () => {}, () => retryAt), /rate limited/)
    const until = f.database.prepare('SELECT next_run_at FROM noon_sample_limits WHERE project_code = ?').get(project).next_run_at
    assert.equal(until, retryAt + 120_000)
    assert.equal(f.database.prepare('SELECT count(*) AS count FROM noon_inventory').get().count, 0)
    const failedRun = f.repository.readNoonInventoryRuns().items[0]
    assert.equal(failedRun.status, 'failed')
    assert.equal(failedRun.checkedSkuCount, 0)
    assert.equal(failedRun.errorCode, 'upstream_http_error')
    assert.equal(failedRun.errorDetail, 'The inventory service returned HTTP 429.')
  } finally { f.close() }
})
