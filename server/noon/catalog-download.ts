import { isIP } from 'node:net'
import { CatalogReportError, maxReportBytes, parseCatalogReport } from './catalog-report.js'
import type { NoonExportStatusResult, openNoonProductSession } from './client.js'

const fields = {
  partner_sku: 'partnerSku',
  noon_sku: 'noonSku',
  psku_code: 'pskuCode',
  title: 'title',
  noon_status: 'listingStatus',
  description: 'description',
  image_url: 'imageUrl',
} as const

export async function inspectCatalogExport(
  session: Pick<Awaited<ReturnType<typeof openNoonProductSession>>, 'getExportStatus'>,
  exportCode: string,
  trustedHost: string,
  request: typeof fetch = fetch,
) {
  const status = await session.getExportStatus(exportCode)
  const report = await downloadCatalogReport(status, trustedHost, request)
  return summarizeCatalogReport(report)
}

export async function downloadCatalogReport(
  status: NoonExportStatusResult, trustedHost: string, request: typeof fetch = fetch,
) {
  return parseCatalogReport(await downloadCatalogReportBytes(status, trustedHost, request))
}

export async function downloadCatalogReportBytes(
  status: NoonExportStatusResult, trustedHost: string, request: typeof fetch = fetch,
) {
  const host = trustedHost.trim().toLowerCase()
  if (isIP(host) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    throw new CatalogReportError('Provide the trusted report download hostname.')
  }
  if (status.export_status !== 'COMPLETE' || !status.download_url) {
    throw new CatalogReportError('The Noon export has no completed report available.')
  }

  const url = URL.parse(status.download_url)
  if (!url || url.protocol !== 'https:' || url.hostname !== host ||
      url.port || url.username || url.password || url.hash) {
    throw new CatalogReportError('The report URL did not match the trusted HTTPS download host.')
  }

  const tooLarge = new CatalogReportError('The Noon report exceeded the 16 MiB download limit.')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    const response = await request(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(30_000),
    })
    const length = response.headers.get('content-length')
    if (length !== null && Number(length) > maxReportBytes) {
      await response.body?.cancel().catch(() => {})
      throw tooLarge
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new CatalogReportError(`Noon report download returned HTTP ${response.status} or an empty body.`)
    }
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxReportBytes) throw tooLarge
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  } catch (error) {
    if (error instanceof CatalogReportError) throw error
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new CatalogReportError('The Noon report download timed out.')
    }
    throw new CatalogReportError('The Noon report download failed.')
  }

  return Buffer.concat(chunks, size)
}

function summarizeCatalogReport(report: ReturnType<typeof parseCatalogReport>) {
  const listingStatuses = { live: 0, inactive: 0, not_live: 0, missing: 0, other: 0 }
  for (const listing of report.listings) {
    const status = listing.listingStatus?.trim().toLowerCase()
    switch (status) {
      case 'live':
      case 'inactive':
      case 'not_live':
        listingStatuses[status]++
        break
      default:
        listingStatuses[status ? 'other' : 'missing']++
    }
  }
  return {
    format: report.format,
    totalRows: report.totalRows,
    totalProducts: report.listings.length,
    uniquePartnerSkus: report.uniquePartnerSkus,
    listingStatuses,
    availableFields: Object.entries(fields)
      .filter(([column]) => report.columns.includes(column))
      .map(([column, property]) => ({
        column,
        populatedRows: report.listings.filter(listing => listing[property] !== null).length,
      })),
  }
}
