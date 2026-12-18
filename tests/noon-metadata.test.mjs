import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { openNoonProductSession } from '../dist/server/server/noon/client.js'
import { parseOfferMetadata } from '../dist/server/server/noon/offer-metadata.js'

test('uses only matching UAE offer metadata and tolerates missing optional fields', () => {
  const payload = { partner_sku: '0001', offers: [{ country_code: 'ae' }] }
  assert.deepEqual(parseOfferMetadata({ ...payload, sku: 'Z1', title: 'Fixture' }, '0001'),
    { noonSku: 'Z1', title: 'Fixture' })
  assert.deepEqual(parseOfferMetadata(payload, '0001'), { noonSku: null, title: null })
  assert.equal(parseOfferMetadata({ ...payload, offers: [{ country_code: 'sa' }] }, '0001'), null)
  assert.throws(() => parseOfferMetadata(payload, 'different'), /mismatched/)
  assert.throws(() => parseOfferMetadata({ ...payload, sku: 123 }, '0001'), /invalid/)
})

test('reports auth and throttle failures safely and retries transient server failures boundedly', async () => {
  const credentials = { keyId: 'fixture', projectCode: 'fixture',
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }) }
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-metadata-client-test-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const coordinatorRepository = openCatalogRepository()
  let now = Date.now()
  const coordinator = coordinatorRepository.noonRequests(credentials.projectCode,
    async milliseconds => { now += milliseconds }, () => now)
  for (const status of [401, 403, 429, 503]) {
    let offers = 0
    const session = await openNoonProductSession(credentials, coordinator, async (url, init) => {
      if (url.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'fixture=private' } })
      assert.match(url, /\/offer\/v1\/product\/0001$/)
      assert.ok(init.signal)
      offers++
      return new Response('private response text', { status, headers: { 'Retry-After': '120' } })
    })
    await assert.rejects(session.readOfferMetadata('0001'),
      error => error.upstreamStatus === status && !error.message.includes('private response text') &&
        (status !== 429 || error.retryAfterSeconds === 120))
    assert.equal(offers, status === 503 ? 3 : 1)
  }
  coordinatorRepository.close()
})

test('updates only exact existing UAE identities and preserves catalog data on repeat', () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-metadata-test-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  const importedAt = '2026-11-26T00:00:00.000Z'
  const fetchedAt = '2026-11-26T01:00:00.000Z'
  try {
    const report = parseCatalogReport(Buffer.from(
      ['partner_sku,psku_code,noon_status', ...Array.from({ length: 157 }, (_, i) => `K${i},P${i},live`)].join('\n'),
    ))
    repository.noonImports.importReport('store', 'ae', report, importedAt)
    const identity = () => database.prepare(`
      SELECT marketplace, project_code, country, partner_sku, psku_code, listing_status, last_fetched_at
      FROM marketplace_listings ORDER BY partner_sku
    `).all()
    const before = identity()
    assert.equal(before.length, 157)
    assert.equal(repository.listNoonMetadataTargets('store').length, 5)
    assert.equal(repository.enrichNoonListing('other', 'K0', { title: 'Wrong', noonSku: 'Z1' }, fetchedAt), false)
    assert.equal(repository.enrichNoonListing('store', 'missing', { title: 'Wrong', noonSku: 'Z1' }, fetchedAt), false)
    assert.equal(repository.enrichNoonListing('store', 'K0', { title: 'Fixture', noonSku: 'Z1' }, fetchedAt), true)
    assert.equal(repository.enrichNoonListing('store', 'K0', { title: null, noonSku: null }, fetchedAt), false)
    assert.equal(repository.enrichNoonListing('store', 'K0', { title: null, noonSku: 'Z1' }, fetchedAt), true)
    assert.deepEqual(identity(), before)
    const cached = repository.readCachedProducts().products.find(row => row.partnerSku === 'K0')
    assert.equal(cached.title, 'Fixture')
    assert.equal(cached.imageUrl, null)
    assert.equal(cached.quantity, null)
    assert.equal(database.prepare("SELECT metadata_fetched_at FROM marketplace_listings WHERE partner_sku = 'K0'").get().metadata_fetched_at, fetchedAt)
  } finally {
    database.close()
    repository.close()
  }
})
