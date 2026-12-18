import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import express from 'express'
import supertest from 'supertest'
import { migrateCatalog } from '../dist/server/server/migrations.js'
import { openTrendyolRepository } from '../dist/server/server/trendyol/repository.js'
import { openTrendyolStockStore, stockMaximum } from '../dist/server/server/trendyol/stock-store.js'
import { trendyolStockRouter } from '../dist/server/server/trendyol/stock-router.js'
import { productResults } from '../dist/server/shared/product-results.js'

const origin = 'http://127.0.0.1:4310'
const checkedAt = '2025-01-01T00:00:00.000Z'
const auth = { sellerId: '1234567', environment: 'production', apiKey: 'fixture', apiSecret: 'fixture' }
process.env.SMARTHUB_TRENDYOL_UAE_SELLER_ID = auth.sellerId
const env = { SMARTHUB_TRENDYOL_LIVE_READS: 'true', SMARTHUB_TRENDYOL_UAE_WRITES: 'true',
  SMARTHUB_TRENDYOL_UAE_WRITE_MAX: '10', SMARTHUB_TRENDYOL_UAE_SELLER_ID: auth.sellerId }

test('Trendyol requires explicit UAE activation, read permission and a bounded quantity', () => {
  assert.equal(stockMaximum(env), 10)
  assert.equal(stockMaximum({}), undefined)
  for (const override of [{ SMARTHUB_TRENDYOL_LIVE_READS: 'false' }, { SMARTHUB_TRENDYOL_UAE_WRITES: 'false' },
    { SMARTHUB_AMAZON_ENV: 'sandbox' }, { SMARTHUB_TRENDYOL_UAE_WRITE_MAX: '-1' },
    { SMARTHUB_TRENDYOL_UAE_WRITE_MAX: '2.5' }, { SMARTHUB_TRENDYOL_UAE_SELLER_ID: '../other' }]) {
    assert.equal(stockMaximum({ ...env, ...override }), undefined)
  }
})

test('refuses writes and replacement for a different or unknown cached seller', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrateCatalog(db)
    const repository = openTrendyolRepository(db)
    const store = openTrendyolStockStore(db, 10, '1234567')
    const listing = { id: 1, contentId: 2, barcode: 'fixture', sellerSku: null, productMainId: null,
      title: 'Fixture', description: null, imageUrls: [], quantity: 1, salePrice: null, listPrice: null,
      stockModifiedAt: null, marketplaceUpdatedAt: null }
    repository.replaceApprovedListings([listing], checkedAt, '7654321')
    assert.equal(store.advertise(repository.readProducts())[0].writeMaximum, undefined)
    assert.throws(() => repository.replaceApprovedListings([], checkedAt, '1234567'), /different or unknown seller/)
    db.prepare('UPDATE trendyol_uae_sync SET seller_id = NULL').run()
    assert.equal(store.advertise(repository.readProducts())[0].writeMaximum, undefined)
    assert.throws(() => repository.replaceApprovedListings([], checkedAt, '1234567'), /different or unknown seller/)
  } finally {
    db.close()
  }
})

async function setup(t, scenario, quantity = 10) {
  const dir = await mkdtemp(join(tmpdir(), 'smart-stock-'))
  await mkdir(join(dir, 'SmartHub'))
  const db = new DatabaseSync(':memory:')
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })
  migrateCatalog(db)
  const repository = openTrendyolRepository(db)
  const store = openTrendyolStockStore(db, stockMaximum(env), auth.sellerId)
  const variant = { id: 3, contentId: 7, productMainId: null, barcode: '00123', sellerSku: 'shared',
    title: 'Fixture', description: 'Original', imageUrls: [], salePrice: 80, listPrice: 99, quantity: 2,
    stockModifiedAt: null, marketplaceUpdatedAt: null }
  repository.replaceApprovedListings([variant, { ...variant, id: 4, barcode: '00456' }], checkedAt, auth.sellerId)
  const body = { marketplace: 'Trendyol UAE', id: randomUUID(), listingId: 3, contentId: 7, barcode: '00123',
    checkedAt, confirmed: true, quantity }
  const calls = []
  let polls = 0
  let reads = 0
  const batchRequestId = 'fixture-batch'
  const transport = async (url, options) => {
    calls.push({ url: new URL(url), options })
    const path = new URL(url).pathname
    if (options.method === 'POST') {
      if (scenario === 'lost') throw new Error('timeout')
      if (scenario === 'throttle') return new Response(null, { status: 429, headers: { 'Retry-After': '120' } })
      return Response.json({ batchRequestId })
    }
    if (path.endsWith('/approved')) {
      reads++
      const row = { barcode: '00123', variantId: 3, supplierId: 1234567,
        stock: { quantity: polls && scenario !== 'mismatch' && (scenario !== 'delayed' || reads > 2) ? quantity : 2, lastModifiedDate: 1735689600000 } }
      if (scenario === 'wrong variant') row.variantId = 4
      if (scenario === 'wrong seller') row.supplierId = 22
      const variants = scenario === 'duplicate barcode' ? [row, row] : [row]
      return Response.json({ totalElements: 1, page: 0, content: [{ contentId: 7, variants }] })
    }
    polls++
    if (polls === 1 || scenario === 'pending') return Response.json({ batchRequestId, status: 'IN_PROGRESS' })
    const failed = scenario === 'rejected'
    return Response.json({ batchRequestId, batchRequestType: 'ProductInventoryUpdate', itemCount: 1,
      failedItemCount: failed ? 1 : 0, items: [{ requestItem: { quantity,
        barcode: scenario === 'wrong batch' ? '00456' : '00123' }, status: failed ? 'FAILED' : 'SUCCESS',
        failureReasons: failed ? ['fixture'] : [] }] })
  }
  const app = express()
  app.use('/api/trendyol', trendyolStockRouter(store, [origin], async () => auth, transport, async () => {}, dir))
  const post = (change = {}, from = origin) => supertest(app).post('/api/trendyol/stock')
    .set('Origin', from).send({ ...body, ...change })
  const products = () => store.advertise(repository.readProducts())
  return { db, calls, post, products, dir }
}

for (const quantity of [10, 0]) {
  test('Trendyol confirms only the intended variant and preserves prices / ' + quantity, async t => {
    const { db, calls, post, products } = await setup(t, 'confirmed', quantity)
    const before = products()
    assert.equal(before[0].writeMaximum, 10)
    const responses = await Promise.all([post(), post({ id: randomUUID() })])
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
    assert.deepEqual(responses.find(r => r.status === 200).body, { state: 'confirmed', quantity })
    assert.deepEqual(calls.map(c => c.options.method), ['GET', 'POST', 'GET', 'GET', 'GET'])
    for (const { url, options } of calls) {
      assert.equal(url.origin, 'https://apigw.trendyol.com')
      assert.equal(options.headers.storeFrontCode, 'AE')
      assert.equal(options.redirect, 'error')
      if (url.pathname.endsWith('/approved')) assert.equal(url.searchParams.get('barcode'), '00123')
    }
    assert.equal(calls[1].url.pathname, '/integration/inventory/sellers/1234567/products/price-and-inventory')
    assert.deepEqual(JSON.parse(calls[1].options.body), { items: [{ barcode: '00123', quantity }] })
    assert.equal(calls[2].url.pathname, '/integration/product/sellers/1234567/products/batch-requests/fixture-batch')
    const after = products()
    assert.deepEqual(after[1], before[1])
    assert.equal(after[0].quantity, quantity)
    assert.equal(after[0].salePrice, 80)
    assert.equal(after[0].listPrice, 99)
    assert.equal(after[0].lastFetchedAt, checkedAt)
    assert.notEqual(after[0].stockFetchedAt, checkedAt)
    assert.equal(after[0].writeMaximum, quantity === 0 ? 10 : undefined)
    const { matches, counts } = productResults(after, new Map(), 'all')
    assert.equal(matches[0].id, quantity === 0 ? 3 : 4)
    assert.equal(counts.low, 1)
    assert.equal(counts.out, quantity === 0 ? 1 : 0)
    assert.equal(db.prepare('SELECT batch_id FROM trendyol_uae_stock_operations').get().batch_id, 'fixture-batch')
    await post().expect(409)
  })
}

test('rejects unconfirmed, wrong-origin, invalid, stale or mismatched targets before any request', async t => {
  const { post, calls } = await setup(t)
  await post({}, 'https://example.invalid').expect(403)
  for (const change of [{ confirmed: false }, { quantity: 11 }, { quantity: -1 }, { quantity: 1.2 },
    { quantity: '2' }, { marketplace: 'Noon UAE' }]) await post(change).expect(400)
  for (const change of [{ listingId: 4 }, { barcode: '00456' }, { contentId: 1 }, { checkedAt: 'stale' }]) {
    await post(change).expect(409)
  }
  assert.equal(calls.length, 0)
})

for (const scenario of ['wrong variant', 'wrong seller', 'duplicate barcode', 'rejected', 'lost', 'pending',
  'mismatch', 'wrong batch', 'throttle']) {
  test('Trendyol retains confirmed quantity / ' + scenario, async t => {
    const { post, calls, products, db, dir } = await setup(t, scenario)
    const response = await post()
    const preflight = ['wrong variant', 'wrong seller', 'duplicate barcode'].includes(scenario)
    const expected = preflight || scenario === 'rejected' ? 'failed' : 'uncertain'
    assert.equal(response.body.state, expected)
    assert.equal(db.prepare('SELECT state FROM trendyol_uae_stock_operations').get().state, expected)
    assert.equal(products()[0].quantity, 2)
    assert.equal(products()[0].stockFetchedAt, checkedAt)
    assert.equal(calls.filter(c => c.options.method === 'POST').length, preflight ? 0 : 1)
    if (scenario === 'pending') assert.equal(calls.length, 7)
    if (scenario === 'throttle') {
      const until = await readFile(join(dir, 'SmartHub', 'trendyol-1234567-product-read.cooldown'), 'utf8')
      assert.ok(Number(until) > Date.now() + 110000)
    }
    if (expected === 'uncertain') {
      assert.equal(products()[0].writeMaximum, undefined)
      await post({ id: randomUUID() }).expect(409)
    }
  })
}

test('a delayed read-back repeats only the verification GET', async t => {
  const { post, calls, products } = await setup(t, 'delayed')
  assert.equal((await post()).body.state, 'confirmed')
  assert.equal(products()[0].quantity, 10)
  assert.deepEqual(calls.map(c => c.options.method), ['GET', 'POST', 'GET', 'GET', 'GET', 'GET'])
})
