import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'
import {
  amazonEuSpApiEndpoint,
  amazonUaeMarketplaceId,
  amazonUserAgent,
  createAmazonSpApiClient,
} from '../dist/server/server/amazon/client.js'
import { amazonEndpointQuotas } from '../dist/server/server/amazon/request-coordinator.js'
import { amazonRateScopeId, parseAmazonCredentials }
  from '../dist/server/server/amazon/credentials.js'
import { AmazonLwaError, createAmazonLwaTokenProvider }
  from '../dist/server/server/amazon/lwa.js'

const credentials = {
  clientId: 'fixture-client-id', clientSecret: 'fixture-client-secret', refreshToken: 'fixture-refresh-token',
}
const tokenProvider = { getAccessToken: async () => 'fixture-access-token' }

function repositories() {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-amazon-coordinator-'))
  process.env.SMARTHUB_DATA_DIR = directory
  return [openCatalogRepository(), openCatalogRepository()]
}

test('validates credential values and derives a stable non-secret coordination scope', () => {
  assert.deepEqual(parseAmazonCredentials({ client_id: credentials.clientId,
    client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken }), credentials)
  assert.throws(() => parseAmazonCredentials({ client_id: '', client_secret: 'private', refresh_token: 'private' }),
    error => error.message === 'Invalid Amazon credentials' && !error.message.includes('private'))
  assert.equal(amazonRateScopeId(credentials), amazonRateScopeId(credentials))
  assert.notEqual(amazonRateScopeId(credentials), credentials.refreshToken)
})

test('exchanges LWA credentials once for concurrent callers and refreshes before token expiry', async () => {
  let now = 10_000
  let exchanges = 0
  const calls = []
  const provider = createAmazonLwaTokenProvider(credentials, async (url, init) => {
    exchanges++
    calls.push({ url, init })
    return Response.json({ access_token: `access-${exchanges}`, expires_in: 100 })
  }, async () => {}, () => now)
  const [first, concurrent] = await Promise.all([provider.getAccessToken(), provider.getAccessToken()])
  assert.equal(first, 'access-1')
  assert.equal(concurrent, first)
  assert.equal(exchanges, 1)
  assert.equal(calls[0].url, 'https://api.amazon.com/auth/o2/token')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.equal(calls[0].init.headers['user-agent'], undefined)
  assert.equal(calls[0].init.headers['x-amz-date'], undefined)
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].init.body)), {
    grant_type: 'refresh_token', refresh_token: credentials.refreshToken,
    client_id: credentials.clientId, client_secret: credentials.clientSecret,
  })
  now += 91_000
  assert.equal(await provider.getAccessToken(), 'access-2')
  assert.equal(exchanges, 2)
})

test('retries LWA throttling after Retry-After and bounds transient retries without leaking bodies', async () => {
  let attempt = 0
  const pauses = []
  const provider = createAmazonLwaTokenProvider(credentials, async () => {
    attempt++
    if (attempt === 1) return new Response('private token endpoint details', {
      status: 429, headers: { 'Retry-After': '2' },
    })
    return Response.json({ access_token: 'fixture-token', expires_in: 3600 })
  }, async delay => { pauses.push(delay) })
  assert.equal(await provider.getAccessToken(), 'fixture-token')
  assert.deepEqual(pauses, [2000])

  let transientAttempts = 0
  const failing = createAmazonLwaTokenProvider(credentials, async () => {
    transientAttempts++
    return new Response('private response detail', { status: 503 })
  }, async () => {})
  await assert.rejects(failing.getAccessToken(), error =>
    error instanceof AmazonLwaError && error.status === 503 && !error.message.includes('private'))
  assert.equal(transientAttempts, 3)
})

test('constructs only documented UAE GET requests and returns rate-limit metadata', async () => {
  const requests = []
  const client = createAmazonSpApiClient(credentials, {
    request: async (_endpoint, operation) => operation(),
  }, async (url, init) => {
    requests.push({ url, init })
    return Response.json({ fixture: true }, { headers: {
      'x-amzn-RateLimit-Limit': '2.0', 'x-amzn-RequestId': 'fixture-request-id',
    } })
  }, { tokenProvider })

  const listing = await client.searchListingsItems('seller/id', {
    pageSize: 20, pageToken: 'listing-next', includedData: ['summaries', 'fulfillmentAvailability'],
  })
  assert.match(requests[0].url, new RegExp(`^${amazonEuSpApiEndpoint}/listings/2021-08-01/items/seller%2Fid\\?`))
  const listingUrl = new URL(requests[0].url)
  assert.equal(listingUrl.searchParams.get('marketplaceIds'), amazonUaeMarketplaceId)
  assert.equal(listingUrl.searchParams.get('pageToken'), 'listing-next')
  assert.equal(listingUrl.searchParams.get('includedData'), 'summaries,fulfillmentAvailability')
  assert.equal(requests[0].init.method, 'GET')
  assert.equal(requests[0].init.headers['x-amz-access-token'], 'fixture-access-token')
  assert.equal(requests[0].init.headers['user-agent'], amazonUserAgent)
  assert.match(requests[0].init.headers['x-amz-date'], /^\d{8}T\d{6}Z$/)
  assert.deepEqual(listing, { data: { fixture: true }, rateLimit: '2.0', requestId: 'fixture-request-id' })

  await client.getListingsItem('seller', 'sku/one', {
    includedData: ['summaries', 'attributes', 'issues', 'relationships', 'productTypes'],
  })
  const detailUrl = new URL(requests[1].url)
  assert.equal(detailUrl.pathname, '/listings/2021-08-01/items/seller/sku%2Fone')
  assert.equal(detailUrl.searchParams.get('marketplaceIds'), amazonUaeMarketplaceId)
  assert.equal(detailUrl.searchParams.get('includedData'),
    'summaries,attributes,issues,relationships,productTypes')
  assert.equal(requests[1].init.method, 'GET')
  await client.getCatalogItem('B0ASIN', { includedData: ['summaries', 'images'] })
  await client.searchCatalogItems({ identifiers: ['B0ASIN'], identifiersType: 'ASIN', pageSize: 5 })
  await client.getInventorySummaries({ sellerSkus: ['SKU-A', 'SKU-B'], nextToken: 'stock-next' })
  assert.ok(requests.every(call => call.init.method === 'GET'))
  const catalog = new URL(requests[3].url)
  assert.equal(catalog.searchParams.get('identifiers'), 'B0ASIN')
  const stock = new URL(requests[4].url)
  assert.equal(stock.searchParams.get('sellerSkus'), 'SKU-A,SKU-B')
  assert.equal(stock.searchParams.get('nextToken'), 'stock-next')
  assert.equal(stock.searchParams.get('granularityType'), 'Marketplace')
  assert.equal(stock.searchParams.get('granularityId'), amazonUaeMarketplaceId)
  for (const call of requests) {
    assert.equal(call.init.headers['user-agent'], amazonUserAgent)
    assert.match(call.init.headers['x-amz-date'], /^\d{8}T\d{6}Z$/)
  }
})

test('matches the published getListingsItem rate and burst metadata', () => {
  assert.deepEqual(amazonEndpointQuotas.getListingsItem, {
    rateRequests: 5, rateWindowMs: 1000, burstRequests: 10, burstWindowMs: 1000,
  })
})

test('rejects non-retryable errors safely and bounds SP-API transient retries', async () => {
  const [repository] = repositories()
  let now = 1000
  const coordinator = repository.amazonRequests('retry-fixture', async ms => { now += ms }, () => now)
  try {
    let attempts = 0
    const client = createAmazonSpApiClient(credentials, coordinator, async () => {
      attempts++
      return attempts < 3 ? new Response('private upstream body', { status: 503 }) :
        Response.json({ ok: true })
    }, { tokenProvider })
    assert.deepEqual((await client.searchListingsItems('seller')).data, { ok: true })
    assert.equal(attempts, 3)

    const denied = createAmazonSpApiClient(credentials, coordinator, async () =>
      new Response('private authorization details', { status: 403 }), { tokenProvider })
    await assert.rejects(denied.getListingsItem('seller', 'sku'), error =>
      error.status === 403 && !error.message.includes('private authorization'))
  } finally {
    repository.close()
  }
})

test('honors Retry-After cooldown across separate repository connections and endpoint classes', async () => {
  const [first, second] = repositories()
  let now = 5000
  const pause = async ms => { now += ms }
  const one = first.amazonRequests('cooldown-fixture', pause, () => now)
  const two = second.amazonRequests('cooldown-fixture', pause, () => now)
  try {
    const throttled = await one.request('getListingsItem', async () =>
      new Response(null, { status: 429, headers: { 'Retry-After': '3' } }), { retrySafe: false })
    assert.equal(throttled.status, 429)
    let calledAt = 0
    await two.request('getCatalogItem', async () => { calledAt = now; return new Response(null) },
      { retrySafe: false })
    assert.ok(calledAt >= 8000)
  } finally {
    first.close()
    second.close()
  }
})

test('applies documented operation rate and burst defaults through shared SQLite quota reservations', async () => {
  const [first, second] = repositories()
  let now = 20_000
  const pause = async ms => { now += ms }
  const one = first.amazonRequests('quota-fixture', pause, () => now)
  const two = second.amazonRequests('quota-fixture', pause, () => now)
  try {
    const times = []
    await one.request('searchCatalogItems', async () => { times.push(now); return true })
    await two.request('searchCatalogItems', async () => { times.push(now); return true })
    assert.equal(times.length, 2)
    assert.ok(times[1] - times[0] >= 1000)
  } finally {
    first.close()
    second.close()
  }
})

test('uses a lower x-amzn rate limit observed by one process in other Amazon processes', async () => {
  const [first, second] = repositories()
  let now = 40_000
  const waits = []
  const pause = async ms => { waits.push(ms); now += ms }
  const one = first.amazonRequests('dynamic-quota-fixture', pause, () => now)
  const two = second.amazonRequests('dynamic-quota-fixture', pause, () => now)
  try {
    await one.request('searchListingsItems', async () => new Response(null, {
      status: 200, headers: { 'x-amzn-RateLimit-Limit': '0.5' },
    }), { retrySafe: false })
    let secondCallAt = 0
    await two.request('searchListingsItems', async () => { secondCallAt = now; return new Response(null) },
      { retrySafe: false })
    assert.ok(secondCallAt >= 42_500)
    assert.ok(waits.some(ms => ms >= 2500))
  } finally {
    first.close()
    second.close()
  }
})

test('applies an abortable request timeout to SP-API GET calls', async () => {
  let signal
  const client = createAmazonSpApiClient(credentials, {
    request: (_endpoint, operation) => operation(),
  }, async (_url, init) => {
    signal = init.signal
    return new Promise((_resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Mock request was not aborted.')), 1000)
      signal.addEventListener('abort', () => {
        clearTimeout(deadline)
        reject(signal.reason)
      }, { once: true })
    })
  }, { tokenProvider, timeoutMs: 5 })
  await assert.rejects(client.searchListingsItems('seller'), /timed out/)
  assert.equal(signal.aborted, true)
})
