import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import express from 'express'
import supertest from 'supertest'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { openNoonProductSession } from '../dist/server/server/noon/client.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { createNoonImageRouter } from '../dist/server/server/noon/image-cache.js'
import { syncNoonMetadata } from '../dist/server/server/noon/metadata-sync.js'
import { isCachedProductsResponse } from '../dist/server/shared/cached-products.js'

const project = 'fixture-project'
const url = 'https://f.nooncdn.com/p/fixture.png'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64')

test('enriches only latest Production members and serves cached report content without marketplace reads', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-noon-production-metadata-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repo = openCatalogRepository()
  const sql = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  t.after(() => { sql.close(); repo.close() })
  let now = Date.now()
  const time = () => new Date(now).toISOString()
  const report = input => parseCatalogReport(Buffer.from(input))
  repo.noonImports.importReport(project, 'ae', report(
    'partner_sku,noon_status,title,description,image_url\n' +
    'A,live,,Existing description,' + url + '\nB,live,Keep this title,,\nC,live,,,https://f.nooncdn.com/excluded.png',
  ), time())
  assert.equal(repo.reserveNoonSample(project, now), true)
  repo.noonImports.importReport(project, 'ae', report('partner_sku,noon_status\nA,live\nB,live'),
    time(), { exportCode: 'confirmed-export', reservationUntil: now + 60_000 })
  now += 61_000
  repo.saveNoonSample(project, {
    partnerSku: 'A', noonProductId: 'fixture-id', title: 'Fixture offer',
    listingStatus: true, stockQuantity: 7, lastFetchedAt: time(),
  })
  const membership = () => sql.prepare('SELECT * FROM noon_catalog_import_members ORDER BY partner_sku').all()
  const originalMembers = membership()
  const originalStock = sql.prepare('SELECT * FROM noon_product_samples').all()
  const credentials = { keyId: 'fixture-key', projectCode: project,
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }) }
  const offers = []
  const result = await syncNoonMetadata(repo, project,
    () => openNoonProductSession(credentials, repo.noonRequests(project), async (input, init) => {
      const target = new URL(input)
      assert.equal(target.origin, 'https://noon-api-gateway.noon.partners')
      if (target.pathname.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'fixture=noon' } })
      assert.equal(init.headers.Cookie, 'fixture=noon')
      assert.match(target.pathname, /^\/offer\/v1\/product\/[AB]$/)
      const sku = target.pathname.at(-1)
      offers.push(sku)
      return Response.json({ partner_sku: sku, sku: 'N-' + sku, title: 'Offer title ' + sku,
        offers: [{ country_code: 'ae', active_net_stock: 999 }] })
    }), async ms => { now += ms }, () => now, { productionOnly: true })
  assert.deepEqual(offers, ['A', 'B'])
  assert.equal(result.enriched, 2)
  assert.equal(repo.enrichNoonListing(project, 'C', { title: 'Excluded', noonSku: 'N-C' }, time(), true), false)
  assert.deepEqual(membership(), originalMembers)
  assert.deepEqual(sql.prepare('SELECT * FROM noon_product_samples').all(), originalStock)
  assert.deepEqual(repo.listNoonProductionImageUrls(project).map(image => image.url), [url])

  assert.equal(await repo.noonImageCache.store(url, async (input, init) => {
    assert.equal(input.href, url)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'manual')
    assert.equal(init.headers, undefined)
    return new Response(png)
  }), 'downloaded')
  assert.equal(await repo.noonImageCache.store(url, () => assert.fail('Cached image was requested again')), 'cached')
  const products = repo.readCachedProducts()
  assert.ok(isCachedProductsResponse(products))
  const [listingA, listingB] = ['A', 'B'].map(sku => products.products.find(product => product.partnerSku === sku))
  assert.equal(listingA.title, 'Offer title A')
  assert.equal(listingB.title, 'Keep this title')
  assert.equal(listingA.description, 'Existing description')
  assert.equal(listingA.quantity, 7)
  assert.match(listingA.cachedImageUrl, /^\/api\/noon\/cached-images\/[a-f0-9]{64}$/)
  const app = express()
  app.use(createNoonImageRouter(repo.noonImageCache))
  await supertest(app).get(listingA.cachedImageUrl).expect(200)
    .expect('Content-Type', 'image/png').expect('X-Content-Type-Options', 'nosniff')
})

test('image caching rejects untrusted URLs and unsupported or oversized responses', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-noon-image-cache-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repo = openCatalogRepository()
  t.after(() => repo.close())
  for (const input of ['http://f.nooncdn.com/image.png', 'https://f.nooncdn.com.example.test/a',
    'http://z.nooncdn.com/a', 'https://z.nooncdn.com.example.test/a', 'https://other.nooncdn.com/a',
    'https://name@z.nooncdn.com/a', 'https://z.nooncdn.com:8443/a', 'https://name@f.nooncdn.com/a', 'https://127.0.0.1/a']) {
    assert.equal(await repo.noonImageCache.store(input, () => assert.fail('Untrusted image was requested')), 'unsupported')
  }
  assert.equal(await repo.noonImageCache.store(url, async () =>
    new Response('<svg onload="alert(1)"/>')), 'failed')
  assert.equal(await repo.noonImageCache.store(url, async () =>
    new Response(new Uint8Array(5 * 1024 * 1024 + 1))), 'failed')
  assert.equal(repo.noonImageCache.urlFor(url), null)
})
