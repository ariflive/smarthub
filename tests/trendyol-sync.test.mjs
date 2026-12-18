import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import express from 'express'
import supertest from 'supertest'
import { migrateCatalog } from '../dist/server/server/migrations.js'
import { openTrendyolRepository } from '../dist/server/server/trendyol/repository.js'
import { syncTrendyolUae } from '../dist/server/server/trendyol/sync.js'
import { createTrendyolRefreshRouter } from '../dist/server/server/trendyol/router.js'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { openReadOnlyCatalogRepository } from '../dist/server/server/readonly-catalog.js'
import { filterCachedProducts, isCachedProductsResponse } from '../dist/server/shared/cached-products.js'
import { isTrendyolSyncStatus } from '../dist/server/shared/trendyol-sync.js'

const credentials = { sellerId: '1234567', environment: 'production', apiKey: 'fixture', apiSecret: 'fixture' }
process.env.SMARTHUB_TRENDYOL_UAE_SELLER_ID = credentials.sellerId
const cooldownFilename = 'trendyol-1234567-product-read.cooldown'

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smarthub-trendyol-sync-'))
  const database = new DatabaseSync(':memory:')
  t.after(async () => {
    database.close()
    await rm(directory, { recursive: true, force: true })
  })
  migrateCatalog(database)
  return { directory, repository: openTrendyolRepository(database) }
}

function content(id, quantity = 0) {
  return {
    contentId: id,
    productMainId: `model-${id}`,
    title: `Fixture product ${id}`,
    description: 'Fixture description',
    images: [{ url: '/fixture/image.jpg' }, { url: 'https://example.invalid/second.jpg' }],
    variants: [{
      variantId: id,
      supplierId: 1234567,
      stockCode: 'shared-sku',
      barcode: `barcode-${id}`,
      stock: { quantity, lastModifiedDate: null },
      price: { salePrice: 24.5, listPrice: 30 },
    }],
  }
}

test('imports paginated Product V2 data, keeps variant identity and preserves zero stock', async (t) => {
  const { directory, repository } = await setup(t)
  const progress = []
  const first = Array.from({ length: 100 }, (_, index) => content(index + 1))
  const last = content(101, 12)
  last.variants.push({ ...last.variants[0], variantId: 102, barcode: 'other-barcode', stockCode: undefined, stock: null })
  const pages = [first, [last]]
  const pause = t.mock.fn(async () => {})
  let nextPage = 0
  const request = t.mock.fn(async (url, options) => {
    const page = nextPage++
    assert.match(url, new RegExp(`/products/approved\\?supplierId=1234567&size=100&page=${page}$`))
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.storeFrontCode, 'AE')
    assert.equal(options.headers['Accept-Language'], 'en')
    return Response.json({ totalElements: 101, page, content: pages[page] })
  })
  assert.equal(await syncTrendyolUae(repository, credentials, directory, value => progress.push(value), request, pause), 102)
  assert.deepEqual(progress, [{ processed: 100, total: 101 }, { processed: 101, total: 101 }])
  assert.equal(pause.mock.calls[0].arguments[0], 1000)
  const products = repository.readProducts()
  assert.equal(isCachedProductsResponse({ source: 'sqlite-cache', products }), true)
  assert.equal(products[0].imageUrl, 'https://cdn.dsmcdn.com/fixture/image.jpg')
  assert.equal(products[0].quantity, 0)
  assert.equal(products[0].salePrice, 24.5)
  assert.equal(products[0].listPrice, 30)
  assert.equal(products[0].sellerSku, 'shared-sku')
  assert.equal(products[101].sellerSku, null)
  assert.equal(products[101].barcode, 'other-barcode')
  assert.equal(products[101].quantity, null)
  assert.equal(products[101].stockFetchedAt, null)
  assert.equal(filterCachedProducts(products, 'Trendyol', 'barcode-101', true, 'ae')[0].quantity, 12)
  assert.equal(filterCachedProducts(products, 'Amazon', '', true, 'ae').length, 0)
})

test('uses the next-page token past the offset range', async (t) => {
  const { directory, repository } = await setup(t)
  let nextPage = 0
  const request = t.mock.fn(async url => {
    const query = new URL(url).searchParams
    const index = nextPage++
    const rows = index < 100 ? 100 : 1
    assert.equal(query.get('page'), index < 100 ? String(index) : null)
    assert.equal(query.get('nextPageToken'), index < 100 ? null : 'fixture-token')
    return Response.json({ page: index, totalElements: 10_001, nextPageToken: 'fixture-token',
      content: Array.from({ length: rows }, (_, offset) => content(index * 100 + offset + 1)) })
  })
  assert.equal(await syncTrendyolUae(repository, credentials, directory, () => {}, request, async () => {}), 10_001)
  assert.equal(request.mock.callCount(), 101)
})

test('keeps the snapshot on an incomplete refresh and preserves previous stock when quantity is absent', async (t) => {
  const { directory, repository } = await setup(t)
  const approved = async () => Response.json({ page: 0, totalElements: 2, content: [content(1, 7), content(2)] })
  await syncTrendyolUae(repository, credentials, directory, () => {}, approved)
  const previous = repository.readProducts()
  const lastSuccess = repository.lastSuccessfulAt()
  await writeFile(join(directory, cooldownFilename), '0')
  const incomplete = async () => Response.json({ page: 0, totalElements: 2, content: [content(1)] })
  await assert.rejects(syncTrendyolUae(repository, credentials, directory, () => {}, incomplete), /incomplete or inconsistent/)
  assert.deepEqual(repository.readProducts(), previous)
  assert.equal(repository.lastSuccessfulAt(), lastSuccess)

  await writeFile(join(directory, cooldownFilename), '0')
  const updated = async () => Response.json({ page: 0, totalElements: 1, content: [content(1, null)] })
  await syncTrendyolUae(repository, credentials, directory, () => {}, updated)
  const [row] = repository.readProducts()
  assert.equal(repository.readProducts().length, 1)
  assert.equal(row.quantity, 7)
  assert.equal(row.stockFetchedAt, previous[0].stockFetchedAt)

  await writeFile(join(directory, cooldownFilename), '0')
  const empty = async () => Response.json({ page: 0, totalElements: 0, content: [] })
  assert.equal(await syncTrendyolUae(repository, credentials, directory, () => {}, empty), 0)
  assert.deepEqual(repository.readProducts(), [])
  assert.ok(repository.lastSuccessfulAt())
})

test('refresh router requires opt-in and same origin, and exposes progress while blocking duplicate refreshes', async (t) => {
  const { repository } = await setup(t)
  const origin = 'http://127.0.0.1:4310'
  let finish
  const running = new Promise(resolve => { finish = resolve })
  const sync = t.mock.fn(async (_repository, _credentials, _directory, report) => {
    report({ processed: 1, total: 2 })
    return running
  })
  const app = express()
  app.use('/disabled', createTrendyolRefreshRouter(repository, [origin], false, async () => credentials, sync))
  app.use('/refresh', createTrendyolRefreshRouter(repository, [origin], true, async () => credentials, sync))
  const client = supertest(app)
  await client.post('/disabled').set('Origin', origin).expect(403)
  await client.post('/refresh').set('Origin', 'https://example.invalid').expect(403)
  await client.post('/refresh').set('Origin', origin).set('Sec-Fetch-Site', 'cross-site').expect(403)
  assert.equal(sync.mock.callCount(), 0)
  await client.post('/refresh').set('Origin', origin).expect(202)
  const pending = (await client.post('/refresh').set('Origin', origin).expect(409)).body
  assert.equal(isTrendyolSyncStatus(pending), true)
  assert.deepEqual(pending.progress, { processed: 1, total: 2 })
  finish(2)
  const result = (await client.get('/refresh').expect(200)).body
  assert.equal(result.state, 'succeeded')
  assert.equal(result.listingCount, 2)
  assert.equal(sync.mock.callCount(), 1)
})

test('the Production snapshot is visible through the read-only catalogue after restart', async (t) => {
  const { directory } = await setup(t)
  const originalDataDir = process.env.SMARTHUB_DATA_DIR
  process.env.SMARTHUB_DATA_DIR = directory
  t.after(() => {
    if (originalDataDir === undefined) delete process.env.SMARTHUB_DATA_DIR
    else process.env.SMARTHUB_DATA_DIR = originalDataDir
  })
  const catalog = openCatalogRepository()
  try {
    const request = async () => Response.json({ page: 0, totalElements: 1, content: [content(1, 3)] })
    await syncTrendyolUae(catalog.trendyol, credentials, directory, () => {}, request)
    assert.equal(catalog.readCachedProducts().products[0].quantity, 3)
  } finally {
    catalog.close()
  }
  const readOnly = openReadOnlyCatalogRepository()
  try {
    assert.equal(readOnly.readCachedProducts().products[0].quantity, 3)
    assert.ok(readOnly.trendyolLastSuccessfulAt())
  } finally {
    readOnly.close()
  }
})
