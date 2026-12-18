import type { AmazonInventorySnapshot } from './amazon.js'
import { isNoonProduct, noonListingStock, type CachedProduct } from './cached-products.js'

export const productionStores = [
  { id: 'noon-ae', name: 'Noon UAE', marketplace: 'Noon', country: 'ae', brand: 'noon' },
  { id: 'noon-sa', name: 'Noon KSA', marketplace: 'Noon', country: 'sa', brand: 'noon' },
  { id: 'amazon-ae', name: 'Amazon UAE', marketplace: 'Amazon', country: 'ae', brand: 'amazon' },
  { id: 'trendyol-ae', name: 'Trendyol UAE', marketplace: 'Trendyol', country: 'ae', brand: 'trendyol' },
] as const

export const sandboxStores = [
  { id: 'amazon-sandbox', name: 'Amazon Sandbox', marketplace: 'Amazon', country: '', brand: 'amazon' },
] as const

export function storeActivity(id: string, listings: number | null, lastSuccess: string | null,
  liveReadsEnabled?: boolean, unconfigured = false) {
  const paused = id === 'amazon-ae' && liveReadsEnabled === false
  const priority = paused || unconfigured ? 3 : !lastSuccess ? 2 : !listings ? 1 : 0
  return { priority, syncedAt: lastSuccess ? Date.parse(lastSuccess) : 0 }
}

export function compareStoreActivity(a: ReturnType<typeof storeActivity>, b: ReturnType<typeof storeActivity>) {
  return a.priority - b.priority || b.syncedAt - a.syncedAt
}

export function summarizeNoonStore(products: readonly CachedProduct[], marketplace: 'Noon UAE' | 'Noon KSA') {
  let listings = 0
  let coveredListings = 0
  let stockUnits = 0
  let catalogueAt: string | null = null
  for (const product of products) {
    if (!isNoonProduct(product) || product.marketplace !== marketplace || !product.productionConfirmedAt) continue
    listings++
    if (catalogueAt === null || Date.parse(product.productionConfirmedAt) > Date.parse(catalogueAt)) {
      catalogueAt = product.productionConfirmedAt
    }
    const { quantity } = noonListingStock(product)
    if (quantity !== null) {
      coveredListings++
      stockUnits += quantity
    }
  }
  return { listings, coveredListings, stockUnits: coveredListings > 0 ? stockUnits : null, catalogueAt }
}

export function summarizeAmazonStock(snapshots: readonly AmazonInventorySnapshot[]) {
  const latest = new Map<string, AmazonInventorySnapshot>()
  for (const row of snapshots) {
    if (row.source === 'listing' && row.fulfillmentChannelCode !== 'DEFAULT') continue
    const key = JSON.stringify([row.projectCode, row.sellerSku, row.source, row.fnSku])
    const previous = latest.get(key)
    if (!previous || Date.parse(row.fetchedAt) > Date.parse(previous.fetchedAt) ||
      (row.fetchedAt === previous.fetchedAt && row.id > previous.id)) latest.set(key, row)
  }
  const quantities = [...latest.values()].map(row => row.source === 'fba' ? row.fulfillableQuantity : row.quantity)
    .filter(quantity => quantity !== null)
  return quantities.length > 0 ? quantities.reduce((sum, quantity) => sum + quantity, 0) : null
}
