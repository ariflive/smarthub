import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkTrendyolProduction } from '../dist/server/server/trendyol/production-check.js'

const credentials = {
  sellerId: '1234567',
  environment: 'production',
  apiKey: 'fixture-key',
  apiSecret: 'fixture-secret',
}
process.env.SMARTHUB_TRENDYOL_UAE_SELLER_ID = credentials.sellerId

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smarthub-trendyol-check-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('requests one approved Product V2 item for UAE and accepts an empty page', async (t) => {
  const directory = await temporaryDirectory(t)
  const request = t.mock.fn(async (url, options) => {
    assert.equal(url, 'https://apigw.trendyol.com/integration/product/sellers/1234567/products/approved?supplierId=1234567&page=0&size=1')
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    assert.deepEqual(options.headers, {
      Authorization: 'Basic ' + Buffer.from('fixture-key:fixture-secret').toString('base64'),
      'User-Agent': '1234567 - SelfIntegration',
      storeFrontCode: 'AE',
      Accept: 'application/json',
    })
    return Response.json({ content: [] })
  })
  const outcomes = await Promise.allSettled([
    checkTrendyolProduction(credentials, directory, request),
    checkTrendyolProduction(credentials, directory, request),
  ])
  assert.equal(outcomes.find(result => result.status === 'fulfilled')?.value, 0)
  assert.match(outcomes.find(result => result.status === 'rejected')?.reason.message, /already locked/)
  await assert.rejects(checkTrendyolProduction(credentials, directory, request), /Wait \d+ seconds/)
  assert.equal(request.mock.callCount(), 1)
})

test('rejects stage credentials and other sellers before transport', async (t) => {
  const directory = await temporaryDirectory(t)
  const request = t.mock.fn()
  for (const override of [{ environment: 'stage' }, { sellerId: '123' }]) {
    await assert.rejects(checkTrendyolProduction({ ...credentials, ...override }, directory, request),
      /must match the configured seller/)
  }
  assert.equal(request.mock.callCount(), 0)
})

test('honors Retry-After across invocations and keeps vendor error bodies out of output', async (t) => {
  const directory = await temporaryDirectory(t)
  const start = Date.now()
  const request = t.mock.fn(async () => new Response('fixture-secret', {
    status: 429,
    headers: { 'Retry-After': '120' },
  }))
  await assert.rejects(checkTrendyolProduction(credentials, directory, request), {
    message: 'Trendyol throttled the check (HTTP 429). Wait for the cooldown before trying again.',
  })
  const nextAllowed = Number(await readFile(join(directory, 'trendyol-1234567-product-read.cooldown'), 'utf8'))
  assert.ok(nextAllowed >= start + 120_000)
  await assert.rejects(checkTrendyolProduction(credentials, directory, request), /Wait \d+ seconds/)
  assert.equal(request.mock.callCount(), 1)
})

test('rejects an invalid success response', async (t) => {
  const directory = await temporaryDirectory(t)
  await assert.rejects(
    checkTrendyolProduction(credentials, directory, async () => Response.json({ message: 'fixture' })),
    /unexpected Product V2 response/,
  )
})
