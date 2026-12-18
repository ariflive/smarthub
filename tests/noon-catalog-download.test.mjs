import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectCatalogExport } from '../dist/server/server/noon/catalog-download.js'
import { maxReportBytes } from '../dist/server/server/noon/catalog-report.js'

const host = 'reports.example.com'
const reportUrl = `https://${host}/catalogue?signature=fixture-secret`
const session = (download_url = reportUrl, export_status = 'COMPLETE') => ({
  async getExportStatus(code) {
    assert.equal(code, 'fixture-export')
    return { download_url, export_status }
  },
})
const inspect = (request, noon = session(), trustedHost = host) =>
  inspectCatalogExport(noon, 'fixture-export', trustedHost, request)

test('downloads a completed report without credentials and returns only aggregate coverage', async () => {
  const summary = await inspect(async (url, options) => {
    assert.equal(url.href, reportUrl)
    assert.equal(options.method, 'GET')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.headers, undefined)
    assert.equal(options.redirect, 'error')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.ok(options.signal instanceof AbortSignal)
    return new Response('Partner SKU\tNoon Status\tTitle\nA\tLive\tAlpha\nA\tother-secret\t\nB\t\tBeta\n\tLive\tIgnored')
  })
  assert.deepEqual(summary, {
    format: 'TSV', totalRows: 4, totalProducts: 3, uniquePartnerSkus: 2,
    listingStatuses: { live: 1, inactive: 0, not_live: 0, missing: 1, other: 1 },
    availableFields: [
      { column: 'partner_sku', populatedRows: 3 },
      { column: 'title', populatedRows: 2 },
      { column: 'noon_status', populatedRows: 2 },
    ],
  })
})

test('rejects unsafe URLs and incomplete exports before downloading', async () => {
  const request = () => assert.fail('Unexpected download')
  for (const url of [
    `http://${host}/a`, `https://${host}.example.net/a`, `https://user@${host}/a`,
    `https://${host}:8443/a`, `https://${host}/a#fragment`, 'https://127.0.0.1/a',
  ]) {
    await assert.rejects(inspect(request, session(url)), /trusted HTTPS download host/)
  }
  await assert.rejects(inspect(request, session(), '127.0.0.1'), /trusted report download hostname/)
  await assert.rejects(inspect(request, session(reportUrl, 'PENDING')), /no completed report/)
  await assert.rejects(inspect(request, session(null)), /no completed report/)
})

test('enforces the size limit on headers and streamed bytes and cancels oversized bodies', async () => {
  await assert.rejects(inspect(async () => new Response('small', {
    headers: { 'Content-Length': String(maxReportBytes + 1) },
  })), /16 MiB/)
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(maxReportBytes))
      controller.enqueue(Uint8Array.of(1))
    },
    cancel() { cancelled = true },
  })
  await assert.rejects(inspect(async () => new Response(body)), /16 MiB/)
  assert.equal(cancelled, true)
})

test('validates report bytes and sanitizes transport errors', async () => {
  await assert.rejects(inspect(async () => new Response('<html>')), /valid UTF-8 CSV or TSV/)
  await assert.rejects(inspect(async () => new Response('sku,title\nA,Alpha')), /Partner SKU column/)
  await assert.rejects(inspect(async () => new Response(null, { status: 302 })), /HTTP 302/)
  await assert.rejects(inspect(async () => { throw new Error(reportUrl) }), {
    message: 'The Noon report download failed.',
  })
  await assert.rejects(inspect(async () => { throw new DOMException(reportUrl, 'TimeoutError') }), {
    message: 'The Noon report download timed out.',
  })
})
