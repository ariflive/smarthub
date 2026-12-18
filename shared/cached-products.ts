import type { InventoryOutcome } from './inventory.js'

interface CachedProductBase {
  id: number
  title: string | null
  imageUrl: string | null
  lastFetchedAt: string
  marketplaceUpdatedAt: string | null
  storeCountry?: 'ae' | 'sa'
}

export interface NoonCachedProduct extends CachedProductBase {
  marketplace: 'Noon UAE' | 'Noon KSA'
  partnerSku: string
  pskuCode: string | null
  noonSku?: string | null
  projectCode?: string
  listingStatus: string | null
  quantity: number | null
  stockFetchedAt: string | null
  description?: string | null
  cachedImageUrl?: string
  warehouseStock?: NoonWarehouseStock[]
  salePrice?: number | null
  priceCheckedAt?: string | null
  // Undefined before a Production export, null for a cached row outside the latest export.
  productionConfirmedAt?: string | null
}

export interface NoonWarehouseStock {
  writeMaximum?: number
  selectedForUae?: boolean
  warehouseCode: string
  warehouseName: string
  fulfillmentSystemCode: string
  warehouseActive: boolean
  outcome: InventoryOutcome
  checkedAt: string
  quantity: number | null
  confirmedAt: string | null
}

export interface AmazonCachedProduct extends CachedProductBase {
  marketplace: 'Amazon UAE'
  sellerSku: string
  asin: string | null
}

export interface TrendyolCachedProduct extends CachedProductBase {
  writeMaximum?: number
  marketplace: 'Trendyol UAE'
  storeCountry: 'ae'
  contentId: number
  productMainId: string | null
  sellerSku: string | null
  barcode: string
  description: string | null
  quantity: number | null
  stockFetchedAt: string | null
  salePrice: number | null
  listPrice: number | null
}

export function currentTrendyolStock(product: TrendyolCachedProduct) {
  return product.stockFetchedAt !== null && Date.parse(product.stockFetchedAt) >= Date.parse(product.lastFetchedAt)
}

export type CachedProduct = NoonCachedProduct | AmazonCachedProduct | TrendyolCachedProduct

export interface CachedProductsResponse {
  source: 'sqlite-cache'
  products: CachedProduct[]
}

export function isNoonProduct(product: CachedProduct): product is NoonCachedProduct {
  return product.marketplace === 'Noon UAE' || product.marketplace === 'Noon KSA'
}

export function productStoreCountry(product: CachedProduct) {
  return product.storeCountry ?? (product.marketplace === 'Noon KSA' ? 'sa' : 'ae')
}

type ProductSort = 'newest' | 'oldest' | 'title'
const titleOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

export function filterCachedProducts(
  products: readonly CachedProduct[], marketplace: string, query: string, liveView: boolean, country = '',
  sort: ProductSort | null = 'newest',
) {
  const term = query.trim().toLowerCase()
  const synchronization = (product: CachedProduct) => Date.parse(
    (isNoonProduct(product) ? product.productionConfirmedAt : null) ?? product.lastFetchedAt,
  )
  const matches = products.filter(product => {
    const group = isNoonProduct(product) ? 'Noon' : product.marketplace === 'Trendyol UAE' ? 'Trendyol' : 'Amazon'
    if (marketplace && marketplace !== group && marketplace !== product.marketplace) return false
    if (country && country !== productStoreCountry(product)) return false
    if (liveView && isNoonProduct(product) && !product.productionConfirmedAt) return false
    if (!term) return true
    const identifiers = isNoonProduct(product)
      ? [product.partnerSku, product.pskuCode] : product.marketplace === 'Trendyol UAE'
        ? [product.sellerSku, product.barcode, product.productMainId] : [product.sellerSku, product.asin]
    return [product.title, ...identifiers].some(value => value?.toLowerCase().includes(term))
  })
  if (!sort) return matches
  return matches.sort((first, second) => {
    if (sort === 'title') {
      const firstTitle = first.title?.trim()
      const secondTitle = second.title?.trim()
      if (!firstTitle || !secondTitle) return Number(!firstTitle) - Number(!secondTitle)
      return titleOrder.compare(firstTitle, secondTitle)
    }
    const newestFirst = synchronization(second) - synchronization(first)
    return sort === 'oldest' ? -newestFirst : newestFirst
  })
}

export function noonListingStock(product: NoonCachedProduct) {
  const uae = product.marketplace === 'Noon UAE'
  const active = (product.warehouseStock ?? []).filter(row =>
    row.warehouseActive && (!uae || row.selectedForUae === true))
  if (uae && active.length !== 1) return { quantity: null, current: false, selected: undefined }
  const confirmed = active.filter(row => row.quantity !== null && row.confirmedAt)
  const quantity = confirmed.length ? confirmed.reduce((total, row) => total + (row.quantity ?? 0), 0) : null
  const current = confirmed.length > 0 && confirmed.length === active.length &&
    confirmed.every(row => row.outcome === 'confirmed')
  return { quantity, current, selected: uae ? active[0] : undefined }
}

export function summarizeCachedProducts(products: readonly CachedProduct[]) {
  let knownStock = 0
  let missingQuantity = 0
  const marketplaces = new Set<string>()
  for (const product of products) {
    marketplaces.add(isNoonProduct(product) ? 'Noon' : product.marketplace)
    if (product.marketplace !== 'Amazon UAE') {
      const quantity = product.marketplace === 'Noon UAE' ? noonListingStock(product).quantity : product.quantity
      if (quantity === null) missingQuantity++
      else knownStock += quantity
    }
  }
  const stockListings = products.filter(product => product.marketplace !== 'Amazon UAE').length
  return {
    listings: products.length,
    marketplaces: marketplaces.size,
    missingQuantity,
    cachedUnits: missingQuantity === stockListings ? null : knownStock,
  }
}

function nullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isNoonWarehouseStock(value: unknown): value is NoonWarehouseStock {
  if (!value || typeof value !== 'object') return false
  const stock = value as Partial<NoonWarehouseStock>
  return (stock.writeMaximum === undefined || (Number.isSafeInteger(stock.writeMaximum) && stock.writeMaximum >= 0)) &&
    (stock.selectedForUae === undefined || typeof stock.selectedForUae === 'boolean') &&
    typeof stock.warehouseCode === 'string' && typeof stock.warehouseName === 'string' &&
    typeof stock.fulfillmentSystemCode === 'string' && typeof stock.warehouseActive === 'boolean' &&
    timestamp(stock.checkedAt) &&
    (stock.outcome === 'confirmed' || stock.outcome === 'failed' || stock.outcome === 'unavailable' ||
      stock.outcome === 'ambiguous') &&
    (stock.quantity === null ? stock.confirmedAt === null && stock.outcome !== 'confirmed' :
      typeof stock.quantity === 'number' && Number.isSafeInteger(stock.quantity) && stock.quantity >= 0 &&
      timestamp(stock.confirmedAt))
}

function isNoonCachedProduct(value: unknown): value is NoonCachedProduct {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<NoonCachedProduct>
  return Number.isSafeInteger(row.id) &&
    ((row.marketplace === 'Noon UAE' && (row.storeCountry === undefined || row.storeCountry === 'ae')) ||
      (row.marketplace === 'Noon KSA' && row.storeCountry === 'sa')) &&
    typeof row.partnerSku === 'string' && nullableText(row.pskuCode) &&
    (row.projectCode === undefined || typeof row.projectCode === 'string') &&
    (row.noonSku === undefined || nullableText(row.noonSku)) &&
    nullableText(row.title) && nullableText(row.listingStatus) && nullableText(row.imageUrl) &&
    (row.description === undefined || nullableText(row.description)) &&
    (row.salePrice == null ? row.priceCheckedAt == null :
      typeof row.salePrice === 'number' && Number.isFinite(row.salePrice) && row.salePrice >= 0 &&
      timestamp(row.priceCheckedAt)) &&
    (row.warehouseStock === undefined || (Array.isArray(row.warehouseStock) && row.warehouseStock.every(isNoonWarehouseStock))) &&
    (row.cachedImageUrl === undefined || (typeof row.cachedImageUrl === 'string' &&
      /^\/api\/noon\/cached-images\/[a-f0-9]{64}$/.test(row.cachedImageUrl))) &&
    (row.productionConfirmedAt == null || timestamp(row.productionConfirmedAt)) &&
    (row.marketplaceUpdatedAt === null || timestamp(row.marketplaceUpdatedAt)) &&
    (row.quantity === null ? row.stockFetchedAt === null :
      typeof row.quantity === 'number' && Number.isSafeInteger(row.quantity) &&
      row.quantity >= 0 && timestamp(row.stockFetchedAt)) &&
    timestamp(row.lastFetchedAt)
}

function isAmazonCachedProduct(value: unknown): value is AmazonCachedProduct {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<AmazonCachedProduct>
  return Number.isSafeInteger(row.id) && row.marketplace === 'Amazon UAE' &&
    (row.storeCountry === undefined || row.storeCountry === 'ae') &&
    typeof row.sellerSku === 'string' && row.sellerSku.length > 0 &&
    nullableText(row.asin) && nullableText(row.title) && nullableText(row.imageUrl) &&
    (row.marketplaceUpdatedAt === null || timestamp(row.marketplaceUpdatedAt)) &&
    timestamp(row.lastFetchedAt)
}

function isCachedProduct(value: unknown): value is CachedProduct {
  if (isNoonCachedProduct(value) || isAmazonCachedProduct(value)) return true
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<TrendyolCachedProduct>
  const price = (amount: unknown) => amount === null ||
    (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0)
  return row.marketplace === 'Trendyol UAE' && row.storeCountry === 'ae' &&
    (row.writeMaximum === undefined || (Number.isSafeInteger(row.writeMaximum) && row.writeMaximum >= 0)) &&
    Number.isSafeInteger(row.id) && Number.isSafeInteger(row.contentId) &&
    typeof row.barcode === 'string' && row.barcode.length > 0 &&
    nullableText(row.productMainId) && nullableText(row.sellerSku) &&
    nullableText(row.title) && nullableText(row.description) && nullableText(row.imageUrl) &&
    price(row.salePrice) && price(row.listPrice) && timestamp(row.lastFetchedAt) &&
    (row.marketplaceUpdatedAt === null || timestamp(row.marketplaceUpdatedAt)) &&
    (row.quantity === null ? row.stockFetchedAt === null :
      typeof row.quantity === 'number' && Number.isSafeInteger(row.quantity) &&
      row.quantity >= 0 && timestamp(row.stockFetchedAt))
}

export function isCachedProductsResponse(value: unknown): value is CachedProductsResponse {
  return !!value && typeof value === 'object' && 'source' in value && value.source === 'sqlite-cache' &&
    'products' in value && Array.isArray(value.products) && value.products.every(isCachedProduct)
}
