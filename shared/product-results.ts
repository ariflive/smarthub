import { isNoonProduct, noonListingStock, type CachedProduct } from './cached-products.js'

export const productSortOptions = [
  { value: 'stockAsc', label: 'Stock: Low to high' },
  { value: 'stockDesc', label: 'Stock: High to low' },
  { value: 'recent', label: 'Recently updated' },
  { value: 'priceAsc', label: 'Price: Low to high' },
  { value: 'priceDesc', label: 'Price: High to low' },
  { value: 'nameAsc', label: 'Product name: A–Z' },
  { value: 'nameDesc', label: 'Product name: Z–A' },
] as const

export const stockFilters = [
  { value: 'all', label: 'All products', range: '' },
  { value: 'low', label: 'Low stock', range: '1–3' },
  { value: 'out', label: 'Out of stock', range: '0' },
  { value: 'normal', label: 'Normal stock', range: '4+' },
  { value: 'unavailable', label: 'Unavailable', range: '' },
] as const

export type StockFilter = typeof stockFilters[number]['value']
export type ProductSort = typeof productSortOptions[number]['value']
export type StockCounts = Record<StockFilter, number>

export const defaultProductFilters = { query: '', stock: 'low', sort: 'stockAsc' } as const

const names = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

function compare<T>(a: T | null, b: T | null, order: (a: T, b: T) => number, descending = false) {
  if (a === null || b === null) return Number(a === null) - Number(b === null)
  return descending ? order(b, a) : order(a, b)
}

const numeric = (a: number, b: number) => a - b

export function productResults(products: readonly CachedProduct[], amazonStock: ReadonlyMap<number, number | null>,
  filter: StockFilter = defaultProductFilters.stock, sort: ProductSort = defaultProductFilters.sort) {
  const counts: StockCounts = { all: products.length, low: 0, out: 0, normal: 0, unavailable: 0 }
  const rows = products.flatMap(product => {
    const noon = isNoonProduct(product) ? product : null
    const quantity = noon ? noonListingStock(noon).quantity :
      product.marketplace === 'Trendyol UAE' ? product.quantity : amazonStock.get(product.id) ?? null
    const group = quantity === null ? 'unavailable' : quantity === 0 ? 'out' : quantity <= 3 ? 'low' : 'normal'
    counts[group]++
    if (filter !== 'all' && filter !== group) return []
    const updated = Date.parse(product.marketplaceUpdatedAt ?? noon?.productionConfirmedAt ?? product.lastFetchedAt)
    return [{
      product, quantity, title: product.title?.trim() || null,
      updated: Number.isFinite(updated) ? updated : null,
      price: 'salePrice' in product ? product.salePrice ?? null : null,
      currency: product.marketplace === 'Noon KSA' ? 'SAR' : 'AED',
    }]
  })
  rows.sort((a, b) => {
    const title = compare(a.title, b.title, names.compare, sort === 'nameDesc')
    let primary = 0
    if (sort === 'stockAsc' || sort === 'stockDesc') {
      primary = compare(a.quantity, b.quantity, numeric, sort === 'stockDesc')
    } else if (sort === 'priceAsc' || sort === 'priceDesc') {
      // Group priced listings by currency in both directions. Missing prices come last globally.
      primary = a.price !== null && b.price !== null && a.currency !== b.currency
        ? a.currency.localeCompare(b.currency) : compare(a.price, b.price, numeric, sort === 'priceDesc')
    } else if (sort === 'recent') {
      primary = compare(a.updated, b.updated, numeric, true)
    }
    return primary || title || a.product.marketplace.localeCompare(b.product.marketplace) || a.product.id - b.product.id
  })
  return { counts, matches: rows.map(row => row.product) }
}
