import type { MarketplaceRequestCoordinator } from '../noon/request-coordinator.js'
import type { AmazonCredentials } from './credentials.js'
import { createAmazonLwaTokenProvider } from './lwa.js'

export const amazonUaeMarketplaceId = 'A2VIGQ35RCS4UG'
export const amazonEuSpApiEndpoint = 'https://sellingpartnerapi-eu.amazon.com'
export const amazonSandboxSpApiEndpoint = 'https://sandbox.sellingpartnerapi-eu.amazon.com'
export const amazonUserAgent = 'SmartHub/0.1.0 (Language=JavaScript)'

export type ListingIncludedData = 'summaries' | 'attributes' | 'issues' | 'offers' |
  'fulfillmentAvailability' | 'procurement' | 'relationships' | 'productTypes'
export type CatalogIncludedData = 'attributes' | 'classifications' | 'dimensions' | 'identifiers' |
  'images' | 'productTypes' | 'salesRanks' | 'summaries' | 'relationships'
export type CatalogIdentifierType = 'ASIN' | 'EAN' | 'GTIN' | 'ISBN' | 'UPC' | 'SKU'

export interface AmazonSpApiResult<T = unknown> {
  data: T
  rateLimit: string | null
  requestId: string | null
}

export interface AmazonListingPageOptions {
  pageSize?: number
  pageToken?: string
  includedData?: readonly ListingIncludedData[]
  signal?: AbortSignal
}

export interface AmazonCatalogSearchOptions {
  identifiers: readonly string[]
  identifiersType: CatalogIdentifierType
  sellerId?: string
  pageSize?: number
  pageToken?: string
  includedData?: readonly CatalogIncludedData[]
  locale?: string
  signal?: AbortSignal
}

export interface AmazonFbaInventoryOptions {
  sellerSkus?: readonly string[]
  nextToken?: string
  startDateTime?: string
  details?: boolean
  signal?: AbortSignal
}

type Request = typeof fetch
type TokenProvider = { getAccessToken(): Promise<string> }

function addList(params: URLSearchParams, key: string, values: readonly string[] | undefined) {
  if (values?.length) params.set(key, values.join(','))
}

function validatePageSize(pageSize: number | undefined) {
  if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 20)) {
    throw new Error('Invalid Amazon page size.')
  }
}

export function createAmazonSpApiClient(credentials: AmazonCredentials,
  coordinator: MarketplaceRequestCoordinator, request: Request = fetch,
  options: { timeoutMs?: number; tokenProvider?: TokenProvider; endpoint?: string } = {}) {
  const tokenProvider = options.tokenProvider ?? createAmazonLwaTokenProvider(credentials,
    (input, init) => coordinator.request('lwaAccessToken', () => request(input, init), {
      retrySafe: false, signal: init?.signal as AbortSignal | undefined,
    }))
  const timeoutMs = options.timeoutMs ?? 10_000
  const endpoint = options.endpoint ?? amazonEuSpApiEndpoint

  async function get<T = unknown>(operation: string, path: string, params: URLSearchParams,
    signal?: AbortSignal): Promise<AmazonSpApiResult<T>> {
    const query = params.toString()
    const url = `${endpoint}${path}${query ? `?${query}` : ''}`
    let response: Response
    try {
      response = await coordinator.request(operation, async () => {
        const accessToken = await tokenProvider.getAccessToken()
        const timeout = AbortSignal.timeout(timeoutMs)
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
        const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
        return request(url, {
          method: 'GET',
          redirect: 'error',
          signal: requestSignal,
          headers: {
            Accept: 'application/json',
            'user-agent': amazonUserAgent,
            'x-amz-access-token': accessToken,
            'x-amz-date': amzDate,
          },
        })
      }, { signal })
    } catch (error) {
      if (signal?.aborted) throw new AmazonSpApiError('Amazon API request was cancelled.')
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new AmazonSpApiError('Amazon API request timed out.')
      }
      throw new AmazonSpApiError('Amazon API request failed.')
    }

    const rateLimit = response.headers.get('x-amzn-RateLimit-Limit')
    const requestId = response.headers.get('x-amzn-RequestId')
    if (!response.ok) {
      const status = response.status
      const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'))
      void response.body?.cancel().catch(() => {})
      throw new AmazonSpApiError(`Amazon API returned HTTP ${status}.`, status, retryAfterMs, rateLimit)
    }
    let data: unknown
    try { data = await response.json() }
    catch { throw new AmazonSpApiError('Amazon API returned invalid JSON.', response.status, undefined, rateLimit) }
    return { data: data as T, rateLimit, requestId }
  }

  return {
    searchListingsItems(sellerId: string, page: AmazonListingPageOptions = {}) {
      validatePageSize(page.pageSize)
      const params = new URLSearchParams({ marketplaceIds: amazonUaeMarketplaceId })
      if (page.pageSize !== undefined) params.set('pageSize', String(page.pageSize))
      if (page.pageToken) params.set('pageToken', page.pageToken)
      addList(params, 'includedData', page.includedData)
      return get('searchListingsItems', `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}`,
        params, page.signal)
    },
    getListingsItem(sellerId: string, sellerSku: string, page: Omit<AmazonListingPageOptions, 'pageSize' | 'pageToken'> = {}) {
      const params = new URLSearchParams({ marketplaceIds: amazonUaeMarketplaceId })
      addList(params, 'includedData', page.includedData)
      return get('getListingsItem', `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sellerSku)}`,
        params, page.signal)
    },
    searchCatalogItems(search: AmazonCatalogSearchOptions) {
      if (search.identifiers.length < 1 || search.identifiers.length > 20 ||
        search.identifiers.some(identifier => !identifier.trim()) ||
        (search.identifiersType === 'SKU' && !search.sellerId?.trim())) {
        throw new Error('Invalid Amazon catalog identifiers.')
      }
      validatePageSize(search.pageSize)
      const params = new URLSearchParams({
        marketplaceIds: amazonUaeMarketplaceId,
        identifiers: search.identifiers.join(','),
        identifiersType: search.identifiersType,
      })
      if (search.sellerId) params.set('sellerId', search.sellerId)
      if (search.pageSize !== undefined) params.set('pageSize', String(search.pageSize))
      if (search.pageToken) params.set('pageToken', search.pageToken)
      if (search.locale) params.set('locale', search.locale)
      addList(params, 'includedData', search.includedData)
      return get('searchCatalogItems', '/catalog/2022-04-01/items', params, search.signal)
    },
    getCatalogItem(asin: string, options: {
      includedData?: readonly CatalogIncludedData[]; locale?: string; signal?: AbortSignal
    } = {}) {
      const params = new URLSearchParams({ marketplaceIds: amazonUaeMarketplaceId })
      if (options.locale) params.set('locale', options.locale)
      addList(params, 'includedData', options.includedData)
      return get('getCatalogItem', `/catalog/2022-04-01/items/${encodeURIComponent(asin)}`,
        params, options.signal)
    },
    getInventorySummaries(inventory: AmazonFbaInventoryOptions = {}) {
      if (inventory.sellerSkus && (inventory.sellerSkus.length < 1 || inventory.sellerSkus.length > 50 ||
        inventory.sellerSkus.some(sku => !sku.trim()))) throw new Error('Invalid Amazon seller SKU list.')
      const params = new URLSearchParams({
        details: String(inventory.details ?? true),
        granularityType: 'Marketplace',
        granularityId: amazonUaeMarketplaceId,
        marketplaceIds: amazonUaeMarketplaceId,
      })
      if (inventory.sellerSkus) params.set('sellerSkus', inventory.sellerSkus.join(','))
      if (inventory.nextToken) params.set('nextToken', inventory.nextToken)
      if (inventory.startDateTime) params.set('startDateTime', inventory.startDateTime)
      return get('getInventorySummaries', '/fba/inventory/v1/summaries', params, inventory.signal)
    },
  }
}

export class AmazonSpApiError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number,
    readonly rateLimit?: string | null) {
    super(message)
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const delay = /^\d+(?:\.\d+)?$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now()
  return Number.isFinite(delay) ? Math.max(0, Math.ceil(delay)) : undefined
}
