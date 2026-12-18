import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterCachedProducts } from '../dist/server/shared/cached-products.js'
import { productResults, stockFilters } from '../dist/server/shared/product-results.js'

const time = '2026-01-01T00:00:00Z'
const products = [4, 0, 1, 3, null, 2].map((quantity, id) => ({
  id, marketplace: 'Trendyol UAE', title: 'Item ' + id, sellerSku: 'SKU-' + id,
  quantity, salePrice: quantity, lastFetchedAt: time,
}))
const ids = rows => rows.map(product => product.id)
const stock = new Map()

test('stock buckets count matching rows before filtering and pagination', () => {
  assert.deepEqual(stockFilters.map(item => item.value), ['all', 'low', 'out', 'normal', 'unavailable'])
  const counts = { all: 6, out: 1, low: 3, normal: 1, unavailable: 1 }
  for (const [filter, expected] of Object.entries({
    all: [1, 2, 5, 3, 0, 4], out: [1], low: [2, 5, 3], normal: [0], unavailable: [4],
  })) {
    const result = productResults(products, stock, filter)
    assert.deepEqual(result.counts, counts)
    assert.deepEqual(ids(result.matches), expected)
  }
  assert.deepEqual(ids(productResults(products, stock, 'all', 'stockDesc').matches), [0, 3, 5, 2, 1, 4])
  const selected = filterCachedProducts(products, 'Trendyol', 'SKU-3', true, 'ae', null)
  assert.deepEqual(productResults(selected, stock).counts, { ...counts, all: 1, low: 1, out: 0, normal: 0, unavailable: 0 })
})

test('uses the selected UAE warehouse, KSA and Amazon with no UAE offer fallback', () => {
  const warehouse = { warehouseCode: 'WH-OTHER', warehouseActive: true, confirmedAt: time, quantity: 1 }
  const noon = { id: 8, marketplace: 'Noon UAE', quantity: 0, warehouseStock: [warehouse] }
  const listings = [noon, { ...noon, id: 9, warehouseStock: [warehouse, { ...warehouse, warehouseCode: 'WH-PRIMARY', selectedForUae: true, quantity: 4 }] },
    { ...noon, id: 10, marketplace: 'Noon KSA', warehouseStock: [{ ...warehouse, warehouseCode: 'KSA' }] },
    { id: 11, marketplace: 'Amazon UAE' }]
  assert.deepEqual(ids(productResults(listings, new Map([[11, 0]]), 'all').matches), [11, 10, 9, 8])
})

test('prices sort within currencies, with missing values last in both directions', () => {
  const mixed = [...products, { id: 6, marketplace: 'Noon KSA', salePrice: 1 },
    { id: 7, marketplace: 'Noon KSA', salePrice: 3 }]
  assert.deepEqual(ids(productResults(mixed, stock, 'all', 'priceAsc').matches), [1, 2, 5, 3, 0, 6, 7, 4])
  assert.deepEqual(ids(productResults(mixed, stock, 'all', 'priceDesc').matches), [0, 3, 5, 2, 1, 7, 6, 4])
})

test('missing names and dates sort last and equal values use consistent secondary order', () => {
  const rows = [{ ...products[0], title: ' ', lastFetchedAt: null },
    { ...products[1], title: 'Item 10', marketplaceUpdatedAt: '2026-02-01T00:00:00Z' },
    { ...products[2], title: 'Item 2' }, { ...products[2], id: 3, title: 'Item 2' }]
  for (const [sort, expected] of Object.entries({ nameAsc: [2, 3, 1, 0], nameDesc: [1, 2, 3, 0], recent: [1, 2, 3, 0] })) {
    assert.deepEqual(ids(productResults([...rows].reverse(), stock, 'all', sort).matches), expected)
  }
})

test('initial selection includes only 1-3 units across stores in ascending quantity order', () => {
  const noon = { id: 10, marketplace: 'Noon UAE', productionConfirmedAt: time, partnerSku: 'lamp-UAE',
    warehouseStock: [{ warehouseCode: 'WH-PRIMARY', selectedForUae: true, warehouseActive: true, confirmedAt: time, quantity: 2 }] }
  const ksa = { ...noon, marketplace: 'Noon KSA', id: 11, partnerSku: 'lamp-KSA',
    warehouseStock: [{ warehouseCode: 'KSA', warehouseActive: true, confirmedAt: time, quantity: 1 }] }
  const amazon = { id: 12, marketplace: 'Amazon UAE', sellerSku: 'lamp-amazon' }
  const rows = [amazon, noon, ksa, ...products]
  const quantities = new Map([[12, 3]])
  const result = productResults(filterCachedProducts(rows, '', '', true, '', null), quantities)
  assert.deepEqual(ids(result.matches), [2, 11, 5, 10, 3, 12])
  assert.deepEqual(result.counts, { all: 9, low: 6, out: 1, normal: 1, unavailable: 1 })
  const search = filterCachedProducts(rows, 'Noon', 'lamp', true, 'ae', null)
  assert.deepEqual(ids(productResults(search, quantities).matches), [10])
})
