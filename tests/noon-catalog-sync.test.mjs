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
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { catalogSyncFailure, refreshNoonProductionCatalog, syncNoonProductionCatalog } from '../dist/server/server/noon/catalog-sync.js'
import { createNoonCatalogRefreshRouter } from '../dist/server/server/noon/catalog-refresh-router.js'
import { syncNoonProduction } from '../dist/server/server/noon/production-sync.js'
import { syncNoonPricing } from '../dist/server/server/noon/pricing.js'
import { openNoonImportStore } from '../dist/server/server/noon/catalog-import.js'
import { migrateCatalog } from '../dist/server/server/migrations.js'
import { migrateNoonCatalogMembership, prepareNoonCachedProducts } from '../dist/server/server/noon/catalog-membership.js'
import { filterCachedProducts } from '../dist/server/shared/cached-products.js'
import { isNoonCatalogRefreshStatus } from '../dist/server/shared/noon.js'

const project = 'fixture-project'
const noonUaeKsaProject = project
process.env.SMARTHUB_NOON_KSA_PROJECT = noonUaeKsaProject
const credentials = {
  keyId: 'fixture-key', projectCode: project,
  privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
}
const exportCode = 'fixture-export'
const signedUrl = 'https://storage.googleapis.com/test/report?signature=fixture'
const first = '2026-01-01T00:00:00.000Z'
const csv = 'partner_sku,noon_status,title\nA,live,\nB,live,New item'
const liveExport = code => ({
  export_code: code, project_code: project, export_category_code: 'noon_catalog_catalogexport',
  params: JSON.stringify({ country: 'ae', noon_status: 'live' }),
})

function fixture(t) {
  process.env.SMARTHUB_DATA_DIR = mkdtempSync(join(tmpdir(), 'smarthub-noon-sync-'))
  const store = openCatalogRepository()
  const sql = new DatabaseSync(join(process.env.SMARTHUB_DATA_DIR, 'smarthub.sqlite'))
  t.after(() => { sql.close(); store.close() })
  store.noonImports.importReport(project, 'ae', parseCatalogReport(Buffer.from(
    'partner_sku,title,description,image_url\nA,Enriched,Description,https://images.example.com/a\nC,Keep me,,',
  )), first)
  return { store, sql }
}

test('retains confirmed prices across failed and ambiguous pricing reads in the same store', async t => {
  const { store } = fixture(t)
  const report = parseCatalogReport(Buffer.from(csv))
  const importedAt = '2026-01-02T00:00:00.000Z'
  const now = Date.now()
  assert.equal(store.reserveNoonSample(project, now), true)
  const reservationUntil = now + 60_000
  store.noonImports.importReport(project, 'ae', report, importedAt, { exportCode: 'prices-ae', reservationUntil })
  store.noonImports.importReport(project, 'sa', report, importedAt, { exportCode: 'prices-sa', reservationUntil })
  const checkedAt = '2026-01-03T00:00:00.000Z'
  const price = (sku, country, amount) => ({ partner_sku: sku, country_code: country, price: amount,
    status: { status_id: 0, status_code: 'OK' } })
  const run = (country, readPricing, timestamp = checkedAt) => syncNoonPricing(store, project, country,
    'prices-' + country, async () => ({ readPricing }), () => Date.parse(timestamp), () => {})
  assert.deepEqual(await run('ae', async () => ({ items: [price('A', 'ae', 0), price('B', 'ae', 16)] })),
    { priceConfirmed: 2, priceUnconfirmed: 0 })
  await run('sa', async () => ({ items: [price('A', 'sa', 28), price('B', 'sa', 31)] }))
  const before = store.readCachedProducts().products
  assert.equal(before.find(row => row.storeCountry === 'ae' && row.partnerSku === 'A').salePrice, 0)
  assert.equal(before.find(row => row.storeCountry === 'sa' && row.partnerSku === 'A').salePrice, 28)
  assert.deepEqual(await run('ae', async () => { throw new Error('fixture transport failure') }),
    { priceConfirmed: 0, priceUnconfirmed: 2 })
  assert.deepEqual(await run('ae', async () => ({ items: [
    price('A', 'ae', 44), price('A', 'ae', 45), price('B', 'sa', 19), price('C', 'ae', 5),
  ] }), '2026-01-04T00:00:00.000Z'), { priceConfirmed: 0, priceUnconfirmed: 2 })
  assert.deepEqual(store.readCachedProducts().products, before)
  assert.deepEqual(await run('ae', async () => ({ items: [
    price('A', 'ae', 40), { ...price('B', 'ae', 20), status: { status_id: 5, status_code: 'NOT_FOUND' } },
  ] }), '2026-01-04T00:00:00.000Z'), { priceConfirmed: 1, priceUnconfirmed: 1 })
  const updated = store.readCachedProducts().products
  assert.equal(updated.find(row => row.storeCountry === 'ae' && row.partnerSku === 'A').salePrice, 40)
  assert.equal(updated.find(row => row.storeCountry === 'ae' && row.partnerSku === 'B').salePrice, 16)
  assert.equal(updated.find(row => row.storeCountry === 'sa' && row.partnerSku === 'A').salePrice, 28)
})

function mockNoon(report, statuses = ['COMPLETE']) {
  return async (input, init) => {
    const url = new URL(input)
    if (url.hostname === 'storage.googleapis.com') {
      assert.equal(url.href, signedUrl)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.headers, undefined)
      return new Response(report)
    }
    assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
    if (url.pathname.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'test=fixture' } })
    assert.equal(url.pathname, '/impex/v1/export/status')
    assert.equal(init.headers.Cookie, 'test=fixture')
    assert.equal(JSON.parse(init.body).export_code, exportCode)
    assert.ok(statuses.length)
    const status = statuses.shift()
    if (status === 429) return new Response(null, {
      status, headers: { 'X-Ratelimit-Retry-After': '15' },
    })
    return Response.json({ ...liveExport(exportCode), export_status: status, download_url: status === 'COMPLETE' ? signedUrl : null })
  }
}

test('reuses the existing export, persists Production provenance and preserves cached enrichment', async t => {
  const { store, sql } = fixture(t)
  const waits = []
  const before = Date.now()
  const summary = await syncNoonProductionCatalog(store, credentials, exportCode, 2,
    mockNoon(csv, ['PENDING', 429, 'COMPLETE']), async ms => {
      waits.push(ms)
      if (ms === 20_000) sql.exec('UPDATE noon_request_cooldowns SET cooldown_until = 0')
    })
  assert.deepEqual(waits, [20_000, 20_000])
  assert.equal(summary.reportSource, 'noon_production_api')
  assert.equal(summary.uniquePartnerSkus, 2)
  assert.ok(Date.parse(summary.lastSuccessfulImportTime) >= before)
  const rows = sql.prepare('SELECT * FROM marketplace_listings ORDER BY partner_sku').all()
  assert.deepEqual(rows.map(row => row.partner_sku), ['A', 'B', 'C'])
  assert.equal(rows[0].title, 'Enriched')
  assert.equal(rows[0].description, 'Description')
  assert.equal(rows[0].image_url, 'https://images.example.com/a')
  assert.equal(rows[0].last_fetched_at, summary.lastSuccessfulImportTime)
  assert.equal(rows[1].title, 'New item')
  assert.equal(rows[2].last_fetched_at, first)
  assert.deepEqual(filterCachedProducts(store.readCachedProducts().products, 'Noon UAE', '', true)
    .map(row => row.partnerSku).sort(), ['A', 'B'])
  const replay = await syncNoonProductionCatalog(store, credentials, exportCode, 2,
    () => assert.fail('Already imported'))
  assert.deepEqual(replay, { ...summary, alreadyImported: true })
})

test('rejects empty, short, malformed, blank-SKU, non-live and duplicate reports before writing', async t => {
  const { store, sql } = fixture(t)
  for (const report of [
    'partner_sku,noon_status\n',
    'partner_sku,noon_status\nA,live',
    'partner_sku,noon_status\nA,live,unexpected',
    'partner_sku,noon_status\nA,live\n,live',
    'partner_sku,noon_status\nA,live\nB,not_live',
    'partner_sku,noon_status\nA,live\nA,live\nB,live',
  ]) {
    await assert.rejects(syncNoonProductionCatalog(store, credentials, exportCode, 2, mockNoon(report)),
      /complete set of unique live listings|CSV or TSV/)
  }
  assert.equal(store.noonImports.readImport(project, exportCode), undefined)
  assert.equal(sql.prepare('SELECT count(*) AS count FROM noon_catalog_import_members').get().count, 0)
  assert.deepEqual(sql.prepare('SELECT last_fetched_at FROM marketplace_listings').all().map(row => row.last_fetched_at),
    [first, first])
})

test('backfills verified legacy membership and keeps it independent of subsequent cache refreshes', async t => {
  const { store, sql } = fixture(t)
  const legacyTime = '2026-02-01T00:00:00.000Z'
  sql.prepare(`UPDATE marketplace_listings SET listing_status='live', last_fetched_at=?
    WHERE project_code=? AND partner_sku='A'`).run(legacyTime, project)
  sql.exec("UPDATE marketplace_listings SET listing_status='live' WHERE partner_sku='C'")
  sql.prepare(`INSERT INTO noon_catalog_imports (project_code, export_code, country, total_rows,
    inserted, updated, duplicates, errors, imported_at, report_source, unique_partner_skus)
    VALUES (?, 'legacy-export', 'ae', 1, 0, 1, 0, 0, ?, 'noon_production_api', 1)`).run(project, legacyTime)
  sql.exec('DROP TABLE noon_catalog_import_members')
  const inLiveView = (read) => filterCachedProducts(read(), '', '', true)
    .map(row => [row.partnerSku, row.productionConfirmedAt])
  assert.deepEqual(inLiveView(prepareNoonCachedProducts(sql)), [['A', legacyTime]])
  migrateNoonCatalogMembership(sql)
  assert.deepEqual(inLiveView(prepareNoonCachedProducts(sql)), [['A', legacyTime]])
  store.noonImports.importReport(project, 'ae', parseCatalogReport(Buffer.from(
    'partner_sku,noon_status\nA,not_live\nC,live',
  )), '2026-02-02T00:00:00.000Z')
  assert.deepEqual(inLiveView(prepareNoonCachedProducts(sql)), [['A', legacyTime]])
  await syncNoonProductionCatalog(store, credentials, exportCode, 1,
    mockNoon('partner_sku,noon_status\nC,live'))
  assert.deepEqual(inLiveView(prepareNoonCachedProducts(sql)).map(([sku]) => sku), ['C'])
  assert.equal(sql.prepare('SELECT count(*) AS count FROM marketplace_listings').get().count, 2)
})

test('prevents an overlapping job on another SQLite connection and bounds polling', async t => {
  const { store } = fixture(t)
  const otherStore = openCatalogRepository()
  t.after(() => otherStore.close())
  let unblock
  const held = new Promise(resolve => { unblock = resolve })
  const pauses = []
  const run = syncNoonProductionCatalog(store, credentials, exportCode, 2,
    mockNoon(csv, Array(45).fill('PENDING')), async ms => { pauses.push(ms); await held })
  try {
    await assert.rejects(syncNoonProductionCatalog(otherStore, credentials, exportCode, 2,
      () => assert.fail('Overlapping job reached Noon')), /Another Noon job/)
  } finally {
    unblock()
  }
  await assert.rejects(run, /polling limit/i)
  assert.equal(pauses.length, 44)
  assert.equal(store.noonImports.readImport(project, exportCode), undefined)
})

test('repairs both version-15 Noon schema omissions without changing old records or cooldowns', () => {
  const db = new DatabaseSync(':memory:')
  try {
    migrateCatalog(db)
    db.exec('DROP TABLE noon_inventory; DROP TABLE noon_inventory_runs; DROP TABLE noon_catalog_import_members; PRAGMA user_version = 15')
    db.exec('ALTER TABLE noon_catalog_imports DROP COLUMN cached_listing_count')
    db.exec('ALTER TABLE noon_request_cooldowns DROP COLUMN request_lease_until')
    db.exec("INSERT INTO noon_request_cooldowns (project_code, cooldown_until) VALUES ('project', 123)")
    db.exec(`INSERT INTO noon_catalog_imports
      (project_code, export_code, country, total_rows, inserted, updated, duplicates, errors, imported_at)
      VALUES ('project', 'previous', 'ae', 1, 1, 0, 0, 0, '${first}')`)
    const imports = openNoonImportStore(db)
    assert.throws(() => imports.readImport('project', 'previous'), /cached_listing_count/)
    assert.throws(() => db.prepare('SELECT request_lease_until FROM noon_request_cooldowns'), error => {
      assert.equal(catalogSyncFailure('SQLite request coordination', error).message,
        '[SQLite request coordination] SQLite schema is missing noon_request_cooldowns.request_lease_until. SQLite error code 1.')
      return true
    })
    migrateCatalog(db)
    migrateCatalog(db)
    const summary = imports.readImport('project', 'previous')
    assert.equal(summary.databaseRecordCount, null)
    assert.equal(summary.totalRowsProcessed, 1)
    assert.equal(summary.lastSuccessfulImportTime, first)
    const cooldown = db.prepare('SELECT * FROM noon_request_cooldowns').get()
    assert.equal(cooldown.cooldown_until, 123)
    assert.equal(cooldown.request_lease_until, 0)
  } finally {
    db.close()
  }
})

test('labels sync failures without echoing secrets and preserves rollback', async t => {
  const { store, sql } = fixture(t)
  const secret = 'fixture-secret-content'
  assert.match(catalogSyncFailure('credentials', new Error(secret)).message, /^\[credentials\].*decrypt/)
  for (const [path, failure, expected] of [
    ['/login', () => new Response(secret, { status: 403 }), /^\[authentication\].*403/],
    ['/export/status', () => new Response(secret), /^\[export status\].*invalid JSON/],
    ['/report', () => { throw new Error(secret) }, /^\[download\].*failed/],
    ['/report', () => new Response('partner_sku,noon_status\n'), /^\[validation\].*Found 0 rows/],
  ]) {
    const noon = mockNoon(csv)
    await assert.rejects(syncNoonProductionCatalog(store, credentials, exportCode, 2,
      (url, init) => new URL(url).pathname.endsWith(path) ? failure() : noon(url, init)), error => {
      assert.match(error.message, expected)
      assert.ok(!error.message.includes(secret))
      return true
    })
  }
  sql.exec(`CREATE TRIGGER reject_sync BEFORE INSERT ON marketplace_listings
    WHEN new.partner_sku = 'B' BEGIN SELECT RAISE(ABORT, '${secret}'); END`)
  await assert.rejects(syncNoonProductionCatalog(store, credentials, exportCode, 2, mockNoon(csv)), error => {
    assert.match(error.message, /^\[SQLite import transaction\].*rolled back.*SQLite error code/)
    assert.ok(!error.message.includes(secret))
    return true
  })
  assert.equal(store.noonImports.readImport(project, exportCode), undefined)
  assert.deepEqual(sql.prepare('SELECT last_fetched_at FROM marketplace_listings').all().map(row => row.last_fetched_at),
    [first, first])
})

test('refresh endpoint drives one export, reports progress, and retains last success on invalid refresh', async t => {
  const { store } = fixture(t)
  const origin = 'http://127.0.0.1:4310'
  let creations = 0
  let now = Date.now()
  let releaseStatus
  let reachedStatus
  const blocked = new Promise(resolve => { releaseStatus = resolve })
  const waiting = new Promise(resolve => { reachedStatus = resolve })
  const app = express()
  app.use('/api/noon', createNoonCatalogRefreshRouter(store, [origin], async () => credentials,
    async (input, init) => {
      const url = new URL(input)
      if (url.hostname === 'storage.googleapis.com') {
        assert.equal(init.credentials, 'omit')
        return new Response(creations === 1 ? csv : 'partner_sku,noon_status\n')
      }
      if (url.href === 'https://f.nooncdn.com/p/hero.png') {
        assert.equal(init.credentials, 'omit')
        return new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'))
      }
      assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
      if (url.pathname.endsWith('/login')) {
        return new Response(null, { headers: { 'Set-Cookie': 'test=fixture' } })
      }
      assert.equal(init.headers.Cookie, 'test=fixture')
      if (url.pathname.endsWith('/create')) {
        assert.deepEqual(JSON.parse(init.body), {
          export_category_code: 'noon_catalog_catalogexport', params: { country: 'ae', noon_status: 'live' },
        })
        return Response.json({ export_code: 'refresh-' + ++creations })
      }
      if (url.pathname.startsWith('/offer/v1/product/')) {
        const sku = url.pathname.split('/').at(-1)
        return Response.json({ partner_sku: sku, sku: 'Z0123456789ABCDEF0123Z-' + (sku === 'A' ? 1 : 2), title: 'Fixture ' + sku,
          offers: [{ country_code: 'ae' }] })
      }
      if (url.pathname === '/content/v1/product/content/get') {
        assert.deepEqual(JSON.parse(init.body), { sku_parent: 'Z0123456789ABCDEF0123Z' })
        return Response.json({ sku_parent: 'Z0123456789ABCDEF0123Z', attributes: {}, statuses: [], images: [{
          sort: 1, visibility: 'VISIBILITY_STATUS_VISIBLE', review_status: 'REVIEW_STATUS_VALID',
          url: 'https://f.nooncdn.com/p/hero.png', issues: [],
        }] })
      }
      if (url.pathname === '/pricing/v1/pricing/get') {
        assert.equal(init.method, 'POST')
        const { items } = JSON.parse(init.body)
        assert.deepEqual(items, ['A', 'B'].map(partner_sku => ({ partner_sku, country_code: 'ae' })))
        return Response.json({ items: items.map(item => ({ ...item, price: 10.5, status: { status_id: 0, status_code: 'OK' } })) })
      }
      if (url.pathname.endsWith('/warehouses/list')) return Response.json({ next_token: '', warehouses: [{
        warehouse_code: 'WH', display_name: 'Warehouse', fulfillment_system_code: 'fixture', is_active: true,
      }] })
      if (url.pathname.endsWith('/stock-list')) return Response.json({ items: JSON.parse(init.body).items.map(pair =>
        ({ ...pair, qty: 0, status: { status_code: 'OK' } })) })
      assert.equal(url.pathname, '/impex/v1/export/status')
      assert.equal(JSON.parse(init.body).export_code, 'refresh-' + creations)
      if (creations === 1) {
        reachedStatus()
        await blocked
      }
      return Response.json({ ...liveExport(JSON.parse(init.body).export_code), export_status: 'COMPLETE', download_url: signedUrl })
    }, async ms => { now += ms }, () => now))
  const client = supertest(app)
  const path = '/api/noon/catalogue-refresh'
  const start = () => client.post(path).set('Origin', origin)
  async function result(state) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { body } = await client.get(path).expect(200)
      if (body.state === state) return body
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('Refresh did not reach ' + state)
  }
  const idle = (await client.get(path).expect(200)).body
  assert.equal(idle.state, 'idle')
  assert.equal(idle.lastSuccessfulAt, null)
  await client.post(path).set('Origin', 'https://example.com').expect(403)
  await client.post(path).expect(403)
  await client.post(path + '?country=sa').set('Origin', origin).expect(403)
  try {
    await start().expect(202)
    await waiting
    assert.equal((await client.get(path).expect(200)).body.stage, 'waiting')
    await start().expect(409)
  } finally {
    releaseStatus()
  }
  const completed = await result('succeeded')
  assert.equal(completed.productCount, 2)
  assert.deepEqual(completed.results, { productCount: 2, priceConfirmed: 2, priceUnconfirmed: 0, metadataEnriched: 2, metadataFailed: 0,
    imagesSaved: 1, imagesMissing: 0, stockConfirmed: 2, stockUnavailable: 0, stockFailed: 0 })
  assert.ok(completed.pipelineAt && completed.metadataAt && completed.stockAt)
  assert.ok(Date.parse(completed.lastSuccessfulAt))
  const products = store.readCachedProducts()
  assert.equal(filterCachedProducts(products.products, 'Noon UAE', '', true).length, 2)
  assert.equal(products.products.length, 3)
  assert.equal(products.products.filter(item => item.cachedImageUrl).length, 1)
  assert.ok(products.products.some(item => item.imageUrl === 'https://images.example.com/a'))
  await start().expect(202)
  const failed = await result('failed')
  assert.match(failed.message, /validation.*Found 0 rows/)
  assert.equal(failed.lastSuccessfulAt, completed.lastSuccessfulAt)
  assert.deepEqual(store.readCachedProducts(), products)
  assert.equal(creations, 2)
})

test('requests and validates a KSA catalogue without warehouse access', async t => {
  const { store } = fixture(t)
  const projectCode = noonUaeKsaProject
  const uaeBefore = store.readCachedProducts()
  const calls = []
  let report = 'partner_sku\n'
  let code = 'ksa-invalid'
  const request = async (input, init) => {
    const url = new URL(input)
    calls.push(url.pathname)
    if (url.href === signedUrl) return new Response(report)
    assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
    if (url.pathname.endsWith('/login')) {
      assert.equal(JSON.parse(init.body).default_project_code, projectCode)
      return new Response(null, { headers: { 'Set-Cookie': 'test=fixture' } })
    }
    if (url.pathname.endsWith('/create')) {
      assert.deepEqual(JSON.parse(init.body), {
        export_category_code: 'noon_catalog_catalogexport', params: { country: 'sa', noon_status: 'live' },
      })
      return Response.json({ export_code: code })
    }
    assert.equal(url.pathname, '/impex/v1/export/status')
    assert.deepEqual(JSON.parse(init.body), { export_code: code })
    return Response.json({
      export_status: 'COMPLETE', export_code: code, project_code: projectCode,
      export_category_code: 'noon_catalog_catalogexport',
      params: JSON.stringify({ country: 'sa', noon_status: 'live' }), download_url: signedUrl,
    })
  }
  const run = () => refreshNoonProductionCatalog(store, { ...credentials, projectCode }, () => {},
    request, undefined, false, undefined, 'sa')
  await assert.rejects(run(), /validation/)
  assert.equal(store.noonImports.lastProductionSync('sa', projectCode), null)

  report = 'partner_sku,noon_status\n'
  code = 'ksa-empty'
  calls.length = 0
  const result = await run()
  assert.equal(result.country, 'sa')
  assert.equal(result.uniquePartnerSkus, 0)
  assert.equal(result.lastSuccessfulImportTime, store.noonImports.lastProductionSync('sa', projectCode))
  assert.deepEqual(calls, ['/identity/public/v1/api/login', '/impex/v1/export/create',
    '/impex/v1/export/status', '/test/report'])
  assert.deepEqual(store.readCachedProducts(), uaeBefore)

  const origin = 'http://127.0.0.1:4310'
  const app = express()
  app.use(createNoonCatalogRefreshRouter(store, [origin], async () => ({ ...credentials, projectCode }),
    request, undefined, Date.now, new Set(), true))
  const client = supertest(app)
  const path = '/catalogue-refresh?country=sa'
  const saved = (await client.get(path).expect(200)).body
  assert.equal(saved.lastSuccessfulAt, result.lastSuccessfulImportTime)
  assert.equal(saved.catalogueProductCount, 0)
  assert.equal(saved.warehouseStockEnabled, false)
  assert.equal(saved.enabled, true)
  assert.equal(saved.resumeAvailable, false)
  assert.ok(isNoonCatalogRefreshStatus(saved))
  await client.post(path).expect(403)

  code = 'ksa-empty-refresh'
  calls.length = 0
  await client.post(path).set('Origin', origin).expect(202)
  for (let attempt = 0; attempt < 50; attempt++) {
    const { body } = await client.get(path).expect(200)
    if (body.state === 'succeeded') {
      assert.ok(isNoonCatalogRefreshStatus(body))
      assert.equal(body.productCount, 0)
      assert.deepEqual(body.results, { productCount: 0 })
      assert.equal(body.stockAt, null)
      assert.equal(body.resumeAvailable, false)
      assert.deepEqual(calls, ['/identity/public/v1/api/login', '/impex/v1/export/create',
        '/impex/v1/export/status', '/test/report'])
      assert.deepEqual(store.readCachedProducts(), uaeBefore)
      return
    }
    assert.equal(body.state, 'running', body.message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('KSA catalogue-only refresh did not complete')
})

test('resumes a known pending export and never retries ambiguous creation', async t => {
  const { store } = fixture(t)
  assert.equal(store.beginNoonExport(project, true), true)
  store.setNoonExportCode(project, exportCode)
  const refreshed = await refreshNoonProductionCatalog(store, credentials, () => {}, mockNoon(csv))
  assert.equal(refreshed.uniquePartnerSkus, 2)
  assert.equal(store.readNoonExport(project).completed, 1)
  let creations = 0
  const request = async (input, init) => {
    if (new URL(input).pathname.endsWith('/create')) {
      creations++
      throw new Error('fixture connection failure')
    }
    return mockNoon(csv)(input, init)
  }
  await assert.rejects(refreshNoonProductionCatalog(store, credentials, () => {}, request), /creation could not be confirmed/)
  await assert.rejects(refreshNoonProductionCatalog(store, credentials, () => {}, () => assert.fail('Unexpected request')),
    /previous export request has an unknown outcome/)
  assert.equal(creations, 1)
})

test('retires a stale saved export, preserves the catalogue and creates a replacement only on the next refresh', async t => {
  const { store } = fixture(t)
  const before = store.readCachedProducts()
  const staleCode = 'stale-export'
  store.beginNoonExport(project, true)
  store.setNoonExportCode(project, staleCode)
  const calls = []
  const request = async (input, init) => {
    const path = new URL(input).pathname
    if (path.endsWith('/status') && JSON.parse(init.body).export_code === staleCode) {
      calls.push('stale status')
      return Response.json({ export_status: ' pending ', updated_at: first })
    }
    if (path.endsWith('/create')) {
      calls.push('create')
      return Response.json({ export_code: exportCode })
    }
    if (path.endsWith('/status')) {
      assert.equal(JSON.parse(init.body).export_code, exportCode)
      return Response.json({ ...liveExport(exportCode), export_status: ' complete ', download_url: signedUrl })
    }
    return mockNoon(csv)(input, init)
  }
  await assert.rejects(refreshNoonProductionCatalog(store, credentials, () => {}, request), /pending without an update/)
  assert.deepEqual(calls, ['stale status'])
  assert.equal(store.pendingNoonExportProject(), undefined)
  assert.deepEqual(store.readCachedProducts(), before)
  const result = await refreshNoonProductionCatalog(store, credentials, () => {}, request)
  assert.equal(result.uniquePartnerSkus, 2)
  assert.deepEqual(calls, ['stale status', 'create'])
})

test('keeps a fresh pending export resumable and retires an undated one after a clean resume window', async t => {
  const { store } = fixture(t)
  store.beginNoonExport(project, true)
  store.setNoonExportCode(project, 'previous-export')
  store.finishNoonExport(project, 'previous-export')
  const fresh = new Date().toISOString()
  const valid = mockNoon(csv)
  const run = updated_at => refreshNoonProductionCatalog(store, credentials, () => {}, (input, init) => {
    if (new URL(input).pathname.endsWith('/create')) return Response.json({ export_code: exportCode })
    if (new URL(input).pathname.endsWith('/status')) {
      assert.equal(JSON.parse(init.body).export_code, exportCode)
      return Response.json({ export_status: 'PENDING', updated_at })
    }
    return valid(input, init)
  }, async () => {})
  await assert.rejects(run(undefined), /Polling limit reached/)
  assert.equal(store.readNoonExport(project).code, exportCode)
  assert.equal(store.readNoonExport(project).completed, 0)
  await assert.rejects(run(fresh), /Polling limit reached/)
  assert.equal(store.readNoonExport(project).completed, 0)
  await assert.rejects(run(undefined), /stayed pending throughout the resume window/)
  assert.equal(store.readNoonExport(project).completed, 1)
})

test('reports a bounded timeout, resumes the saved code after restart, and distinguishes a Noon export failure', async t => {
  const { store, sql } = fixture(t)
  const previous = await syncNoonProductionCatalog(store, credentials, exportCode, 2, mockNoon(csv))
  const before = store.readCachedProducts()
  const origin = 'http://127.0.0.1:4310'
  let creates = 0
  let polls = 0
  const code = 'fixture-pending'
  let terminal = false
  const request = async (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
    if (url.pathname.endsWith('/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'test=fixture' } })
    }
    if (url.pathname.endsWith('/create')) {
      creates++
      return Response.json({ export_code: code })
    }
    assert.equal(url.pathname, '/impex/v1/export/status')
    assert.deepEqual(JSON.parse(init.body), { export_code: code })
    polls++
    return terminal ? Response.json({ export_status: 'ERROR' }) :
      new Response(null, { status: 429, headers: { 'X-Ratelimit-Retry-After': '960' } })
  }
  function client(repository = store) {
    const app = express()
    app.use(createNoonCatalogRefreshRouter(repository, [origin], async () => credentials, request,
      () => assert.fail('Retry wait exceeds the polling budget')))
    return supertest(app)
  }
  async function waitFor(client, state) {
    for (let i = 0; i < 20; i++) {
      const { body } = await client.get('/catalogue-refresh').expect(200)
      if (body.state === state) return body
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('Refresh did not reach ' + state)
  }
  const firstClient = client()
  await firstClient.post('/catalogue-refresh').set('Origin', origin).expect(202)
  const timeout = await waitFor(firstClient, 'timed-out')
  assert.match(timeout.message, /rate limiting.*960 seconds/i)
  assert.equal(timeout.lastSuccessfulAt, previous.lastSuccessfulImportTime)
  assert.equal(store.readNoonExport(project).code, code)
  assert.equal(store.readNoonExport(project).completed, 0)

  // Reopen the repository and router to simulate a server restart and an elapsed cooldown.
  sql.exec('UPDATE noon_request_cooldowns SET cooldown_until = 0')
  terminal = true
  const reopened = openCatalogRepository()
  t.after(() => reopened.close())
  const restarted = client(reopened)
  const pending = (await restarted.get('/catalogue-refresh').expect(200)).body
  assert.equal(pending.state, 'pending')
  assert.equal(pending.lastSuccessfulAt, previous.lastSuccessfulImportTime)
  await restarted.post('/catalogue-refresh').set('Origin', origin).expect(202)
  const failed = await waitFor(restarted, 'failed')
  assert.match(failed.message, /Noon reported a failed catalogue export/)
  assert.equal(failed.lastSuccessfulAt, previous.lastSuccessfulImportTime)
  assert.equal(store.readNoonExport(project).completed, 1)
  assert.equal(creates, 1)
  assert.equal(polls, 2)
  assert.deepEqual(store.readCachedProducts(), before)
})

test('backs off on consecutive headerless 429s and retries a status-request timeout', async t => {
  const { store, sql } = fixture(t)
  const valid = mockNoon(csv)
  const waits = []
  let polls = 0
  await syncNoonProductionCatalog(store, credentials, exportCode, 2, async (input, init) => {
    if (new URL(input).pathname.endsWith('/export/status')) {
      polls++
      if (polls <= 2) return new Response(null, { status: 429 })
      if (polls === 3) throw new DOMException('fixture timeout', 'TimeoutError')
    }
    return valid(input, init)
  }, async milliseconds => {
    waits.push(milliseconds)
    sql.exec('UPDATE noon_request_cooldowns SET cooldown_until = 0')
  })
  assert.deepEqual(waits, [60_000, 120_000, 20_000])
})

test('resumes downstream work after stock failure without creating a second report', async t => {
  const { store } = fixture(t)
  let clock = Date.now()
  let failStock = true
  let creates = 0
  const stages = []
  const progressCounts = []
  const summary = []
  const run = () => syncNoonProduction(store, credentials,
    (stage, retryAt, counts) => {
      stages.push(stage)
      if (stage === 'cooldown') assert.ok(retryAt > clock)
      if (counts) progressCounts.push({ stage, ...counts })
    },
    result => { summary.push({ ...result }) },
    async (input, init) => {
      const url = new URL(input)
      if (url.hostname === 'storage.googleapis.com') return new Response(csv)
      assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
      if (url.pathname.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'fixture=yes' } })
      if (url.pathname.endsWith('/create')) {
        creates++
        assert.deepEqual(JSON.parse(init.body).params, { country: 'ae', noon_status: 'live' })
        return Response.json({ export_code: exportCode })
      }
      if (url.pathname.endsWith('/status')) return Response.json({
        ...liveExport(JSON.parse(init.body).export_code), export_status: 'COMPLETE', download_url: signedUrl,
      })
      if (url.pathname === '/pricing/v1/pricing/get') return Response.json({ items: [] })
      if (url.pathname.startsWith('/offer/v1/product/')) {
        const sku = url.pathname.at(-1)
        return Response.json({ partner_sku: sku, sku: 'N-' + sku, title: 'Fixture', offers: [{ country_code: 'ae' }] })
      }
      if (url.pathname.endsWith('/warehouses/list')) return Response.json({ next_token: '', warehouses: [{
        warehouse_code: 'WH', display_name: 'Warehouse', fulfillment_system_code: 'fixture', is_active: true,
      }] })
      assert.equal(url.pathname, '/stock/v1/stock-list')
      return Response.json({ items: JSON.parse(init.body).items.map(pair =>
        ({ ...pair, qty: 3, status: { status_code: failStock ? 'ERROR' : 'OK' } })) })
    }, async ms => { clock += ms }, () => clock)
  await assert.rejects(run(), /warehouse quantities could not be confirmed/)
  assert.equal(store.noonProduction.pending(project).exportCode, exportCode)
  assert.equal(summary.at(-1).stockFailed, 2)
  assert.ok(stages.indexOf('saving') < stages.indexOf('metadata'))
  assert.ok(stages.indexOf('metadata') < stages.indexOf('cooldown'))
  assert.ok(stages.indexOf('cooldown') < stages.indexOf('stock'))
  failStock = false
  const result = await run()
  assert.equal(result.stockConfirmed, 2)
  assert.deepEqual(progressCounts, [
    { stage: 'pricing', processed: 0, total: 2 },
    { stage: 'pricing', processed: 2, total: 2 },
    { stage: 'metadata', processed: 0, total: 2 },
    { stage: 'metadata', processed: 1, total: 2 },
    { stage: 'metadata', processed: 2, total: 2 },
    { stage: 'stock', processed: 0, total: 2 },
    { stage: 'stock', processed: 2, total: 2 },
    { stage: 'pricing', processed: 0, total: 2 },
    { stage: 'pricing', processed: 2, total: 2 },
    { stage: 'stock', processed: 0, total: 2 },
    { stage: 'stock', processed: 2, total: 2 },
  ])
  assert.equal(result.metadataEnriched, 0)
  assert.equal(creates, 1)
  assert.equal(store.noonProduction.pending(project), undefined)
  assert.ok(store.noonProduction.timestamps(project).pipelineAt)
})

test('isolates identical Noon SKUs and warehouse codes by store in the unified Products cache', t => {
  const { store, sql } = fixture(t)
  assert.equal(store.beginNoonExport(project, true, 'ae'), true)
  assert.equal(store.beginNoonExport(project, true, 'sa'), true)
  store.setNoonExportCode(project, 'pending-ksa', 'sa')
  assert.equal(store.readNoonExport(project, 'ae').code, null)
  assert.equal(store.readNoonExport(project, 'sa').code, 'pending-ksa')
  const now = Date.now()
  assert.equal(store.reserveNoonSample(project, now), true)
  const importedAt = new Date(now).toISOString()
  const reservationUntil = now + 60_000
  for (const [country, code, title] of [['ae', 'export-uae', 'UAE title'], ['sa', 'export-ksa', 'KSA title']]) {
    store.noonImports.importReport(project, country,
      parseCatalogReport(Buffer.from(`partner_sku,noon_status,title\nSAME,live,${title}`)),
      importedAt, { exportCode: code, reservationUntil })
  }
  sql.exec(`
    INSERT INTO noon_product_samples (project_code, partner_sku, noon_product_id, title, listing_status, stock_quantity, last_fetched_at)
    VALUES ('fixture-project','SAME','N-FIXTURE','Offer sample',1,99,'2026-01-01T00:00:00.000Z');
    INSERT INTO noon_inventory (marketplace,project_code,country,partner_sku,warehouse_code,warehouse_name,
      fulfillment_system_code,warehouse_active,quantity,fetched_at,outcome)
    VALUES ('Noon','fixture-project','ae','SAME','WH','Dubai','fixture',1,2,'2026-01-01T01:00:00.000Z','confirmed'),
      ('Noon','fixture-project','sa','SAME','WH','Riyadh','fixture',1,5,'2026-01-02T01:00:00.000Z','confirmed');
  `)
  const products = store.readCachedProducts().products
  const [uae] = filterCachedProducts(products, 'Noon', 'SAME', true, 'ae')
  const [ksa] = filterCachedProducts(products, 'Noon', 'SAME', true, 'sa')
  assert.notEqual(uae.id, ksa.id)
  assert.equal(uae.title, 'UAE title')
  assert.equal(ksa.title, 'KSA title')
  assert.equal(uae.quantity, 99)
  assert.equal(ksa.quantity, null)
  assert.deepEqual([uae.warehouseStock[0].warehouseName, uae.warehouseStock[0].quantity], ['Dubai', 2])
  assert.deepEqual([ksa.warehouseStock[0].warehouseName, ksa.warehouseStock[0].quantity], ['Riyadh', 5])
  assert.notEqual(uae.warehouseStock[0].confirmedAt, ksa.warehouseStock[0].confirmedAt)
  assert.equal(store.readNoonExport(project, 'sa').code, 'pending-ksa')
  assert.equal(store.noonProduction.pending(project).exportCode, 'export-uae')
})

test('gates KSA refresh before credentials or network access', async t => {
  const { store } = fixture(t)
  const origin = 'http://127.0.0.1:4310'
  const app = express()
  app.use(createNoonCatalogRefreshRouter(store, [origin],
    () => assert.fail('Disabled KSA loaded credentials'), () => assert.fail('Unexpected live request'),
    undefined, Date.now, new Set()))
  const client = supertest(app)
  const path = '/catalogue-refresh?country=sa'
  const { body } = await client.get(path).expect(200)
  assert.equal(body.enabled, false)
  await client.post(path).set('Origin', origin).expect(403)
  await client.get('/catalogue-refresh?country=sa&country=ae').expect(400)
  assert.equal(store.pendingNoonExportProject('sa'), undefined)
})

test('runs KSA using its own report, metadata and verified warehouses while preserving UAE cache and state', async t => {
  const { store, sql } = fixture(t)
  const origin = 'http://127.0.0.1:4310'
  const projectCode = project
  store.beginNoonExport(project, true, 'ae')
  store.setNoonExportCode(project, 'uae-pending', 'ae')
  const uaeBefore = store.readCachedProducts().products
  let clock = Date.now()
  let wrongReport = true
  let emptyReport = false
  let created = 0
  let stockReads = 0
  let downloads = 0
  const warehouse = code => ({ warehouse_code: code, display_name: code,
    fulfillment_system_code: 'fixture', is_active: true })
  const app = express()
  app.use(createNoonCatalogRefreshRouter(store, [origin], async country =>
    country === 'sa' ? { ...credentials, projectCode } : credentials,
  async (input, init) => {
    const url = new URL(input)
    if (url.href === signedUrl) {
      downloads++
      return new Response(emptyReport ? 'partner_sku,noon_status\n' : 'partner_sku,noon_status\nA,live\nB,live')
    }
    assert.equal(url.origin, 'https://noon-api-gateway.noon.partners')
    if (url.pathname.endsWith('/login')) {
      assert.equal(JSON.parse(init.body).default_project_code, projectCode)
      return new Response(null, { headers: { 'Set-Cookie': 'test=fixture' } })
    }
    if (url.pathname.endsWith('/export/create')) {
      assert.deepEqual(JSON.parse(init.body), {
        export_category_code: 'noon_catalog_catalogexport', params: { country: 'sa', noon_status: 'live' },
      })
      return Response.json({ export_code: 'ksa-export-' + ++created })
    }
    if (url.pathname.endsWith('/export/status')) return Response.json({
      export_status: 'COMPLETE', export_code: 'ksa-export-' + created, project_code: projectCode,
      export_category_code: 'noon_catalog_catalogexport', download_url: signedUrl,
      params: JSON.stringify({ country: wrongReport ? 'ae' : 'sa', noon_status: 'live' }),
    })
    if (url.pathname === '/pricing/v1/pricing/get') {
      const { items } = JSON.parse(init.body)
      assert.deepEqual(items, ['A', 'B'].map(partner_sku => ({ partner_sku, country_code: 'sa' })))
      return Response.json({ items: items.map(item => ({ ...item, price: 27.5, status: { status_id: 0, status_code: 'OK' } })) })
    }
    if (url.pathname.startsWith('/offer/v1/product/')) {
      const sku = url.pathname.split('/').at(-1)
      return Response.json({ partner_sku: sku, sku: 'KSA-' + sku, title: 'KSA ' + sku,
        offers: [{ country_code: sku === 'A' ? 'sa' : 'ae' }] })
    }
    if (url.pathname.endsWith('/warehouses/list')) {
      return Response.json({ next_token: '', warehouses: [warehouse('RUH'), warehouse('DXB')] })
    }
    assert.equal(url.pathname, '/stock/v1/stock-list')
    stockReads++
    const { items } = JSON.parse(init.body)
    assert.deepEqual(items, ['A', 'B'].map(partner_sku => ({ partner_sku, warehouse_code: 'RUH' })))
    return Response.json({ items: items.map(item => ({ ...item, qty: 0, status: { status_code: 'OK' } })) })
  }, async ms => { clock += ms }, () => clock, new Set(['RUH'])))
  const client = supertest(app)
  const path = '/catalogue-refresh?country=sa'
  async function waitFor(state) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { body } = await client.get(path).expect(200)
      if (body.state === state) return body
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('KSA refresh did not reach ' + state)
  }
  await client.post(path).expect(403)
  assert.equal((await client.get(path).expect(200)).body.enabled, true)
  await client.post(path).set('Origin', origin).expect(202)
  assert.match((await waitFor('failed')).message, /confirm.*KSA project/)
  assert.equal(downloads, 0)
  assert.deepEqual(store.readCachedProducts().products, uaeBefore)
  wrongReport = false
  await client.post(path).set('Origin', origin).expect(202)
  const result = await waitFor('succeeded')
  assert.deepEqual(result.results, { productCount: 2, priceConfirmed: 2, priceUnconfirmed: 0, metadataEnriched: 1, metadataFailed: 0,
    stockConfirmed: 2, stockUnavailable: 0, stockFailed: 0 })
  assert.ok(result.lastSuccessfulAt && result.metadataAt && result.stockAt && result.pipelineAt)
  assert.equal(downloads, 1)
  assert.equal(stockReads, 1)
  const products = store.readCachedProducts().products
  assert.deepEqual(products.filter(row => row.marketplace === 'Noon UAE'), uaeBefore)
  const ksa = products.filter(row => row.marketplace === 'Noon KSA').sort((a, b) => a.partnerSku.localeCompare(b.partnerSku))
  assert.deepEqual(ksa.map(row => row.salePrice), [27.5, 27.5])
  assert.deepEqual(ksa.map(row => [row.title, row.warehouseStock[0].warehouseCode, row.warehouseStock[0].quantity]),
    [['KSA A', 'RUH', 0], [null, 'RUH', 0]])
  assert.equal(sql.prepare('SELECT country FROM noon_inventory_runs').get().country, 'sa')
  const uae = (await client.get('/catalogue-refresh?country=ae').expect(200)).body
  assert.equal(uae.state, 'pending')
  assert.equal(uae.lastSuccessfulAt, null)
  assert.equal(store.readNoonExport(project, 'ae').code, 'uae-pending')
  assert.equal(store.readNoonExport(projectCode, 'sa').completed, 1)

  emptyReport = true
  await client.post(path).set('Origin', origin).expect(202)
  const empty = await waitFor('succeeded')
  assert.equal(empty.productCount, 0)
  assert.deepEqual(empty.results, { productCount: 0 })
  assert.ok(empty.pipelineAt)
  assert.equal(store.noonProduction.pending(project, 'sa'), undefined)
  assert.equal(store.countNoonInventoryListings(project, true, 'sa'), 0)
  assert.equal(stockReads, 1)
  assert.deepEqual(store.readCachedProducts().products.filter(row => row.marketplace === 'Noon UAE'), uaeBefore)
  assert.equal(store.readNoonExport(project, 'ae').code, 'uae-pending')
})
