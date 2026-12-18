import { isPage, type Page } from './pagination.js'

export type AmazonStatusResponse =
  | { marketplace: 'Amazon UAE'; liveReadsEnabled: boolean; sandboxReadsEnabled?: never }
  | { marketplace: 'Amazon Sandbox'; sandboxReadsEnabled: boolean; liveReadsEnabled?: never }

export interface AmazonListingRecord {
  id: number
  marketplace: 'Amazon UAE' | 'Amazon Sandbox'
  projectCode: string
  sellerSku: string
  asin: string | null
  title: string | null
  imageUrl: string | null
  lastFetchedAt: string
}

export interface AmazonListingsResponse extends Page<AmazonListingRecord> {
  source: 'sqlite-amazon-listings'
}

export type AmazonInventorySource = 'listing' | 'fba'

export interface AmazonInventorySnapshot {
  id: number
  marketplace: 'Amazon UAE' | 'Amazon Sandbox'
  projectCode: string
  sellerSku: string
  source: AmazonInventorySource
  asin: string | null
  fnSku: string | null
  productName: string | null
  fulfillmentChannelCode: string | null
  quantity: number | null
  totalQuantity: number | null
  fulfillableQuantity: number | null
  inboundWorkingQuantity: number | null
  inboundShippedQuantity: number | null
  inboundReceivingQuantity: number | null
  totalReservedQuantity: number | null
  pendingCustomerOrderQuantity: number | null
  pendingTransshipmentQuantity: number | null
  fcProcessingQuantity: number | null
  totalResearchingQuantity: number | null
  totalUnfulfillableQuantity: number | null
  customerDamagedQuantity: number | null
  warehouseDamagedQuantity: number | null
  distributorDamagedQuantity: number | null
  carrierDamagedQuantity: number | null
  defectiveQuantity: number | null
  expiredQuantity: number | null
  fetchedAt: string
  runId: string | null
}

export interface AmazonInventoryResponse extends Page<AmazonInventorySnapshot> {
  source: 'sqlite-amazon-inventory'
}

export type AmazonJsonValue =
  | string
  | number
  | boolean
  | null
  | AmazonJsonValue[]
  | { [key: string]: AmazonJsonValue }

export type AmazonListingDetailsStatus = 'pending' | 'complete' | 'partial' | 'unavailable' | 'failed'

export interface AmazonListingDetails {
  sellerSku: string
  asin?: string
  title?: string
  productType?: string
  conditionType?: string
  status?: string[]
  createdDate?: string
  lastUpdatedDate?: string
  mainImageUrl?: string
  attributes?: { [key: string]: AmazonJsonValue }
  issues?: AmazonJsonValue
  relationships?: AmazonJsonValue
  productTypes?: { marketplaceId: string; productType: string }[]
}

export interface AmazonListingDetailsResponse {
  source: 'sqlite-amazon-listing-details'
  listingId: number
  marketplace: 'Amazon UAE' | 'Amazon Sandbox'
  sellerSku: string
  asin: string | null
  details: AmazonListingDetails | null
  status: AmazonListingDetailsStatus
  lastAttemptedAt: string | null
  lastFetchedAt: string | null
  lastErrorCode: string | null
}

function isNullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isJsonValue(value: unknown, depth = 0, budget = { nodes: 0 }): value is AmazonJsonValue {
  if (++budget.nodes > 50_000 || depth > 32) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(item => isJsonValue(item, depth + 1, budget))
  if (typeof value !== 'object') return false
  return Object.values(value).every(item => isJsonValue(item, depth + 1, budget))
}

export function isAmazonListingDetails(value: unknown): value is AmazonListingDetails {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const details = value as Partial<AmazonListingDetails>
  const optionalTextFields = [
    details.asin, details.title, details.productType, details.conditionType,
    details.createdDate, details.lastUpdatedDate, details.mainImageUrl,
  ]
  return typeof details.sellerSku === 'string' && details.sellerSku.length > 0 &&
    optionalTextFields.every(field => field === undefined || typeof field === 'string') &&
    (details.status === undefined ||
      Array.isArray(details.status) && details.status.every(item => typeof item === 'string')) &&
    (details.attributes === undefined ||
      !!details.attributes && typeof details.attributes === 'object' && !Array.isArray(details.attributes) &&
      isJsonValue(details.attributes)) &&
    (details.issues === undefined || isJsonValue(details.issues)) &&
    (details.relationships === undefined || isJsonValue(details.relationships)) &&
    (details.productTypes === undefined || Array.isArray(details.productTypes) &&
      details.productTypes.every(item => !!item && typeof item.marketplaceId === 'string' &&
        typeof item.productType === 'string'))
}

function isAmazonListingDetailsStatus(value: unknown): value is AmazonListingDetailsStatus {
  return value === 'pending' || value === 'complete' || value === 'partial' ||
    value === 'unavailable' || value === 'failed'
}

export function isAmazonListingDetailsResponse(value: unknown): value is AmazonListingDetailsResponse {
  if (!value || typeof value !== 'object') return false
  const response = value as Partial<AmazonListingDetailsResponse>
  const detailsMatchSellerSku = response.details === null ||
    isAmazonListingDetails(response.details) && response.details.sellerSku === response.sellerSku
  return response.source === 'sqlite-amazon-listing-details' &&
    Number.isSafeInteger(response.listingId) && (response.listingId as number) > 0 &&
    (response.marketplace === 'Amazon UAE' || response.marketplace === 'Amazon Sandbox') && typeof response.sellerSku === 'string' &&
    response.sellerSku.length > 0 && isNullableText(response.asin) &&
    detailsMatchSellerSku &&
    isAmazonListingDetailsStatus(response.status) &&
    (response.lastAttemptedAt === null || isTimestamp(response.lastAttemptedAt)) &&
    (response.lastFetchedAt === null || isTimestamp(response.lastFetchedAt)) &&
    isNullableText(response.lastErrorCode)
}

function isQuantity(value: unknown): value is number | null {
  return value === null || (Number.isSafeInteger(value) && (value as number) >= 0)
}

function isAmazonListingRecord(value: unknown): value is AmazonListingRecord {
  if (!value || typeof value !== 'object') return false
  const listing = value as Partial<AmazonListingRecord>
  return Number.isSafeInteger(listing.id) && (listing.id as number) > 0 &&
    (listing.marketplace === 'Amazon UAE' || listing.marketplace === 'Amazon Sandbox') && typeof listing.projectCode === 'string' &&
    listing.projectCode.length > 0 && typeof listing.sellerSku === 'string' && listing.sellerSku.length > 0 &&
    isNullableText(listing.asin) && isNullableText(listing.title) && isNullableText(listing.imageUrl) &&
    isTimestamp(listing.lastFetchedAt)
}

export function isAmazonListingsResponse(value: unknown): value is AmazonListingsResponse {
  return !!value && typeof value === 'object' && 'source' in value &&
    value.source === 'sqlite-amazon-listings' && isPage(value) && value.items.every(isAmazonListingRecord)
}

const inventoryQuantityFields = [
  'quantity', 'totalQuantity', 'fulfillableQuantity', 'inboundWorkingQuantity',
  'inboundShippedQuantity', 'inboundReceivingQuantity', 'totalReservedQuantity',
  'pendingCustomerOrderQuantity', 'pendingTransshipmentQuantity', 'fcProcessingQuantity',
  'totalResearchingQuantity', 'totalUnfulfillableQuantity', 'customerDamagedQuantity',
  'warehouseDamagedQuantity', 'distributorDamagedQuantity', 'carrierDamagedQuantity',
  'defectiveQuantity', 'expiredQuantity',
] as const

function isAmazonInventorySnapshot(value: unknown): value is AmazonInventorySnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Partial<AmazonInventorySnapshot>
  const base = Number.isSafeInteger(snapshot.id) && (snapshot.id as number) > 0 &&
    (snapshot.marketplace === 'Amazon UAE' || snapshot.marketplace === 'Amazon Sandbox') && typeof snapshot.projectCode === 'string' &&
    snapshot.projectCode.length > 0 && typeof snapshot.sellerSku === 'string' &&
    snapshot.sellerSku.length > 0 && (snapshot.source === 'listing' || snapshot.source === 'fba') &&
    isNullableText(snapshot.asin) && isNullableText(snapshot.fnSku) &&
    isNullableText(snapshot.productName) && isNullableText(snapshot.fulfillmentChannelCode) &&
    isTimestamp(snapshot.fetchedAt) && isNullableText(snapshot.runId) &&
    inventoryQuantityFields.every(field => isQuantity(snapshot[field]))
  if (!base) return false
  if (snapshot.source === 'listing') {
    return typeof snapshot.fulfillmentChannelCode === 'string' &&
      inventoryQuantityFields.slice(1).every(field => snapshot[field] === null)
  }
  return snapshot.fulfillmentChannelCode === null && snapshot.quantity === null
}

export function isAmazonInventoryResponse(value: unknown): value is AmazonInventoryResponse {
  return !!value && typeof value === 'object' && 'source' in value &&
    value.source === 'sqlite-amazon-inventory' && isPage(value) && value.items.every(isAmazonInventorySnapshot)
}
