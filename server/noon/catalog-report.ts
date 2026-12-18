import { parse } from 'csv-parse/sync'

export const maxReportBytes = 16 * 1024 * 1024
export class CatalogReportError extends Error {}

export interface NoonCatalogListing {
  partnerSku: string
  noonSku: string | null
  pskuCode: string | null
  title: string | null
  listingStatus: string | null
  description: string | null
  imageUrl: string | null
}

export function parseCatalogReport(bytes: Uint8Array) {
  if (bytes.byteLength > maxReportBytes) {
    throw new CatalogReportError('The Seller Lab report exceeded the 16 MiB import limit.')
  }
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    throw new CatalogReportError('The Seller Lab report must be UTF-8 CSV or TSV; ZIP-based workbooks are unsupported.')
  }
  let rows: string[][]
  let format: 'CSV' | 'TSV'
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (text.includes('\0') || /^\s*(?:<|\{|\[)/.test(text)) throw new CatalogReportError('Invalid report')
    const firstRecord = text.trimStart().split(/\r?\n/, 1)[0]
    format = firstRecord.includes('\t') ? 'TSV' : 'CSV'
    rows = parse(text, { delimiter: format === 'TSV' ? '\t' : ',', bom: true, skip_empty_lines: true })
  } catch {
    throw new CatalogReportError('The Seller Lab report is not valid UTF-8 CSV or TSV.')
  }

  const [header = [], ...data] = rows
  const columns = header.map(column => column.trim().toLowerCase().replaceAll(' ', '_'))
  const sku = columns.indexOf('partner_sku')
  if (sku === -1 || sku !== columns.lastIndexOf('partner_sku')) {
    throw new CatalogReportError('The Seller Lab report must contain exactly one Partner SKU column.')
  }
  const optional = (row: string[], field: string) => {
    const index = columns.indexOf(field)
    return index === columns.lastIndexOf(field) && row[index]?.trim() ? row[index] : null
  }
  const listings: NoonCatalogListing[] = []
  for (const row of data) {
    const partnerSku = row[sku]
    if (!partnerSku.trim()) continue
    const imageUrl = optional(row, 'image_url')
    listings.push({
      partnerSku,
      noonSku: optional(row, 'noon_sku'),
      pskuCode: optional(row, 'psku_code'),
      title: optional(row, 'title'),
      listingStatus: optional(row, 'noon_status'),
      description: optional(row, 'description'),
      imageUrl: imageUrl && URL.canParse(imageUrl) && new URL(imageUrl).protocol === 'https:' ? imageUrl : null,
    })
  }
  const products = []
  const seen = new Set<string>()
  for (const { description: _description, imageUrl: _imageUrl, ...product } of listings) {
    if (products.length === 10) break
    if (seen.has(product.partnerSku)) continue
    seen.add(product.partnerSku)
    products.push(product)
  }
  return {
    format,
    columns,
    totalRows: data.length,
    uniquePartnerSkus: new Set(listings.map(listing => listing.partnerSku)).size,
    rowsWithDescription: listings.filter(listing => listing.description !== null).length,
    rowsWithImageUrl: listings.filter(listing => listing.imageUrl !== null).length,
    products,
    listings,
  }
}
