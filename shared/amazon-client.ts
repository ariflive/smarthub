import {
  isAmazonInventoryResponse,
  isAmazonListingDetailsResponse,
  isAmazonListingsResponse,
  type AmazonListingDetailsResponse,
  type AmazonInventoryResponse,
  type AmazonListingsResponse,
} from './amazon.js'
import { isAmazonSyncRunsResponse, type AmazonSyncRunsResponse } from './amazon-sync-runs.js'
import type { AmazonStatusResponse } from './amazon.js'

export type { AmazonStatusResponse }

type Request = (input: string, init?: RequestInit) => Promise<Response>

async function getJson(path: string, params: URLSearchParams, signal: AbortSignal, request: Request) {
  const query = params.toString()
  const response = await request(query ? `${path}?${query}` : path, { signal })
  if (!response.ok) throw new Error('Amazon API request failed')
  try {
    return await response.json() as unknown
  } catch {
    throw new Error('Amazon API returned invalid JSON')
  }
}

export async function loadAmazonListings(params: URLSearchParams, signal: AbortSignal,
  request: Request = fetch): Promise<AmazonListingsResponse> {
  const data = await getJson('/api/amazon/listings', params, signal, request)
  if (!isAmazonListingsResponse(data)) throw new Error('Invalid cached Amazon listings')
  return data
}

export async function loadAmazonListingDetails(listingId: number, signal: AbortSignal,
  request: Request = fetch): Promise<AmazonListingDetailsResponse> {
  if (!Number.isSafeInteger(listingId) || listingId < 1) {
    throw new Error('Invalid cached Amazon listing identifier')
  }
  const data = await getJson(`/api/amazon/listing-details/${listingId}`,
    new URLSearchParams(), signal, request)
  if (!isAmazonListingDetailsResponse(data)) throw new Error('Invalid cached Amazon listing details')
  return data
}

export async function loadAmazonInventory(params: URLSearchParams, signal: AbortSignal,
  request: Request = fetch): Promise<AmazonInventoryResponse> {
  const data = await getJson('/api/amazon/inventory', params, signal, request)
  if (!isAmazonInventoryResponse(data)) throw new Error('Invalid cached Amazon inventory')
  return data
}

export function isAmazonStatusResponse(value: unknown): value is AmazonStatusResponse {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  if (obj.marketplace === 'Amazon Sandbox') {
    return typeof obj.sandboxReadsEnabled === 'boolean' && !('liveReadsEnabled' in obj)
  }
  return obj.marketplace === 'Amazon UAE' &&
    typeof obj.liveReadsEnabled === 'boolean' && !('sandboxReadsEnabled' in obj)
}

export async function loadAmazonStatus(signal: AbortSignal,
  request: Request = fetch): Promise<AmazonStatusResponse> {
  const data = await getJson('/api/amazon/status', new URLSearchParams(), signal, request)
  if (!isAmazonStatusResponse(data)) throw new Error('Invalid Amazon read status')
  return data
}

export async function loadAmazonSyncRuns(params: URLSearchParams, signal: AbortSignal,
  request: Request = fetch): Promise<AmazonSyncRunsResponse> {
  const data = await getJson('/api/amazon/sync-runs', params, signal, request)
  if (!isAmazonSyncRunsResponse(data)) throw new Error('Invalid Amazon sync history')
  return data
}
