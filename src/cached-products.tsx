import { defaultProductFilters, productResults } from '../shared/product-results'
import { ProductStoreSwitcher, ProductToolbar, type ProductPreferences } from './product-toolbar'
import { Pagination, pageSize } from './pagination'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, Image as ImageIcon, RefreshCw, Search, AlertTriangle } from 'lucide-react'
import { loadAmazonListingDetails } from '../shared/amazon-client'
import type { AmazonListingDetailsResponse, AmazonStatusResponse } from '../shared/amazon'
import { filterCachedProducts, isCachedProductsResponse, isNoonProduct, noonListingStock, type CachedProduct, type NoonCachedProduct } from '../shared/cached-products'
import { formatDubaiDateTime } from '../shared/display-time'
import { AmazonSyncHistory } from './amazon-sync-history'
import { NoonCatalogueRefresh } from './noon-catalogue-refresh'
import { TrendyolRefresh } from './trendyol-refresh'
import { ProductCard } from './product-card'
import { CopyValueButton } from './copy-value-button'
import { loadAmazonCardStock } from './amazon-card-stock'
import { StoreDashboard } from './store-dashboard'
import { productionStores, sandboxStores } from '../shared/store-dashboard'

type LoadState = { phase: 'loading' | 'error' } | { phase: 'ready'; products: CachedProduct[] }
const headings = {
  dashboard: 'Marketplace products',
  products: 'Marketplace products',
  inventory: 'Stock by listing',
  sync: 'Listing synchronization',
}

function storeForProduct(product: CachedProduct, isSandbox: boolean) {
  if (isSandbox && !isNoonProduct(product)) return sandboxStores[0]
  return product.marketplace === 'Noon UAE' ? productionStores[0] :
    product.marketplace === 'Noon KSA' ? productionStores[1] :
      product.marketplace === 'Trendyol UAE' ? productionStores[3] : productionStores[2]
}

function CachedImage({ url, localUrl }: { url: string | null; localUrl?: string }) {
  const [failed, setFailed] = useState(false)
  const image = url && URL.canParse(url) ? new URL(url) : null
  const source = localUrl ?? (image?.protocol === 'https:' && !image.username && !image.password ? image.href : null)
  if (!source || failed) {
    return <span className="thumb cached-placeholder" aria-hidden="true"><ImageIcon size={18} /></span>
  }
  return <img className="thumb cached-image" src={source} width={36} height={36} alt=""
    loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
}

function StockTime({ value }: { value: string }) {
  return <time dateTime={value}>{formatDubaiDateTime(value)}</time>
}

function NoonOfferQuantity({ product }: { product: NoonCachedProduct }) {
  if (product.marketplace === 'Noon UAE') return noonListingStock(product).quantity ?? 'Unavailable'
  return product.quantity !== null ? <>
    {product.quantity}
    {product.stockFetchedAt && <small className="cached-stock-time">Offer stock <StockTime value={product.stockFetchedAt} /></small>}
  </> : <span aria-label="Stock unavailable">—</span>
}

type ListingDetailsState = { phase: 'idle' | 'loading' | 'error' } | {
  phase: 'ready'; details: AmazonListingDetailsResponse
}

function AmazonListingDetailsPanel({ listingId, copyValues = false }: { listingId: number; copyValues?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const [state, setState] = useState<ListingDetailsState>({ phase: 'idle' })
  const [controller, setController] = useState<AbortController | null>(null)

  useEffect(() => () => controller?.abort(), [controller])

  function loadDetails() {
    const request = new AbortController()
    setController(request)
    setState({ phase: 'loading' })
    void loadAmazonListingDetails(listingId,
      AbortSignal.any([request.signal, AbortSignal.timeout(10000)]))
      .then(details => {
        if (!request.signal.aborted) setState({ phase: 'ready', details })
      })
      .catch(() => {
        if (!request.signal.aborted) setState({ phase: 'error' })
      })
  }

  function toggle() {
    const opening = !expanded
    setExpanded(opening)
    if (!opening || state.phase !== 'idle') return
    loadDetails()
  }

  return (
    <div className="amazon-listing-detail-cell">
      <button type="button" className="control" aria-expanded={expanded} onClick={toggle}>
        {expanded ? 'Hide details' : 'View details'}
      </button>
      {expanded && <div className="amazon-listing-details" aria-live="polite">
        {state.phase === 'loading' ? <p>Loading cached Amazon details…</p> :
          state.phase === 'error' ? <p role="alert">Cached Amazon listing details could not be loaded.
            <button type="button" className="control" onClick={loadDetails}>Retry</button></p> :
          state.phase === 'ready' ? <AmazonListingDetailsView response={state.details} copyValues={copyValues} /> : null}
      </div>}
    </div>
  )
}

function AmazonListingDetailsView({ response, copyValues }: { response: AmazonListingDetailsResponse; copyValues: boolean }) {
  const details = response.details
  function copy(value: string | null | undefined, label: string) {
    return copyValues && value ? <CopyValueButton value={value} label={label} /> : null
  }
  const attributeText = (name: string): string[] => {
    const value = details?.attributes?.[name]
    const collect = (entry: unknown): string[] => {
      if (typeof entry === 'string') return entry.trim() ? [entry] : []
      if (Array.isArray(entry)) return entry.flatMap(collect)
      if (!entry || typeof entry !== 'object') return []
      const record = entry as Record<string, unknown>
      if (typeof record.value === 'string') return collect(record.value)
      return []
    }
    return collect(value)
  }
  const descriptions = attributeText('product_description')
  const bulletPoints = attributeText('bullet_point')
  return (
    <div>
      <p><strong>Detail status:</strong> {response.status}</p>
      <p><strong>Seller SKU:</strong> {response.sellerSku}{copy(response.sellerSku, 'Seller SKU')}</p>
      <p><strong>ASIN:</strong> {response.asin ?? 'Unavailable'}{copy(response.asin, 'ASIN')}</p>
      {response.lastFetchedAt && <p><strong>Last successful retrieval:</strong>{' '}
        <StockTime value={response.lastFetchedAt} /></p>}
      {response.lastAttemptedAt && <p><strong>Last attempt:</strong>{' '}
        <StockTime value={response.lastAttemptedAt} /></p>}
      {response.status === 'failed' &&
        <p role="status">The latest detail request failed; previously cached details are retained.</p>}
      {response.status === 'partial' &&
        <p>Amazon returned partial details; missing fields are not inferred.</p>}
      {response.status === 'unavailable' && details &&
        <p role="status">The latest request returned no details; previously cached values are shown.</p>}
      {details && <>
        {details.title && <p><strong>Amazon title:</strong> {details.title}{copy(details.title, 'Amazon title')}</p>}
        {descriptions.length > 0 && <section aria-label="Amazon product description">
          <h4>Description</h4>
          {descriptions.map((description, index) => <p key={`${index}-${description}`}>{description}{copy(description, 'description')}</p>)}
        </section>}
        {bulletPoints.length > 0 && <section aria-label="Amazon product bullet points">
          <h4>Bullet points</h4>
          <ul>{bulletPoints.map((point, index) => <li key={`${index}-${point}`}>{point}{copy(point, 'bullet point')}</li>)}</ul>
        </section>}
        {details.asin && details.asin !== response.asin &&
          <p><strong>ASIN in retrieved details:</strong> {details.asin}</p>}
        {details.productType && <p><strong>Product type:</strong> {details.productType}{copy(details.productType, 'product type')}</p>}
        {details.conditionType && <p><strong>Condition:</strong> {details.conditionType}{copy(details.conditionType, 'condition')}</p>}
        {details.status && <p><strong>Listing status:</strong> {details.status.join(', ') || 'None reported'}</p>}
        {details.createdDate && <p><strong>Created on Amazon:</strong>{' '}
          {formatDubaiDateTime(details.createdDate) ?? 'Unavailable'}</p>}
        {details.lastUpdatedDate && <p><strong>Updated on Amazon:</strong>{' '}
          {formatDubaiDateTime(details.lastUpdatedDate) ?? 'Unavailable'}</p>}
        {details.attributes && <details>
          <summary>Product attributes ({Object.keys(details.attributes).length})</summary>
          <dl>{Object.entries(details.attributes).map(([name, value]) => (
            <div key={name}>
              <dt>{name.replace(/_/g, ' ')}</dt>
              <dd><pre>{JSON.stringify(value, null, 2)}</pre></dd>
            </div>
          ))}</dl>
        </details>}
        {details.issues !== undefined && <details>
          <summary>Listing issues</summary>
          <pre>{JSON.stringify(details.issues, null, 2)}</pre>
        </details>}
        {details.relationships !== undefined && <details>
          <summary>Listing relationships</summary>
          <pre>{JSON.stringify(details.relationships, null, 2)}</pre>
        </details>}
        {details.productTypes && <p><strong>Amazon product types:</strong>{' '}
          {details.productTypes.map(item => item.productType).join(', ') || 'None reported'}</p>}
      </>}
      {response.status === 'pending' && <p>Listing details have not been synchronized yet.</p>}
      {response.status === 'unavailable' && !details && <p>Amazon returned no listing details.</p>}
    </div>
  )
}

export function CachedProducts({ view, storeId, envStatus, amazonStatus }: { view: keyof typeof headings; storeId: string; envStatus: 'production' | 'sandbox' | 'unknown'; amazonStatus: AmazonStatusResponse | null }) {
  const [state, setState] = useState<LoadState>({ phase: 'loading' })
  const [requestVersion, setRequestVersion] = useState(0)
  const productsView = view === 'products'
  const [preferences, setPreferences] = useState<Omit<ProductPreferences, 'store'>>(defaultProductFilters)
  const [tableQuery, setQuery] = useState('')
  const query = productsView ? preferences.query : tableQuery
  const [marketplace, setMarketplace] = useState('')
  const [notice, setNotice] = useState('')
  const [page, setPage] = useState(1)
  const [amazonStock, setAmazonStock] = useState<ReadonlyMap<number, number | null>>(new Map())

  useEffect(() => setPage(1), [storeId])

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch('/api/products', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        })
        if (!response.ok) throw new Error('Cached catalog request failed')
        const data: unknown = await response.json()
        if (!isCachedProductsResponse(data)) throw new Error('Invalid cached catalog')
        if (!controller.signal.aborted) setState({ phase: 'ready', products: data.products })
      } catch {
        if (!controller.signal.aborted) setState({ phase: 'error' })
      }
    }
    void load()
    return () => controller.abort()
  }, [requestVersion])

  const products = state.phase === 'ready' ? state.products : []
  const isSandbox = envStatus === 'sandbox'
  const stores = isSandbox ? sandboxStores : productionStores
  const store = productsView ? stores.find(candidate => candidate.id === storeId) : undefined
  const filtered = useMemo(() => filterCachedProducts(products, store?.marketplace ?? marketplace, query,
    productsView && !isSandbox, store?.country, productsView ? null : 'newest'),
    [products, store, marketplace, query, productsView, isSandbox])
  const results = useMemo(() => productsView
    ? productResults(filtered, amazonStock, preferences.stock, preferences.sort) : null,
    [productsView, filtered, amazonStock, preferences.stock, preferences.sort])
  const matches = results?.matches ?? filtered
  const amazonLabel = isSandbox ? 'Amazon Sandbox' : 'Amazon UAE'
  const skuHeading = marketplace === 'Noon' ? 'Partner SKU' :
    marketplace === 'Amazon' ? 'Seller SKU' : 'Partner / Seller SKU'
  const idHeading = marketplace === 'Noon' ? 'PSKU code' :
    marketplace === 'Amazon' ? 'ASIN' : 'PSKU / ASIN / Barcode'
  const pageCount = Math.max(1, Math.ceil(matches.length / pageSize))
  const currentPage = Math.min(page, pageCount)
  const start = (currentPage - 1) * pageSize
  const visible = matches.slice(start, start + pageSize)
  const hasAmazonCards = productsView && !isSandbox && products.some(product => product.marketplace === 'Amazon UAE')

  useEffect(() => {
    if (!hasAmazonCards) return
    const controller = new AbortController()
    void loadAmazonCardStock(AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]))
      .then(stock => { if (!controller.signal.aborted) setAmazonStock(stock) })
      .catch(() => { if (!controller.signal.aborted) setAmazonStock(new Map()) })
    return () => controller.abort()
  }, [hasAmazonCards, requestVersion])

  const reloadProducts = useCallback(() => {
    setPage(1)
    setState({ phase: 'loading' })
    setRequestVersion(version => version + 1)
  }, [])

  if (view === 'dashboard') {
    return <StoreDashboard key={isSandbox ? 'sandbox' : 'production'} amazonStatus={amazonStatus}
      products={state.phase === 'ready' ? state.products : undefined} catalogError={state.phase === 'error'} />
  }

  return (
    <>
    <section className={`surface catalog${productsView ? ' products-catalog' : ''}`} aria-labelledby="cached-title">
      <div className="catalog-title">
        <h2 id="cached-title">{headings[view]}</h2>
        <p>{productsView && !isSandbox
          ? 'Listings from the latest Production synchronization. Times are shown in Dubai time.'
          : 'Saved listings from the local database. Times are shown in Dubai time.'}</p>
        {isSandbox && (
          <div className="env-notice sandbox" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>AMAZON SANDBOX MODE</span>
            <small>Showing synthetic data from the isolated Sandbox database. Not real seller inventory.</small>
          </div>
        )}
      </div>
      {productsView && !isSandbox && <ProductStoreSwitcher selected={store?.id}
        products={state.phase === 'ready' ? products : undefined} liveReadsEnabled={amazonStatus?.liveReadsEnabled} />}
      <div className="filters flex flex-wrap">
        {results ? <ProductToolbar preferences={{ ...preferences, store: store?.id ?? '' }}
          counts={results.counts} onChange={({ store: selected, ...change }) => {
            setPreferences(previous => ({ ...previous, ...change }))
            if (selected !== undefined) {
              location.hash = selected ? `#products?store=${selected}` : '#products'
            }
            setPage(1)
          }} /> : <>
        <label className="control search">
          <Search size={17} aria-hidden="true" />
          <input aria-label="Search by title or SKU" placeholder="Search title, SKU, PSKU or ASIN…" value={query}
            onChange={event => { setQuery(event.target.value); setPage(1) }} />
        </label>
        <label className="control select">
          <select aria-label="Filter by marketplace" value={marketplace}
            onChange={event => { setMarketplace(event.target.value); setPage(1) }}>
            <option value="">All marketplaces</option>
            <option value="Noon">Noon</option>
            <option value="Amazon">Amazon</option>
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </label>
        </>}
        <button type="button" className="control cached-reload" disabled={state.phase === 'loading'} onClick={reloadProducts}>
          <RefreshCw size={15} aria-hidden="true" /> Reload products
        </button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {productsView && !isSandbox && <>
        {(!store || store.id === 'noon-ae') &&
          <NoonCatalogueRefresh key="noon-ae" onUpdated={reloadProducts} />}
        {store?.id === 'noon-sa' &&
          <NoonCatalogueRefresh key="noon-sa" country="sa" onUpdated={reloadProducts} />}
        {(!store || store.id === 'trendyol-ae') &&
          <TrendyolRefresh onUpdated={reloadProducts} />}
        {store?.id === 'amazon-ae' && <p className="product-store-note" data-brand="amazon">
          {amazonStatus?.liveReadsEnabled ? <>Manage Amazon UAE synchronization in <a href="#sync">Sync Center</a>.</> :
            amazonStatus ? 'Amazon UAE live synchronization is disabled.' : 'Amazon UAE synchronization status is unavailable.'}
        </p>}
      </>}

      {state.phase === 'loading' ? (
        <p className="table-message" role="status">Loading cached products…</p>
      ) : state.phase === 'error' ? (
        <div className="table-message" role="alert">
          The cached products could not be loaded.
          <button type="button" className="control" onClick={reloadProducts}>Retry</button>
        </div>
      ) : matches.length === 0 ? (
        <p className="table-message" role="status">{productsView && !isSandbox
          ? query.trim() ? 'No cached Production listings match your search and filters.' : 'No cached Production listings for this selection.'
          : products.length === 0 && !store && !marketplace
            ? 'No cached products are available.' : 'No products match the selected filters.'}</p>
      ) : (
        <>
          {productsView ? <ul className="product-cards" aria-label="Product listings">
            {visible.map(product => <ProductCard onUpdated={message => { setNotice(message); setRequestVersion(v => v + 1) }} key={`${product.marketplace}:${product.id}`} product={product}
              store={storeForProduct(product, isSandbox)} amazonStock={amazonStock.get(product.id)}
              additionalDetails={product.marketplace === 'Amazon UAE' ?
                <AmazonListingDetailsPanel listingId={product.id} copyValues /> : undefined} />)}
          </ul> : <div className="overflow-x-auto cached-table">
            <table>
              <thead><tr>{['Product', skuHeading, idHeading, 'Marketplace', 'Marketplace updated',
                'Listing status', 'Cached quantity', 'Last synchronization', 'Amazon details']
                .map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
              <tbody>{visible.map(product => {
                const confirmedAt = isNoonProduct(product) ? product.productionConfirmedAt : null
                const listingStatus = isNoonProduct(product)
                  ? confirmedAt ? 'Live' : product.listingStatus?.trim() : null
                const synchronizedAt = confirmedAt ?? product.lastFetchedAt
                const description = isNoonProduct(product) ? product.description?.trim() : null
                const localImage = isNoonProduct(product) ? product.cachedImageUrl : undefined
                return (
                <tr key={`${product.marketplace}:${product.id}`}>
                  <th scope="row">
                    <div className="product-cell">
                      <CachedImage key={localImage ?? product.imageUrl ?? ''} url={product.imageUrl} localUrl={localImage} />
                      <div>
                        <span>{product.title?.trim() ? product.title : 'Title unavailable'}</span>
                        {description && <details className="noon-product-description">
                          <summary>Cached description</summary>
                          <p>{description}</p>
                        </details>}
                      </div>
                    </div>
                  </th>
                  <td className="sku">{isNoonProduct(product) ? product.partnerSku : product.sellerSku ?? '—'}</td>
                  <td className="sku">{(isNoonProduct(product) ? product.pskuCode :
                    product.marketplace === 'Trendyol UAE' ? product.barcode : product.asin) ?? '—'}</td>
                  <td>{product.marketplace}</td>
                  <td>{product.marketplaceUpdatedAt
                    ? <StockTime value={product.marketplaceUpdatedAt} />
                    : '—'}</td>
                  <td>{listingStatus ? <>
                    <span className="status cached-listing-status" data-status={listingStatus.toLowerCase()}>
                      <i aria-hidden="true" />{listingStatus}
                    </span>
                    <small className="cached-stock-time">{confirmedAt ? 'Production confirmed' : 'Cached status'}</small>
                  </> : '—'}</td>
                  <td className="quantity">
                    {isNoonProduct(product)
                      ? <NoonOfferQuantity product={product} />
                      : product.marketplace === 'Trendyol UAE' ? product.quantity ?? '—' :
                        <span aria-label="See Inventory page for separate snapshots">—</span>}
                  </td>
                  <td><StockTime value={synchronizedAt} /></td>
                  <td>{product.marketplace === amazonLabel
                    ? <AmazonListingDetailsPanel listingId={product.id} /> : '—'}</td>
                </tr>
              )})}</tbody>
            </table>
          </div>}
          <footer className="catalog-footer cached-pagination">
            <span aria-live="polite">Showing {start + 1}–{start + visible.length} of {matches.length} products</span>
            <Pagination label="Product pages" page={currentPage} count={pageCount} onChange={setPage} />
          </footer>
        </>
      )}
    </section>
    {view === 'sync' && <AmazonSyncHistory envStatus={envStatus} amazonStatus={amazonStatus} />}
    </>
  )
}
