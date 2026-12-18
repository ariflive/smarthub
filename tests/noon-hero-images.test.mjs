import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import { parseCatalogReport } from '../dist/server/server/noon/catalog-report.js'
import { syncNoonHeroImages } from '../dist/server/server/noon/hero-images.js'

const project = 'fixture-project'
const parent = 'Z0123456789ABCDEF0123Z'
const url = 'https://z.nooncdn.com/p/hero.png'
const credentials = { projectCode: project, keyId: 'fixture',
  privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }) }
const image = { url, sort: 2, review_status: 'REVIEW_STATUS_VALID', visibility: 'VISIBILITY_STATUS_VISIBLE', issues: [] }

function setup(t) {
  process.env.SMARTHUB_DATA_DIR = mkdtempSync(join(tmpdir(), 'smarthub-hero-'))
  const repo = openCatalogRepository()
  t.after(() => repo.close())
  const now = Date.now()
  repo.reserveNoonSample(project, now)
  const report = parseCatalogReport(Buffer.from([
    'partner_sku,noon_sku,noon_status,image_url',
    'A,' + parent + '-1,live,',
    'B,' + parent + '-2,live,',
    'C,' + parent + '-3,live,https://f.nooncdn.com/p/keep.png',
    'D,,live,',
  ].join('\n')))
  repo.noonImports.importReport(project, 'ae', report, new Date(now).toISOString(),
    { exportCode: 'fixture-export', reservationUntil: now + 60000 })
  return repo
}

function transport(calls, reply) {
  return async (input, init) => {
    const target = new URL(input)
    if (target.pathname.endsWith('/login')) return new Response(null, { headers: { 'Set-Cookie': 'test=fixture' } })
    calls.push([target.href, init.body])
    if (target.pathname === '/content/v1/product/content/get') return reply()
    if (target.href !== url || init.redirect !== 'manual' || init.headers || init.credentials !== 'omit') throw new Error('Unexpected download')
    return new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'))
  }
}

test('shares the first approved visible image by parent and skips populated rows on repeat', async t => {
  const repo = setup(t)
  const calls = []
  const request = transport(calls, () => Response.json({ sku_parent: parent, attributes: {}, statuses: [],
    images: [{ ...image, sort: 1, visibility: 'VISIBILITY_STATUS_HIDDEN', url: 'https://f.nooncdn.com/hidden' },
      { ...image, sort: 0, review_status: 'REVIEW_STATUS_PENDING', url: 'https://f.nooncdn.com/pending' },
      { ...image, sort: 3, url: 'https://f.nooncdn.com/later' }, { ...image, sort: -1 }, { ...image, sort: -2, url: ' ' }] }))
  const run = () => syncNoonHeroImages(repo, credentials, 'ae', request)
  assert.equal((await run()).saved, 2)
  assert.equal((await run()).parents, 0)
  assert.deepEqual(calls, [['https://noon-api-gateway.noon.partners/content/v1/product/content/get',
    JSON.stringify({ sku_parent: parent })], [url, undefined]])
  const rows = repo.readCachedProducts().products
  assert.equal(rows.filter(row => row.cachedImageUrl).length, 2)
  assert.equal(rows.find(row => row.partnerSku === 'C').imageUrl, 'https://f.nooncdn.com/p/keep.png')
  assert.equal(rows.find(row => row.partnerSku === 'D').imageUrl, null)
})

test('single check verifies just one cached listing, rejects mismatches and reuses disk cache', async t => {
  const repo = setup(t)
  const calls = []
  const run = (value, sku = parent) => syncNoonHeroImages(repo, credentials, 'ae',
    transport(calls, () => Response.json({ sku_parent: parent, attributes: {}, statuses: [], images: [image], ...value })),
    undefined, { single: true, parent: sku })
  assert.equal((await run({}, 'N12345678V')).parents, 0)
  assert.equal(calls.length, 0)
  assert.equal((await run({ sku_parent: 'other' })).matched, 0)
  assert.equal((await run({ images: [] })).diagnostic, 'no-images')
  const rejected = await run({ images: [{ ...image, url: 'https://private:private@EXAMPLE.invalid:8443/private?key=private#private' }] })
  assert.equal(rejected.diagnostic, 'untrusted-host')
  assert.equal(rejected.rejectedHost, 'example.invalid')
  assert.doesNotMatch(JSON.stringify(rejected), /private|8443|https:/)
  assert.equal(calls.length, 3)
  assert.equal(repo.missingNoonImages(project, 'ae').length, 2)
  assert.equal((await run({})).saved, 1)
  assert.equal(repo.missingNoonImages(project, 'ae').length, 1)
  assert.equal((await run({})).saved, 1)
  assert.equal(calls.filter(([input]) => input === url).length, 1)
})

test('GetContent honors the Noon cooldown and retains the original listing on failure', async t => {
  const repo = setup(t)
  const before = repo.readCachedProducts()
  const calls = []
  const request = transport(calls, () => new Response(null, { status: 429, headers: { 'X-Ratelimit-Retry-After': '90' } }))
  const result = await syncNoonHeroImages(repo, credentials, 'ae', request)
  assert.equal(result.httpStatus, 429)
  assert.equal(calls.length, 1)
  assert.deepEqual(repo.readCachedProducts(), before)
})

test('single check distinguishes CDN failures without exposing response data', async t => {
  const repo = setup(t)
  const before = repo.readCachedProducts()
  const api = transport([], () => Response.json({ sku_parent: parent, attributes: {}, statuses: [], images: [image] }))
  for (const [response, reason] of [
    [new Response('private', { status: 403 }), 'cdn-http-403'],
    [Response.redirect('https://example.invalid/private'), 'cdn-http-302'],
    [new Response('private'), 'unsupported-image-bytes'],
    [new Response('private', { headers: { 'Content-Length': '6000000' } }), 'image-too-large'],
    [null, 'cdn-request'],
  ]) {
    const result = await syncNoonHeroImages(repo, credentials, 'ae', async (input, init) => {
      if (String(input) !== url) return api(input, init)
      if (!response) throw new Error('private')
      return response
    }, undefined, { single: true })
    assert.equal(result.matched, 1)
    assert.equal(result.failed, 1)
    assert.equal(result.diagnostic, reason)
    assert.doesNotMatch(JSON.stringify(result), /private|https:/)
  }
  assert.deepEqual(repo.readCachedProducts(), before)
})
