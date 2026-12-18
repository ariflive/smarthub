import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { NoonError } from '../dist/server/server/noon/client.js'
import { syncNoonMetadata } from '../dist/server/server/noon/metadata-sync.js'

const project = 'fixture-project'
const importedAt = '2026-11-26T00:00:00.000Z'

function fixture(size) {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-metadata-sync-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const db = new DatabaseSync(join(directory, 'smarthub.sqlite'))
  const rows = Array.from({ length: size }, (_, index) => `SKU${String(index).padStart(3, '0')},P${index},live`)
  repository.noonImports.importReport(project, 'ae',
    parseCatalogReport(Buffer.from(['partner_sku,psku_code,noon_status', ...rows].join('\n'))), importedAt)
  let time = Date.parse('2026-11-26T01:00:00.000Z')
  return {
    repository, db,
    now: () => time,
    advance: async ms => { time += ms },
    close() { db.close(); repository.close() },
  }
}

const metadata = sku => ({ title: `Fixture ${sku}`, noonSku: `Noon ${sku}` })

test('processes all 157 cached identities in batches and skips completed rows on rerun', async () => {
  const f = fixture(157)
  const identities = () => f.db.prepare(`
    SELECT partner_sku, psku_code, listing_status, last_fetched_at FROM marketplace_listings ORDER BY partner_sku
  `).all()
  try {
    const before = identities()
    let logins = 0
    let calls = 0
    const open = async () => {
      logins++
      assert.equal(f.repository.reserveNoonSample(project, f.now()), false)
      return { readOfferMetadata: async sku => { calls++; return metadata(sku) } }
    }
    const run = () => syncNoonMetadata(f.repository, project, open, f.advance, f.now)
    assert.deepEqual(await run(), { total: 157, enriched: 157, skipped: 0, failed: 0, remaining: 0 })
    assert.equal(logins, 16)
    assert.equal(calls, 157)
    assert.deepEqual(await run(), { total: 157, enriched: 0, skipped: 157, failed: 0, remaining: 0 })
    assert.equal(calls, 157)
    assert.deepEqual(identities(), before)
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM marketplace_listings WHERE metadata_status = 'complete' AND metadata_fetched_at IS NOT NULL AND image_url IS NULL AND description IS NULL").get().count, 157)
  } finally { f.close() }
})

test('records a throttled attempt, respects Retry-After, and resumes only unfinished listings', async () => {
  const f = fixture(3)
  try {
    const run = open => syncNoonMetadata(f.repository, project, open, f.advance, f.now)
    const stopped = await run(async () => ({ readOfferMetadata: async sku => {
      if (sku === 'SKU001') throw new NoonError(429, 'Noon rate limited the request.', 120, 429)
      return metadata(sku)
    } }))
    assert.deepEqual(stopped, { total: 3, enriched: 1, skipped: 0, failed: 1, remaining: 1,
      stopped: 'Noon rate limited the request.' })
    const row = f.db.prepare("SELECT metadata_status, metadata_fetched_at, metadata_attempted_at FROM marketplace_listings WHERE partner_sku = 'SKU001'").get()
    assert.equal(row.metadata_status, 'failed')
    assert.equal(row.metadata_fetched_at, null)
    assert.ok(row.metadata_attempted_at)
    await f.advance(119_000)
    assert.match((await run(async () => assert.fail())).stopped, /cooldown/)
    await f.advance(2000)
    const called = []
    assert.deepEqual(await run(async () => ({ readOfferMetadata: async sku => {
      called.push(sku)
      return metadata(sku)
    } })), { total: 3, enriched: 2, skipped: 1, failed: 0, remaining: 0 })
    assert.deepEqual(called.sort(), ['SKU001', 'SKU002'])
  } finally { f.close() }
})

test('continues after metadata failures and preserves good metadata', async () => {
  const f = fixture(3)
  try {
    f.repository.enrichNoonListing(project, 'SKU000', { title: 'Existing title', noonSku: null }, importedAt)
    const attempts = new Map()
    const result = await syncNoonMetadata(f.repository, project, async () => ({
      readOfferMetadata: async sku => {
        attempts.set(sku, (attempts.get(sku) ?? 0) + 1)
        if (sku === 'SKU000') {
          throw new NoonError(502, 'Temporary fixture failure.', undefined, 503)
        }
        return sku === 'SKU001' ? metadata(sku) : null
      },
    }), f.advance, f.now)
    assert.deepEqual(result, { total: 3, enriched: 1, skipped: 1, failed: 1, remaining: 0 })
    assert.equal(attempts.get('SKU000'), 1)
    assert.equal(attempts.get('SKU001'), 1)
    const row = f.db.prepare("SELECT title, metadata_fetched_at, metadata_status FROM marketplace_listings WHERE partner_sku = 'SKU000'").get()
    assert.equal(row.title, 'Existing title')
    assert.equal(row.metadata_fetched_at, importedAt)
    assert.equal(row.metadata_status, 'failed')
  } finally { f.close() }
})
