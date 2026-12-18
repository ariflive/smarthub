import type { AmazonJsonValue, AmazonListingDetails } from '../../shared/amazon.js'

/** Browser-independent values mapped from documented SP-API read responses. */
export interface AmazonListingItem {
  sellerSku?: string
  asin?: string
  title?: string
  imageUrl?: string
  fulfillmentAvailability?: AmazonFulfillmentAvailability[]
}

export interface AmazonFulfillmentAvailability {
  fulfillmentChannelCode?: string
  quantity?: number
}

export interface AmazonCatalogItem {
  asin?: string
  title?: string
  mainImageUrl?: string
}

export interface AmazonFbaInventoryItem {
  sellerSku?: string
  asin?: string
  fnSku?: string
  productName?: string
  totalQuantity?: number
  inventoryDetails?: {
    fulfillableQuantity?: number
    inboundWorkingQuantity?: number
    inboundShippedQuantity?: number
    inboundReceivingQuantity?: number
    totalReservedQuantity?: number
    pendingCustomerOrderQuantity?: number
    pendingTransshipmentQuantity?: number
    fcProcessingQuantity?: number
    totalResearchingQuantity?: number
    totalUnfulfillableQuantity?: number
    customerDamagedQuantity?: number
    warehouseDamagedQuantity?: number
    distributorDamagedQuantity?: number
    carrierDamagedQuantity?: number
    defectiveQuantity?: number
    expiredQuantity?: number
  }
}

export interface AmazonApiPage<T> {
  items?: T[]
  nextToken?: string
  previousToken?: string
}

type JsonRecord = Record<string, unknown>

export class AmazonContractError extends Error {}

export const maximumAmazonListingDetailsLength = 1_000_000

function omitUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>
}

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function quantity(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new AmazonContractError('Amazon returned an invalid inventory quantity.')
  }
  return value
}

function requiredArray(item: JsonRecord, field: string): unknown[] | undefined {
  const value = item[field]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new AmazonContractError(`Amazon returned an invalid ${field} value.`)
  return value
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new AmazonContractError(`Amazon returned an invalid ${field} value.`)
  return value
}

function boundedJsonValue(value: unknown, depth = 0, budget = { nodes: 0 }): value is AmazonJsonValue {
  if (++budget.nodes > 50_000 || depth > 32) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(item => boundedJsonValue(item, depth + 1, budget))
  if (typeof value !== 'object') return false
  return Object.values(value).every(item => boundedJsonValue(item, depth + 1, budget))
}

function marketplaceScopedJson(value: unknown, marketplaceId: string, depth = 0): AmazonJsonValue | undefined {
  if (depth > 32) throw new AmazonContractError('Amazon returned excessively nested listing details.')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AmazonContractError('Amazon returned invalid listing details.')
    return value
  }
  if (Array.isArray(value)) {
    const result = value.map(item => marketplaceScopedJson(item, marketplaceId, depth + 1))
      .filter((item): item is AmazonJsonValue => item !== undefined)
    if (value.length > 0 && result.length === 0) return undefined
    return result
  }
  const item = record(value)
  if (!item) throw new AmazonContractError('Amazon returned invalid listing details.')
  const itemMarketplace = item.marketplaceId ?? item.marketplace_id
  if (typeof itemMarketplace === 'string' && itemMarketplace !== marketplaceId) return undefined
  const marketplaceIds = item.marketplaceIds
  if (Array.isArray(marketplaceIds) && marketplaceIds.every(id => typeof id === 'string') &&
    !marketplaceIds.includes(marketplaceId)) return undefined

  const result: Record<string, AmazonJsonValue> = {}
  for (const [key, nested] of Object.entries(item)) {
    if (key === 'marketplaceIds' && Array.isArray(nested) &&
      nested.every(id => typeof id === 'string') && nested.includes(marketplaceId)) {
      result[key] = [marketplaceId]
      continue
    }
    const scoped = marketplaceScopedJson(nested, marketplaceId, depth + 1)
    if (scoped !== undefined) result[key] = scoped
  }
  return result
}

function hasJsonEntries(value: AmazonJsonValue | undefined): boolean {
  return Array.isArray(value) ? value.length > 0 :
    !!value && typeof value === 'object' && Object.keys(value).length > 0
}

function optionalRecord(value: unknown, field: string): JsonRecord | undefined {
  if (value === undefined || value === null) return undefined
  const parsed = record(value)
  if (!parsed) throw new AmazonContractError(`Amazon returned an invalid ${field} value.`)
  return parsed
}

function mappedArray<T>(value: unknown, mapper: (item: unknown) => T): T[] | undefined {
  return Array.isArray(value) ? value.map(mapper) : undefined
}

function token(value: unknown): string | undefined {
  return string(value)
}

/** Maps a Listings Items API item. Missing or malformed optional fields remain absent. */
export function mapAmazonListingItem(value: unknown): AmazonListingItem {
  const item = record(value)
  if (!item) return {}

  const summaries = mappedArray(item.summaries, summary => record(summary))
  const summary = summaries?.find((candidate): candidate is JsonRecord => candidate !== undefined)
  const mainImage = record(summary?.mainImage)
  const availability = mappedArray(item.fulfillmentAvailability, entry => {
    const channel = record(entry)
    if (!channel) return {}
    return omitUndefined({
      fulfillmentChannelCode: string(channel.fulfillmentChannelCode),
      quantity: quantity(channel.quantity),
    })
  })

  return omitUndefined({
    sellerSku: string(item.sku),
    asin: string(summary?.asin),
    title: string(summary?.itemName),
    imageUrl: string(mainImage?.link),
    fulfillmentAvailability: availability,
  })
}

/** Maps only the requested marketplace's documented Listings Items datasets. */
export function mapAmazonListingDetails(value: unknown, sellerSku: string, marketplaceId: string,
  expectedAsin?: string): { details: AmazonListingDetails | null; status: 'complete' | 'partial' | 'unavailable' } {
  const item = record(value)
  if (!item || string(item.sku) !== sellerSku) {
    throw new AmazonContractError('Amazon listing details did not match the requested seller SKU.')
  }

  const summaries = requiredArray(item, 'summaries')
  const matchingSummaries = (summaries ?? []).map(summary => {
    const candidate = record(summary)
    if (!candidate) throw new AmazonContractError('Amazon returned an invalid listing summary.')
    return candidate
  }).filter(summary => summary.marketplaceId === marketplaceId)
  if (matchingSummaries.length > 1) {
    throw new AmazonContractError('Amazon returned duplicate listing summaries for the requested marketplace.')
  }
  const summary = matchingSummaries[0]
  const summaryAsin = optionalString(summary?.asin, 'summary ASIN')
  if (expectedAsin && summaryAsin && expectedAsin !== summaryAsin) {
    throw new AmazonContractError('Amazon listing details did not match the cached ASIN.')
  }
  const mainImage = optionalRecord(summary?.mainImage, 'summary image')
  const listingStatus = requiredArray(summary ?? {}, 'status')
  if (listingStatus?.some(status => typeof status !== 'string')) {
    throw new AmazonContractError('Amazon returned invalid listing status values.')
  }

  let attributes: Record<string, AmazonJsonValue> | undefined
  if (item.attributes !== undefined && item.attributes !== null) {
    const attributeRecord = record(item.attributes)
    if (!attributeRecord || !boundedJsonValue(attributeRecord)) {
      throw new AmazonContractError('Amazon returned invalid listing attributes.')
    }
    const scoped = marketplaceScopedJson(attributeRecord, marketplaceId)
    if (!scoped || typeof scoped !== 'object' || Array.isArray(scoped)) {
      throw new AmazonContractError('Amazon returned invalid listing attributes.')
    }
    if (Object.keys(scoped).length > 0) attributes = scoped
  }

  const issuesValue = item.issues === undefined || item.issues === null
    ? undefined : boundedJsonValue(item.issues) ? marketplaceScopedJson(item.issues, marketplaceId) : undefined
  if (item.issues !== undefined && item.issues !== null && issuesValue === undefined) {
    throw new AmazonContractError('Amazon returned invalid listing issues.')
  }
  const relationshipsValue = item.relationships === undefined || item.relationships === null
    ? undefined : boundedJsonValue(item.relationships)
      ? marketplaceScopedJson(item.relationships, marketplaceId) : undefined
  if (item.relationships !== undefined && item.relationships !== null && relationshipsValue === undefined) {
    throw new AmazonContractError('Amazon returned invalid listing relationships.')
  }

  const productTypes = requiredArray(item, 'productTypes')?.flatMap(entry => {
    const productType = record(entry)
    if (!productType) throw new AmazonContractError('Amazon returned an invalid product type.')
    const entryMarketplace = optionalString(productType.marketplaceId, 'product type marketplace')
    const name = optionalString(productType.productType, 'product type')
    return entryMarketplace === marketplaceId && name
      ? [{ marketplaceId: entryMarketplace, productType: name }]
      : []
  })

  const hasSummary = summary !== undefined
  const hasAttributes = attributes !== undefined && Object.keys(attributes).length > 0
  const hasOtherData = hasJsonEntries(issuesValue) || hasJsonEntries(relationshipsValue) ||
    (productTypes?.length ?? 0) > 0
  const status = hasSummary && hasAttributes ? 'complete' :
    hasSummary || hasAttributes || hasOtherData ? 'partial' : 'unavailable'
  if (status === 'unavailable') return { details: null, status }

  const details = omitUndefined({
    sellerSku,
    asin: summaryAsin,
    title: optionalString(summary?.itemName, 'summary item name'),
    productType: optionalString(summary?.productType, 'summary product type') ?? productTypes?.[0]?.productType,
    conditionType: optionalString(summary?.conditionType, 'summary condition type'),
    status: listingStatus as string[] | undefined,
    createdDate: optionalString(summary?.createdDate, 'summary created date'),
    lastUpdatedDate: optionalString(summary?.lastUpdatedDate, 'summary update date'),
    mainImageUrl: optionalString(mainImage?.link, 'summary image link'),
    attributes,
    issues: issuesValue,
    relationships: relationshipsValue,
    productTypes,
  }) as AmazonListingDetails
  if (JSON.stringify(details).length > maximumAmazonListingDetailsLength) {
    throw new AmazonContractError('Amazon listing details exceeded the supported cache size.')
  }
  return { details, status }
}

/** Maps a Catalog Items API item, selecting the MAIN image for the requested marketplace. */
export function mapAmazonCatalogItem(value: unknown, marketplaceId: string): AmazonCatalogItem {
  const item = record(value)
  if (!item) return {}

  const summaries = mappedArray(item.summaries, summary => record(summary))
  const summary = summaries?.find(candidate => candidate?.marketplaceId === marketplaceId)
  const imageGroups = mappedArray(item.images, group => record(group))
  const imageGroup = imageGroups?.find(group => group?.marketplaceId === marketplaceId)
  const images = mappedArray(imageGroup?.images, image => record(image))
  const mainImage = images?.find(image => image?.variant === 'MAIN')

  return omitUndefined({
    asin: string(item.asin),
    title: string(summary?.itemName),
    mainImageUrl: string(mainImage?.link),
  })
}

/** Maps one FBA Inventory API inventory summary without treating omitted quantities as zero. */
export function mapAmazonFbaInventoryItem(value: unknown): AmazonFbaInventoryItem {
  const item = record(value)
  if (!item) return {}
  const details = optionalRecord(item.inventoryDetails, 'inventoryDetails')
  const reserved = optionalRecord(details?.reservedQuantity, 'reservedQuantity')
  const researching = optionalRecord(details?.researchingQuantity, 'researchingQuantity')
  const unfulfillable = optionalRecord(details?.unfulfillableQuantity, 'unfulfillableQuantity')

  return omitUndefined({
    sellerSku: string(item.sellerSku),
    asin: string(item.asin),
    fnSku: string(item.fnSku),
    productName: string(item.productName),
    totalQuantity: quantity(item.totalQuantity),
    inventoryDetails: details ? omitUndefined({
      fulfillableQuantity: quantity(details.fulfillableQuantity),
      inboundWorkingQuantity: quantity(details.inboundWorkingQuantity),
      inboundShippedQuantity: quantity(details.inboundShippedQuantity),
      inboundReceivingQuantity: quantity(details.inboundReceivingQuantity),
      totalReservedQuantity: quantity(reserved?.totalReservedQuantity),
      pendingCustomerOrderQuantity: quantity(reserved?.pendingCustomerOrderQuantity),
      pendingTransshipmentQuantity: quantity(reserved?.pendingTransshipmentQuantity),
      fcProcessingQuantity: quantity(reserved?.fcProcessingQuantity),
      totalResearchingQuantity: quantity(researching?.totalResearchingQuantity),
      totalUnfulfillableQuantity: quantity(unfulfillable?.totalUnfulfillableQuantity),
      customerDamagedQuantity: quantity(unfulfillable?.customerDamagedQuantity),
      warehouseDamagedQuantity: quantity(unfulfillable?.warehouseDamagedQuantity),
      distributorDamagedQuantity: quantity(unfulfillable?.distributorDamagedQuantity),
      carrierDamagedQuantity: quantity(unfulfillable?.carrierDamagedQuantity),
      defectiveQuantity: quantity(unfulfillable?.defectiveQuantity),
      expiredQuantity: quantity(unfulfillable?.expiredQuantity),
    }) : undefined,
  })
}

/** Maps page containers used by Listings Items, Catalog Items, and FBA Inventory responses. */
export function mapAmazonApiPage<T>(
  value: unknown,
  itemsPath: readonly string[],
  mapper: (item: unknown) => T,
): AmazonApiPage<T> {
  let current: unknown = value
  for (const key of itemsPath) current = record(current)?.[key]
  const root = record(value)
  const pagination = record(root?.pagination)
  const pageItems = Array.isArray(current) ? current.map(mapper) : undefined
  return {
    items: pageItems,
    nextToken: token(pagination?.nextToken),
    previousToken: token(pagination?.previousToken),
  }
}

export const mapAmazonListingsPage = (value: unknown) =>
  mapAmazonApiPage(value, ['items'], mapAmazonListingItem)

export const mapAmazonCatalogPage = (value: unknown, marketplaceId: string) =>
  mapAmazonApiPage(value, ['items'], item => mapAmazonCatalogItem(item, marketplaceId))

export const mapAmazonFbaInventoryPage = (value: unknown) =>
  mapAmazonApiPage(value, ['payload', 'inventorySummaries'], mapAmazonFbaInventoryItem)
