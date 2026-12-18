import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository, openNoonInventoryDiagnosticReader } from '../dist/server/server/catalog-repository.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { diagnoseStockResponse } from '../dist/server/server/noon/stock-diagnostics.js'

test('reports field types and counts without returning response values or identifiers', () => {
  const requested = [
    { partnerSku: 'private-sku-a', warehouseCode: 'private-warehouse-a' },
    { partnerSku: 'private-sku-b', warehouseCode: 'private-warehouse-b' },
  ]
  const response = { items: [
    { partner_sku: 'private-sku-a', warehouse_code: 'private-warehouse-a',
      status: { status_code: 'OK', message: 'private message' }, qty: 0,
      processing_time: 17, stock_updated_at: 'private timestamp' },
    { partner_sku: 'private-sku-b', warehouse_code: 'private-warehouse-b',
      status: { status_code: 'NOT_FOUND', message: 'private response detail' } },
  ] }
  const result = diagnoseStockResponse(response, requested)
  assert.deepEqual(result, {
    requestedPairs: 2, responseItems: 2, validItems: 0, apiErrorItems: 1,
    unmatchedItems: 0, duplicateItems: 0, missingPairs: 0,
    stockUpdatedAtStructures: [
      { actualJsonType: 'missing', count: 1 },
      { actualJsonType: 'string', count: 1 },
    ],
    validationFailures: [
      { field: 'processing_time', expectedType: 'string or null', actualJsonType: 'number', count: 1 },
      { field: 'stock_updated_at', expectedType: 'date-time string or null', actualJsonType: 'string', count: 1 },
    ],
  })
  const serialized = JSON.stringify(result)
  for (const privateValue of ['private-sku-a', 'private-warehouse-a', 'private message',
    'private response detail', 'private timestamp', 'NOT_FOUND']) {
    assert.equal(serialized.includes(privateValue), false)
  }
})

test('distinguishes malformed response shapes from API item errors', () => {
  assert.deepEqual(diagnoseStockResponse({ items: 'private payload' }, []), {
    requestedPairs: 0, responseItems: 0, validItems: 0, apiErrorItems: 0,
    unmatchedItems: 0, duplicateItems: 0, missingPairs: 0,
    stockUpdatedAtStructures: [],
    validationFailures: [{ field: 'items', expectedType: 'array', actualJsonType: 'string', count: 1 }],
  })
  assert.equal(diagnoseStockResponse({ items: [{ status: { status_code: 'DENIED' } }] }, []).apiErrorItems, 0)
  assert.deepEqual(diagnoseStockResponse({ items: [{ status: { status_code: 'DENIED' } }] }, [
    { partnerSku: 'sku', warehouseCode: 'warehouse' },
  ]), {
    requestedPairs: 1, responseItems: 1, validItems: 0, apiErrorItems: 0,
    unmatchedItems: 0, duplicateItems: 0, missingPairs: 1,
    stockUpdatedAtStructures: [],
    validationFailures: [
      { field: 'partner_sku', expectedType: 'string', actualJsonType: 'missing', count: 1 },
      { field: 'warehouse_code', expectedType: 'string', actualJsonType: 'missing', count: 1 },
    ],
  })
})

test('reports a successful-status item with invalid quantity by type only', () => {
  const result = diagnoseStockResponse({ items: [{ partner_sku: 'private-sku', warehouse_code: 'private-wh',
    status: { status_code: 'OK' }, qty: 'zero' }] }, [{ partnerSku: 'private-sku', warehouseCode: 'private-wh' }])
  assert.deepEqual(result.validationFailures, [{ field: 'qty', expectedType: 'nonnegative int32 number',
    actualJsonType: 'string', count: 1 }])
  assert.equal(JSON.stringify(result).includes('private-sku'), false)
  assert.equal(JSON.stringify(result).includes('private-wh'), false)
  assert.equal(JSON.stringify(result).includes('zero'), false)
})

test('treats JSON null separately and diagnoses only invalid non-null timestamps', () => {
  const pair = [{ partnerSku: 'private-sku', warehouseCode: 'private-wh' }]
  const row = stockUpdatedAt => ({ items: [{ partner_sku: 'private-sku', warehouse_code: 'private-wh',
    status: { status_code: 'OK' }, qty: 0, processing_time: null, stock_updated_at: stockUpdatedAt }] })

  for (const timestamp of [null, '2026-11-26T01:00:00.000Z']) {
    const result = diagnoseStockResponse(row(timestamp), pair)
    assert.equal(result.validItems, 1)
    assert.deepEqual(result.validationFailures, [])
  }

  const invalid = diagnoseStockResponse(row('not-a-date'), pair)
  assert.deepEqual(invalid.validationFailures, [{ field: 'stock_updated_at',
    expectedType: 'date-time string or null', actualJsonType: 'string', count: 1 }])

  assert.deepEqual(diagnoseStockResponse({ items: null }, pair).validationFailures, [{
    field: 'items', expectedType: 'array', actualJsonType: 'null', count: 1,
  }])
  for (const result of [invalid, diagnoseStockResponse(row(null), pair)]) {
    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes('private-sku'), false)
    assert.equal(serialized.includes('private-wh'), false)
    assert.equal(serialized.includes('not-a-date'), false)
  }
})

test('reports timestamp null, array and object structure without values or identifiers', () => {
  const values = [null, [], { seconds: 123, nanos: 456, note: 'private value' }]
  const response = { items: values.map((stock_updated_at, index) => ({
    partner_sku: `private-sku-${index}`, warehouse_code: `private-wh-${index}`,
    status: { status_code: 'OK' }, qty: 0, stock_updated_at,
  })) }
  const requested = values.map((_, index) => ({
    partnerSku: `private-sku-${index}`, warehouseCode: `private-wh-${index}`,
  }))
  const result = diagnoseStockResponse(response, requested)
  assert.deepEqual(result.stockUpdatedAtStructures, [
    { actualJsonType: 'array', count: 1 },
    { actualJsonType: 'null', count: 1 },
    { actualJsonType: 'object', count: 1, properties: [
      { name: 'nanos', actualJsonType: 'number' },
      { name: 'note', actualJsonType: 'string' },
      { name: 'seconds', actualJsonType: 'number' },
    ] },
  ])
  const serialized = JSON.stringify(result)
  for (const privateValue of ['private-sku', 'private-wh', 'private value', '123', '456']) {
    assert.equal(serialized.includes(privateValue), false)
  }
})

test('reads at most five cached identities through a SQLite read-only connection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-stock-diagnostic-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const db = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  try {
    const lines = ['partner_sku,psku_code,noon_status', ...Array.from({ length: 8 }, (_, index) => `SKU${index},P${index},live`)]
    repository.noonImports.importReport('diagnostic-project', 'ae',
      parseCatalogReport(Buffer.from(lines.join('\n'))), '2026-11-26T00:00:00.000Z')
    const before = db.prepare('SELECT count(*) AS count FROM noon_inventory').get().count
    const version = db.prepare('PRAGMA user_version').get().user_version
    const reader = openNoonInventoryDiagnosticReader()
    try {
      assert.equal(reader.listNoonInventoryTargets('diagnostic-project', 99).length, 5)
    } finally { reader.close() }
    assert.equal(db.prepare('SELECT count(*) AS count FROM noon_inventory').get().count, before)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, version)
  } finally {
    db.close()
    repository.close()
  }
})
