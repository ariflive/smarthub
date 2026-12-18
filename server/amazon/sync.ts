import type {
  AmazonCatalogSearchOptions,
  AmazonFbaInventoryOptions,
  AmazonListingPageOptions,
  AmazonSpApiResult,
} from './client.js'
import { amazonUaeMarketplaceId, AmazonSpApiError } from './client.js'
import {
  AmazonContractError,
  mapAmazonListingDetails,
  type AmazonFbaInventoryItem,
  type AmazonListingItem,
  mapAmazonCatalogPage,
  mapAmazonFbaInventoryPage,
  mapAmazonListingsPage,
} from './contracts.js'
import type { AmazonSyncError, AmazonSyncPhase } from '../../shared/amazon-sync-runs.js'

const pageSize = 20
const catalogBatchSize = 20
const maximumPages = 1000

export interface AmazonSyncClient {
  searchListingsItems(sellerId: string, page?: AmazonListingPageOptions): Promise<AmazonSpApiResult>
  searchCatalogItems(search: AmazonCatalogSearchOptions): Promise<AmazonSpApiResult>
  getInventorySummaries(options?: AmazonFbaInventoryOptions): Promise<AmazonSpApiResult>
  getListingsItem(sellerId: string, sellerSku: string, options?: {
    includedData?: readonly ('summaries' | 'attributes' | 'issues' | 'offers' |
      'fulfillmentAvailability' | 'procurement' | 'relationships' | 'productTypes')[]
  }): Promise<AmazonSpApiResult>
}

export interface AmazonSyncRepository {
  amazon: {
    startSyncRun(projectCode: string, startedAt: string): string
    recordSyncError(runId: string, error: AmazonSyncError): void
    finishSyncRun(runId: string, endedAt: string, status: 'completed' | 'partial' | 'failed',
      counts: { listingCount: number; catalogCount: number; listingDetailsCount: number;
        fbaCount: number; fbaSkippedCount: number }): void
    saveListing(projectCode: string, listing: AmazonListingItem, fetchedAt: string,
      runId: string | null): { listingSaved: boolean }
    enrichListingCatalog(projectCode: string, sellerSku: string,
      item: { asin?: string; title?: string; mainImageUrl?: string }, fetchedAt: string): boolean
    needsListingDetails(projectCode: string, sellerSku: string, now: number): boolean
    saveListingDetails(projectCode: string, sellerSku: string,
      details: ReturnType<typeof mapAmazonListingDetails>['details'],
      status: 'complete' | 'partial' | 'unavailable', attemptedAt: string): boolean
    recordListingDetailsFailure(projectCode: string, sellerSku: string,
      attemptedAt: string, errorCode: string): void
    saveFbaInventory(projectCode: string, items: AmazonFbaInventoryItem[],
      fetchedAt: string, runId: string | null): { saved: number; skipped: number }
  }
}

function sanitizedError(phase: AmazonSyncPhase, error: unknown): AmazonSyncError {
  const label = phase === 'listings' ? 'Listings' : phase === 'catalog' ? 'Catalog' : 'FBA inventory'
  if (error instanceof AmazonContractError || error instanceof SyntaxError || error instanceof AmazonSpApiError &&
    error.message.includes('invalid JSON')) {
    return { phase, code: 'invalid_response', detail: `Amazon ${label} returned an invalid response.`,
      statusCode: null }
  }
  if (error && typeof error === 'object' && 'status' in error &&
    typeof error.status === 'number' && Number.isSafeInteger(error.status) &&
    error.status >= 400 && error.status <= 599) {
    return { phase, code: 'upstream_http_error', detail: `Amazon ${label} returned HTTP ${error.status}.`,
      statusCode: error.status }
  }
  if (error instanceof Error && (error.message.includes('timed out') || error.name === 'TimeoutError')) {
    return { phase, code: 'upstream_timeout', detail: `The Amazon ${label.toLowerCase()} request timed out.`,
      statusCode: null }
  }
  return { phase, code: 'amazon_sync_failed', detail: `The Amazon ${label.toLowerCase()} sync could not be completed.`,
    statusCode: null }
}

function sanitizedListingDetailsError(error: unknown): AmazonSyncError {
  const sanitized = sanitizedError('listings', error)
  return {
    ...sanitized,
    code: `listing_details_${sanitized.code}`,
    detail: sanitized.detail.replace('Amazon Listings', 'Amazon listing details')
      .replace('Amazon listings', 'Amazon listing details'),
  }
}

function stopListingDetailsAfter(error: unknown) {
  return error instanceof AmazonSpApiError &&
    (error.status === 401 || error.status === 403 || error.status === 429 ||
      (error.retryAfterMs !== undefined && error.retryAfterMs > 5000))
}

function assertPagination(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AmazonContractError('Amazon returned an invalid page.')
  }
  const pagination = (value as Record<string, unknown>).pagination
  if (pagination !== undefined && (!pagination || typeof pagination !== 'object' ||
    Array.isArray(pagination) || ('nextToken' in pagination &&
      typeof (pagination as Record<string, unknown>).nextToken !== 'string'))) {
    throw new AmazonContractError('Amazon returned an invalid page token.')
  }
}

function batches<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) result.push(items.slice(offset, offset + size))
  return result
}

export async function syncAmazonReadData(repository: AmazonSyncRepository, projectCode: string,
  sellerId: string, client: AmazonSyncClient, now: () => number = Date.now) {
  const runId = repository.amazon.startSyncRun(projectCode, new Date(now()).toISOString())
  const counts = {
    listingCount: 0, catalogCount: 0, listingDetailsCount: 0, fbaCount: 0, fbaSkippedCount: 0,
  }
  const errors: AmazonSyncError[] = []
  const listings = new Map<string, { asin?: string }>()
  let successfulRequest = false

  async function recordError(phase: AmazonSyncPhase, error: unknown) {
    const sanitized = sanitizedError(phase, error)
    errors.push(sanitized)
    repository.amazon.recordSyncError(runId, sanitized)
  }

  const listingTokens = new Set<string>()
  let listingToken: string | undefined
  let listingPages = 0
  try {
    do {
      if (++listingPages > maximumPages) throw new AmazonContractError('Amazon listings page limit exceeded.')
      if (listingToken) {
        if (listingTokens.has(listingToken)) {
          throw new AmazonContractError('Amazon listings pagination repeated a page token.')
        }
        listingTokens.add(listingToken)
      }
      const response = await client.searchListingsItems(sellerId, {
        pageSize, pageToken: listingToken, includedData: ['summaries', 'fulfillmentAvailability'],
      })
      assertPagination(response.data)
      const page = mapAmazonListingsPage(response.data)
      if (!page.items) throw new AmazonContractError('Amazon listings response did not contain an items array.')
      const mapped = page.items
      if (mapped.some(item => !item.sellerSku?.trim())) {
        throw new AmazonContractError('Amazon listings response contained an item without a seller SKU.')
      }
      successfulRequest = true
      for (const listing of mapped) {
        const saved = repository.amazon.saveListing(projectCode, listing, new Date(now()).toISOString(), runId)
        if (saved.listingSaved) counts.listingCount++
        if (listing.sellerSku) listings.set(listing.sellerSku, { asin: listing.asin })
      }
      listingToken = page.nextToken
    } while (listingToken)
  } catch (error) {
    await recordError('listings', error)
  }

  for (const [sellerSku, listing] of listings) {
    if (!repository.amazon.needsListingDetails(projectCode, sellerSku, now())) continue
    const attemptedAt = new Date(now()).toISOString()
    let result: ReturnType<typeof mapAmazonListingDetails>
    try {
      const response = await client.getListingsItem(sellerId, sellerSku, {
        includedData: ['summaries', 'attributes', 'issues', 'relationships', 'productTypes'],
      })
      result = mapAmazonListingDetails(response.data, sellerSku, amazonUaeMarketplaceId, listing.asin)
    } catch (error) {
      const sanitized = sanitizedListingDetailsError(error)
      repository.amazon.recordListingDetailsFailure(projectCode, sellerSku, attemptedAt, sanitized.code)
      errors.push(sanitized)
      repository.amazon.recordSyncError(runId, sanitized)
      if (stopListingDetailsAfter(error)) break
      continue
    }
    const saved = repository.amazon.saveListingDetails(projectCode, sellerSku, result.details,
      result.status, attemptedAt)
    counts.listingDetailsCount++
    successfulRequest = true
    if (!saved) {
      const error: AmazonSyncError = {
        phase: 'listings',
        code: 'listing_details_cache_too_large',
        detail: 'Amazon listing details exceeded the supported cache size; existing details were retained.',
        statusCode: null,
      }
      repository.amazon.recordListingDetailsFailure(projectCode, sellerSku, attemptedAt, error.code)
      errors.push(error)
      repository.amazon.recordSyncError(runId, error)
    }
  }

  const asinGroups = new Map<string, string[]>()
  for (const [sellerSku, listing] of listings) {
    if (listing.asin) asinGroups.set(listing.asin, [...(asinGroups.get(listing.asin) ?? []), sellerSku])
  }
  for (const asinBatch of batches([...asinGroups.keys()], catalogBatchSize)) {
    const requestedAsins = new Set(asinBatch)
    const returnedAsins = new Set<string>()
    const catalogTokens = new Set<string>()
    let catalogToken: string | undefined
    let catalogPages = 0
    try {
      do {
        if (++catalogPages > maximumPages) {
          throw new AmazonContractError('Amazon catalog page limit exceeded.')
        }
        if (catalogToken) {
          if (catalogTokens.has(catalogToken)) {
            throw new AmazonContractError('Amazon catalog pagination repeated a page token.')
          }
          catalogTokens.add(catalogToken)
        }
        const search: AmazonCatalogSearchOptions = {
          identifiers: asinBatch,
          identifiersType: 'ASIN',
          pageSize: catalogBatchSize,
          pageToken: catalogToken,
          includedData: ['summaries', 'images'],
        }
        const response = await client.searchCatalogItems(search)
        assertPagination(response.data)
        const page = mapAmazonCatalogPage(response.data, amazonUaeMarketplaceId)
        if (!page.items) {
          throw new AmazonContractError('Amazon catalog response did not contain an items array.')
        }
        const pageAsins = new Set<string>()
        for (const item of page.items) {
          if (!item.asin || !requestedAsins.has(item.asin) ||
            returnedAsins.has(item.asin) || pageAsins.has(item.asin)) {
            throw new AmazonContractError('Amazon catalog response contained an unexpected ASIN.')
          }
          pageAsins.add(item.asin)
        }
        successfulRequest = true
        for (const item of page.items) {
          const asin = item.asin
          if (!asin) throw new AmazonContractError('Amazon catalog response omitted its ASIN.')
          returnedAsins.add(asin)
          const sellerSkus = asinGroups.get(asin) ?? []
          for (const sellerSku of sellerSkus) {
            if (repository.amazon.enrichListingCatalog(projectCode, sellerSku, item, new Date(now()).toISOString())) {
              counts.catalogCount++
            }
          }
        }
        catalogToken = page.nextToken
      } while (catalogToken)
    } catch (error) {
      await recordError('catalog', error)
    }
  }

  const fbaTokens = new Set<string>()
  let fbaToken: string | undefined
  let fbaPages = 0
  try {
    do {
      if (++fbaPages > maximumPages) throw new AmazonContractError('Amazon FBA inventory page limit exceeded.')
      if (fbaToken) {
        if (fbaTokens.has(fbaToken)) {
          throw new AmazonContractError('Amazon FBA inventory pagination repeated a page token.')
        }
        fbaTokens.add(fbaToken)
      }
      const options: AmazonFbaInventoryOptions = { details: true, nextToken: fbaToken }
      const response = await client.getInventorySummaries(options)
      assertPagination(response.data)
      const page = mapAmazonFbaInventoryPage(response.data)
      if (!page.items) {
        throw new AmazonContractError('Amazon FBA response did not contain an inventory summaries array.')
      }
      successfulRequest = true
      const saved = repository.amazon.saveFbaInventory(projectCode, page.items,
        new Date(now()).toISOString(), runId)
      counts.fbaCount += saved.saved
      counts.fbaSkippedCount += saved.skipped
      fbaToken = page.nextToken
    } while (fbaToken)
  } catch (error) {
    await recordError('fba', error)
  }

  const status = errors.length === 0 ? 'completed' :
    successfulRequest ? 'partial' : 'failed'
  repository.amazon.finishSyncRun(runId, new Date(now()).toISOString(), status, counts)
  return { runId, status, ...counts, errors }
}
