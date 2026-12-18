import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { openNoonProductSession, NoonError } from '../dist/server/server/noon/client.js'

const project = 'export-fixture'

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

test('createExport posts to the official CreateExport endpoint and returns export_code', async () => {
  const requests = []
  const { session } = await sessionWith(async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: init.body })
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/create')) {
      assert.equal(init.method, 'POST')
      assert.equal(init.headers.Cookie, 'fixture=session')
      const body = JSON.parse(init.body)
      assert.equal(body.export_category_code, 'noon_catalog_globalcatalogexport')
      assert.equal(body.params.country, 'ae')
      assert.equal(body.params.noon_status, 'live')
      return Response.json({ export_code: 'EXPORT-123' })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  const result = await session.createExport('noon_catalog_globalcatalogexport', { country: 'ae', noon_status: 'live' })

  assert.equal(requests.length, 2)
  assert.equal(requests[1].url.endsWith('/impex/v1/export/create'), true)
  assert.equal(result.export_code, 'EXPORT-123')
})

test('getExportStatus posts to the official GetExportStatus endpoint and returns status and download_url', async () => {
  const requests = []
  const { session } = await sessionWith(async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: init.body })
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/status')) {
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      assert.equal(body.export_code, 'EXPORT-123')
      return Response.json({ export_status: 'COMPLETE', download_url: 'https://cdn.example.com/report.csv' })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  const result = await session.getExportStatus('EXPORT-123')

  assert.equal(requests.length, 2)
  assert.equal(requests[1].url.endsWith('/impex/v1/export/status'), true)
  assert.equal(result.export_status, 'COMPLETE')
  assert.equal(result.download_url, 'https://cdn.example.com/report.csv')
})

test('getExportStatus returns null download_url when not yet complete', async () => {
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/status')) {
      return Response.json({ export_status: 'PENDING' })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  const result = await session.getExportStatus('EXPORT-123')

  assert.equal(result.export_status, 'PENDING')
  assert.equal(result.download_url, null)
})

test('createExport reuses the existing session authentication cookie', async () => {
  const cookieValues = []
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/create')) {
      cookieValues.push(String(init.headers.Cookie))
      return Response.json({ export_code: 'EXPORT-123' })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await session.createExport('noon_catalog_globalcatalogexport', { country: 'ae' })
  assert.equal(cookieValues.length, 1)
  assert.equal(cookieValues[0], 'fixture=session')
})

test('createExport throws NoonError when the API returns a non-ok response', async () => {
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/create')) {
      return new Response(JSON.stringify({ status: { status_id: 1, status_code: 'FORBIDDEN', message: 'no access' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await assert.rejects(session.createExport('noon_catalog_globalcatalogexport', { country: 'ae' }),
    (error) => {
      assert.ok(error instanceof NoonError)
      assert.equal(error.status, 502)
      assert.equal(error.upstreamStatus, 403)
      return true
    })
})

test('getExportStatus throws NoonError when the API returns a non-ok response', async () => {
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/status')) {
      return new Response(JSON.stringify({ status: { status_id: 1, status_code: 'NOT_FOUND', message: 'not found' } }),
        { status: 404, headers: { 'Content-Type': 'application/json' } })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await assert.rejects(session.getExportStatus('EXPORT-123'),
    (error) => {
      assert.ok(error instanceof NoonError)
      assert.equal(error.status, 502)
      assert.equal(error.upstreamStatus, 404)
      return true
    })
})

test('createExport rejects malformed responses missing export_code', async () => {
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/create')) {
      return Response.json({ status_code: 'OK' })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await assert.rejects(session.createExport('noon_catalog_globalcatalogexport', { country: 'ae' }),
    /invalid export creation response/)
})

test('getExportStatus rejects malformed responses missing export_status', async () => {
  const { session } = await sessionWith(async (url, init) => {
    if (String(url).endsWith('/identity/public/v1/api/login')) {
      return new Response(null, { headers: { 'Set-Cookie': 'fixture=session' } })
    }
    if (String(url).endsWith('/impex/v1/export/status')) {
      return Response.json({ download_url: 'https://cdn.example.com/report.csv' })
    }
    assert.fail('Unexpected endpoint: ' + url)
  })

  await assert.rejects(session.getExportStatus('EXPORT-123'),
    /invalid export status response/)
})
