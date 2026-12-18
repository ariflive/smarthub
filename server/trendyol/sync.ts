import { setTimeout as wait } from 'node:timers/promises'
import type { SyncProgressCounts } from '../../shared/sync-progress.js'
import type { TrendyolCredentials } from './credentials.js'
import { readApprovedTrendyolPage, withTrendyolProductReads } from './production-check.js'
import type { openTrendyolRepository, TrendyolListing } from './repository.js'

const pageSize = 100
const offsetPages = 10_000 / pageSize
const maximumPages = 1000

class InvalidProductPage extends Error {
  constructor() { super('Trendyol returned an incomplete or inconsistent Product V2 catalogue. Refresh again.') }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidProductPage()
  return value as Record<string, unknown>
}

function integer(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new InvalidProductPage()
  return value
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function timestamp(value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 &&
    value <= 8_640_000_000_000_000 ? new Date(value).toISOString() : null
}

function price(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function imageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const candidate = /^\/(?![\/\\])/.test(value) ? `https://cdn.dsmcdn.com${value}` : value
  if (!URL.canParse(candidate)) return null
  const url = new URL(candidate)
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
}

function parseContent(value: unknown, sellerId: string) {
  const content = record(value)
  const contentId = integer(content.contentId, 1)
  if (!Array.isArray(content.variants) || content.variants.length === 0) throw new InvalidProductPage()
  const imageUrls = Array.isArray(content.images) ? content.images.map(value =>
    value && typeof value === 'object' && 'url' in value ? imageUrl(value.url) : null)
    .filter((url): url is string => url !== null) : []

  const listings = content.variants.map((value): TrendyolListing => {
    const variant = record(value)
    const barcode = optionalText(variant.barcode)
    if (!barcode || (variant.supplierId != null && String(variant.supplierId) !== sellerId)) throw new InvalidProductPage()
    const stock = variant.stock == null ? null : record(variant.stock)
    const prices = variant.price == null ? null : record(variant.price)
    return {
      id: integer(variant.variantId, 1),
      contentId,
      productMainId: optionalText(content.productMainId),
      barcode,
      sellerSku: optionalText(variant.stockCode),
      title: optionalText(content.title),
      description: optionalText(content.description),
      imageUrls,
      quantity: stock?.quantity == null ? null : integer(stock.quantity, 0),
      stockModifiedAt: timestamp(stock?.lastModifiedDate),
      salePrice: price(prices?.salePrice),
      listPrice: price(prices?.listPrice),
      marketplaceUpdatedAt: timestamp(variant.sellerModifiedDate) ?? timestamp(content.lastModifiedDate),
    }
  })
  return { contentId, listings }
}

export async function syncTrendyolUae(
  repository: ReturnType<typeof openTrendyolRepository>, credentials: TrendyolCredentials,
  directory: string, onProgress: (counts: SyncProgressCounts) => void,
  request: typeof fetch = fetch, pause = wait,
) {
  return withTrendyolProductReads(credentials, directory, async extendCooldown => {
    const listings: TrendyolListing[] = []
    const contentIds = new Set<number>()
    const variants = new Set<number>()
    const tokens = new Set<string>()
    let token: string | null = null
    let total: number | undefined
    for (let page = 0; page < maximumPages; page++) {
      if (page > 0) await pause(1000)
      const query = new URLSearchParams({ size: String(pageSize) })
      if (token) query.set('nextPageToken', token)
      else query.set('page', String(page))
      const data = record(await readApprovedTrendyolPage(credentials, query, extendCooldown, request, true))
      const reportedTotal = integer(data.totalElements, 0)
      total ??= reportedTotal
      if (total !== reportedTotal || !Array.isArray(data.content) || data.content.length > pageSize ||
        (!token && data.page !== page)) throw new InvalidProductPage()
      for (const row of data.content) {
        const content = parseContent(row, credentials.sellerId)
        if (contentIds.has(content.contentId)) throw new InvalidProductPage()
        contentIds.add(content.contentId)
        for (const listing of content.listings) {
          if (variants.has(listing.id)) throw new InvalidProductPage()
          variants.add(listing.id)
          listings.push(listing)
        }
      }
      if (contentIds.size > total) throw new InvalidProductPage()
      if (total > 0) onProgress({ processed: contentIds.size, total })
      if (contentIds.size === total) {
        repository.replaceApprovedListings(listings, new Date().toISOString(), credentials.sellerId)
        return listings.length
      }
      if (data.content.length !== pageSize) throw new InvalidProductPage()
      if (page + 1 >= offsetPages) {
        token = optionalText(data.nextPageToken)
        if (!token || tokens.has(token)) throw new InvalidProductPage()
        tokens.add(token)
      }
    }
    throw new Error('Trendyol catalogue exceeded the maximum pages for one refresh.')
  })
}
