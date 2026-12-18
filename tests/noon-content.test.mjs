import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { openNoonProductSession, NoonError, parseNoonContent } from '../dist/server/server/noon/client.js'

const project = 'content-fixture'

function credentials() {
  return {
    keyId: 'fixture-key-id',
    projectCode: project,
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }
}

async function sessionWith(request) {
  const creds = credentials()
  const coordinator = {
    request: (_operation, operation) => operation(),
  }
  const session = await openNoonProductSession(creds, coordinator, request)
  return { session, creds }
}

test('readContent posts to the official GetContent endpoint with the sku_parent body', async () => {
  const requests = []
  const { session } = await sessionWith(async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: init.body })
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/content/v1/product/content/get')) {
      return Response.json({
        sku_parent: 'PARENT-1',
        attributes: { product_title: { values: [{ value: 'Fixture product', language: 'LANGUAGE_EN' }] } },
        images: [
          { url: 'https://cdn.example.com/img.jpg', sort: 1, visibility: 'VISIBILITY_STATUS_VISIBLE',
            review_status: 'REVIEW_STATUS_VALID', issues: [] },
        ],
        statuses: [
          { language: 'LANGUAGE_EN', content: { completeness: '100%', missing_attributes: [], invalid_attributes: [] },
            qc: { status: 'QC_STATUS_APPROVED', rejection_reasons: [], comment: '' },
            overall_status: 'OVERALL_STATUS_ACTIVE', errors: [] },
        ],
      })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  const result = await session.readContent('PARENT-1')

  assert.equal(requests.length, 2)
  assert.equal(requests[0].url.endsWith('/identity/public/v1/api/login'), true)
  assert.equal(requests[1].url.endsWith('/content/v1/product/content/get'), true)
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].body, JSON.stringify({ sku_parent: 'PARENT-1' }))
  assert.equal(result.skuParent, 'PARENT-1')
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].reviewStatus, 'REVIEW_STATUS_VALID')
  assert.equal(result.statuses[0].overallStatus, 'OVERALL_STATUS_ACTIVE')
})

test('readContent reuses the existing session authentication cookie', async () => {
  const cookieValues = []
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/content/v1/product/content/get')) {
      cookieValues.push(String(init.headers.Cookie))
      return Response.json({ sku_parent: 'PARENT-1', attributes: {}, images: [], statuses: [] })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await session.readContent('PARENT-1')
  assert.equal(cookieValues.length, 1)
  assert.equal(cookieValues[0], 'fixture=session')
})

test('readContent throws NoonError when the API returns a non-ok response', async () => {
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/content/v1/product/content/get')) {
      return new Response(JSON.stringify({ status: { status_id: 1, status_code: 'INVALID_ARGUMENT', message: 'bad sku_parent', details: [] } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await assert.rejects(session.readContent('BAD-PARENT'), (error) => {
    assert.ok(error instanceof NoonError)
    assert.equal(error.status, 502)
    assert.equal(error.upstreamStatus, 400)
    return true
  })
})

test('parseNoonContent validates required fields and rejects malformed responses', () => {
  const valid = parseNoonContent({
    sku_parent: 'PARENT-1',
    attributes: {},
    images: [],
    statuses: [],
  })
  assert.equal(valid.skuParent, 'PARENT-1')
  assert.deepEqual(valid.images, [])
  assert.deepEqual(valid.statuses, [])

  assert.throws(() => parseNoonContent({ sku_parent: 'PARENT-1', attributes: {}, images: [], statuses: 'not-an-array' }),
    /invalid content data/)
  assert.throws(() => parseNoonContent({ sku_parent: 'PARENT-1', attributes: {}, images: 'not-an-array', statuses: [] }),
    /invalid content data/)
  assert.throws(() => parseNoonContent({ attributes: {}, images: [], statuses: [] }),
    /invalid content data/)
  assert.throws(() => parseNoonContent('not-an-object'), /invalid content data/)
})

test('parseNoonContent validates image and status fields', () => {
  assert.throws(() => parseNoonContent({
    sku_parent: 'PARENT-1', attributes: {},
    images: [{ url: 'https://cdn.example.com/img.jpg', sort: 1 }],
    statuses: [],
  }), /invalid content data/)

  assert.throws(() => parseNoonContent({
    sku_parent: 'PARENT-1', attributes: {}, images: [],
    statuses: [{ language: 'LANGUAGE_EN' }],
  }), /invalid content data/)
})
