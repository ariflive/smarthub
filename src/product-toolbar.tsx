import { Check, ChevronDown, Search } from 'lucide-react'
import { defaultProductFilters, productSortOptions, stockFilters, type ProductSort, type StockCounts, type StockFilter } from '../shared/product-results'
import { filterCachedProducts, isNoonProduct, type CachedProduct } from '../shared/cached-products'
import { compareStoreActivity, productionStores, storeActivity } from '../shared/store-dashboard'

export function ProductStoreSwitcher({ products, selected, liveReadsEnabled }: {
  products?: readonly CachedProduct[]
  selected?: string
  liveReadsEnabled?: boolean
}) {
  const stores = productionStores.map(store => {
    const rows = filterCachedProducts(products ?? [], store.marketplace, '', true, store.country)
    const latest = rows[0]
    const synced = latest && isNoonProduct(latest) ? latest.productionConfirmedAt : latest?.lastFetchedAt
    return { ...store, count: rows.length, ...storeActivity(store.id, rows.length, synced ?? null, liveReadsEnabled) }
  }).sort(compareStoreActivity)
  const total = stores.reduce((sum, store) => sum + store.count, 0)
  return <nav className="store-switcher" aria-label="Product stores">
    <a href="#products" aria-current={!selected ? 'page' : undefined}>
      {!selected && <Check size={15} aria-hidden="true" />} All Stores <strong>{products ? total : '\u2014'}</strong>
    </a>
    {stores.map(store => <a key={store.id} href={`#products?store=${store.id}`}
      data-brand={store.brand} data-active={store.priority === 0}
      aria-current={selected === store.id ? 'page' : undefined}>
      {selected === store.id && <Check size={15} aria-hidden="true" />}
      <span>{store.name}</span><strong>{products ? store.count : '\u2014'}</strong>
    </a>)}
  </nav>
}

export interface ProductPreferences {
  query: string
  store: string
  sort: ProductSort
  stock: StockFilter
}

export function ProductToolbar({ preferences, counts, onChange }: {
  preferences: ProductPreferences
  counts: StockCounts
  onChange: (change: Partial<ProductPreferences>) => void
}) {
  return <>
    <label className="control search">
      <Search size={17} aria-hidden="true" />
      <input aria-label="Search by title or SKU" type="search" placeholder="Search title, SKU, PSKU or ASIN"
        value={preferences.query} onChange={event => onChange({ query: event.target.value })} />
    </label>
    <label className="control select">
      <select aria-label="Sort products" value={preferences.sort} onChange={event => {
        const option = productSortOptions.find(item => item.value === event.target.value)
        if (option) onChange({ sort: option.value })
      }}>
        {productSortOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      <ChevronDown size={15} aria-hidden="true" />
    </label>
    <button type="button" className="control" onClick={() => onChange({ ...defaultProductFilters, store: '' })}>Reset filters</button>
    <div className="stock-filters" role="group" aria-label="Filter by stock">
      {stockFilters.map(({ value, label, range }) => <button key={value} type="button"
        aria-pressed={preferences.stock === value} onClick={() => onChange({ stock: value })}>
        <span>{label}{range && <small> ({range})</small>}</span>
        <strong>{counts[value]}</strong>
      </button>)}
    </div>
  </>
}
