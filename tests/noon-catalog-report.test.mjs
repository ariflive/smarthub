import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { openNoonProductSession } from '../dist/server/server/noon/client.js'

const credentials = {
  keyId: 'fixture', projectCode: 'fixture-project',
  privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
}

test('parses Seller Lab CSV and TSV coverage without assuming report completeness', () => {
  const text = ['Partner SKU,Title,Description,Image URL',
    '00001,Example,A description,https://images.example.com/a.jpg',
    '00002,Second,,', '00002,Duplicate,,', ',ignored,,'].join('\r\n')
  const report = parseCatalogReport(Buffer.from('\uFEFF' + text))
  assert.equal(report.format, 'CSV')
  assert.equal(report.totalRows, 4)
  assert.equal(report.uniquePartnerSkus, 2)
  assert.equal(report.rowsWithDescription, 1)
  assert.equal(report.rowsWithImageUrl, 1)
  assert.equal(report.listings[0].description, 'A description')
  assert.equal(report.listings[0].imageUrl, 'https://images.example.com/a.jpg')
  assert.equal(parseCatalogReport(Buffer.from('partner_sku\ttitle\n00001\tExample')).format, 'TSV')
  assert.throws(() => parseCatalogReport(Buffer.from('sku,title\nABC,Example')), /Partner SKU column/)
  assert.throws(() => parseCatalogReport(Buffer.from([0x50, 0x4b, 0x03, 0x04])), /CSV or TSV/)
  assert.throws(() => parseCatalogReport(new Uint8Array(16 * 1024 * 1024 + 1)), /16 MiB/)
})

test('Noon client exposes read-only catalog discovery and export creation and polling operations', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-readonly-noon-test-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  const calls = []
  try {
    const request = async (input, options) => {
      const url = new URL(input)
      calls.push({ path: url.pathname, method: options.method ?? 'GET' })
      if (url.pathname.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'fixture=private' } })
      assert.equal(options.headers.Cookie, 'fixture=private')
      return Response.json({ export_categories: [] })
    }
    const session = await openNoonProductSession(credentials, repository.noonRequests(credentials.projectCode), request)
    assert.deepEqual(await session.listExportCategories(), [])
    assert.equal('createExport' in session, true)
    assert.equal('getExportStatus' in session, true)
    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET'])
    assert.equal(calls.some(call => /\/export\/(?:create|status)$/.test(call.path)), false)
  } finally {
    repository.close()
  }
})
