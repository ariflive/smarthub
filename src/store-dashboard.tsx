import { currentTrendyolStock } from '../shared/cached-products'
import { useEffect, useState } from 'react'
import { ArrowRight, Clock3 } from 'lucide-react'
import { loadAmazonInventory, loadAmazonListings, loadAmazonSyncRuns, type AmazonStatusResponse } from '../shared/amazon-client'
import type { CachedProduct } from '../shared/cached-products'
import { formatDubaiDateTime } from '../shared/display-time'
import { isNoonCatalogRefreshStatus, noonCatalogueRefreshEndpoint, type NoonCatalogRefreshStatus, type NoonCountry } from '../shared/noon'
import { compareStoreActivity, storeActivity, productionStores, sandboxStores, summarizeAmazonStock, summarizeNoonStore } from '../shared/store-dashboard'
import { readTrendyolSyncStatus, trendyolRefreshEndpoint, type TrendyolSyncStatus } from '../shared/trendyol-sync'
import { readPages } from './read-pages'

async function readNoonStatus(country: NoonCountry, signal: AbortSignal) {
  const response = await fetch(noonCatalogueRefreshEndpoint(country), { signal })
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Could not read cached Noon sync status')
  const data: unknown = await response.json()
  if (!isNoonCatalogRefreshStatus(data)) throw new Error('Invalid cached Noon sync status')
  return data
}

type StoreMetrics = {
  listings: number | null
  stockUnits: number | null
  stockCoverage?: string
  lastSuccess: string | null
  status: 'Connected' | 'Catalogue connected' | 'Pending' | 'Unconfigured' | 'Unavailable' | 'Checking'
  detail: string
}

export function StoreDashboard({ products, catalogError, amazonStatus }: {
  products?: readonly CachedProduct[]
  catalogError: boolean
  amazonStatus: AmazonStatusResponse | null
}) {
  const sandbox = amazonStatus?.marketplace === 'Amazon Sandbox'
  const [noon, setNoon] = useState<NoonCatalogRefreshStatus | null>()
  const [noonError, setNoonError] = useState(false)
  const [noonKsa, setNoonKsa] = useState<NoonCatalogRefreshStatus | null>()
  const [noonKsaError, setNoonKsaError] = useState(false)
  const [amazonCount, setAmazonCount] = useState<number | null>(null)
  const [amazonStock, setAmazonStock] = useState<number | null>(null)
  const [amazonSuccess, setAmazonSuccess] = useState<string | null>()
  const [amazonError, setAmazonError] = useState(false)
  const [trendyol, setTrendyol] = useState<TrendyolSyncStatus | null>()
  const [trendyolError, setTrendyolError] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
    function read<T>(request: Promise<T>, save: (value: T) => void, fail: (value: boolean) => void) {
      void request.then(value => {
        if (!controller.signal.aborted) save(value)
      }).catch(() => {
        if (!controller.signal.aborted) fail(true)
      })
    }
    if (!sandbox) {
      read(readNoonStatus('ae', signal), setNoon, setNoonError)
      read(readNoonStatus('sa', signal), setNoonKsa, setNoonKsaError)
      read(fetch(trendyolRefreshEndpoint, { signal }).then(readTrendyolSyncStatus), setTrendyol, setTrendyolError)
    }
    read(loadAmazonListings(new URLSearchParams({ limit: '1' }), signal).then(page => page.total), setAmazonCount, setAmazonError)
    read(readPages(loadAmazonInventory, signal).then(summarizeAmazonStock), setAmazonStock, setAmazonError)
    read(readPages(loadAmazonSyncRuns, signal).then(runs => runs.reduce<string | null>((latest, run) => {
      if (run.status !== 'completed' || !run.endedAt) return latest
      return !latest || Date.parse(run.endedAt) > Date.parse(latest) ? run.endedAt : latest
    }, null)), setAmazonSuccess, setAmazonError)
    return () => controller.abort()
  }, [sandbox])

  const stores = sandbox ? sandboxStores : productionStores
  function metrics(store: (typeof stores)[number]): StoreMetrics {
    if (store.marketplace === 'Noon') {
      const summary = products && summarizeNoonStore(products, store.name)
      const isUae = store.id === 'noon-ae'
      const sync = isUae ? noon : noonKsa
      const syncError = isUae ? noonError : noonKsaError
      const disabled = !isUae && sync?.enabled === false
      const stockUnavailable = !isUae && sync?.warehouseStockEnabled !== true
      const lastSuccess = sync?.lastSuccessfulAt ?? summary?.catalogueAt ?? null
      const pending = sync?.state === 'pending' || sync?.state === 'running' || sync?.resumeAvailable
      return {
        listings: (isUae ? undefined : sync?.catalogueProductCount) ?? summary?.listings ?? null,
        stockUnits: stockUnavailable ? null : summary?.stockUnits ?? null,
        stockCoverage: stockUnavailable ? 'Warehouse stock unavailable' :
          summary && summary.listings > 0 && summary.coveredListings < summary.listings
          ? `${summary.coveredListings} of ${summary.listings} products covered` : undefined,
        lastSuccess,
        status: lastSuccess ? (isUae ? 'Connected' : 'Catalogue connected') : disabled ? 'Pending' :
          catalogError || syncError ? 'Unavailable' : sync === undefined ? 'Checking' : 'Pending',
        detail: disabled && !lastSuccess ? 'Authorization pending' : pending ? 'Catalogue refresh pending' :
          lastSuccess ? 'Connection based on cached sync history' : 'Awaiting first successful sync',
      }
    }
    if (store.marketplace === 'Amazon') {
      const enabled = sandbox ? amazonStatus?.sandboxReadsEnabled : amazonStatus?.liveReadsEnabled
      return {
        listings: amazonCount,
        stockUnits: amazonStock,
        lastSuccess: amazonSuccess ?? null,
        status: amazonSuccess ? 'Connected' : amazonError ? 'Unavailable' : amazonSuccess === undefined ? 'Checking' : 'Pending',
        detail: enabled === false ? 'Live reads disabled' : amazonSuccess ?
          'Connection based on cached sync history' : 'Awaiting first successful sync',
      }
    }
    const variants = products?.filter(product => product.marketplace === 'Trendyol UAE')
    const stock = variants?.filter(product => product.quantity !== null) ?? []
    const currentStockCount = stock.filter(currentTrendyolStock).length
    const lastSuccess = trendyol?.lastSuccessfulAt ?? variants?.[0]?.lastFetchedAt ?? null
    return {
      listings: lastSuccess ? variants?.length ?? null : null,
      stockUnits: stock.length ? stock.reduce((sum, product) => sum + (product.quantity ?? 0), 0) : null,
      stockCoverage: variants?.length && currentStockCount < variants.length ?
        `${currentStockCount} of ${variants.length} variants confirmed in latest sync` : undefined,
      lastSuccess,
      status: lastSuccess ? 'Connected' : trendyolError || catalogError ? 'Unavailable' :
        trendyol === undefined ? 'Checking' : 'Pending',
      detail: trendyol?.state === 'running' ? 'Catalogue refresh in progress' :
        trendyol?.state === 'failed' ? 'Latest refresh failed' : trendyol?.enabled === false ?
          'Production refresh disabled' : lastSuccess ? 'Based on the cached catalogue' : 'Awaiting first successful sync',
    }
  }

  const cards = stores.map(store => {
    const summary = metrics(store)
    return { store, summary, ...storeActivity(store.id, summary.listings, summary.lastSuccess,
      amazonStatus?.liveReadsEnabled, summary.status === 'Unconfigured') }
  }).sort(compareStoreActivity)

  return (
    <section className="dashboard-stores" aria-label="Store summaries">
      {cards.map(({ store, summary, priority }) => {
        const { listings, stockUnits, stockCoverage, lastSuccess, status, detail } = summary
        return (
          <article className="surface dashboard-store" data-brand={store.brand} data-active={priority === 0} key={store.id}>
            <div className="dashboard-store-heading">
              <h2>{store.name}</h2>
              <span className="status" data-status={status}><i aria-hidden="true" />{status}</span>
            </div>
            <dl className="dashboard-store-metrics">
              <div><dt>Products</dt><dd>{listings?.toLocaleString() ?? '—'}</dd></div>
              <div><dt>Stock units</dt><dd>{stockUnits?.toLocaleString() ?? '—'}</dd></div>
              <div className="dashboard-store-sync">
                <dt><Clock3 size={14} aria-hidden="true" />Last successful sync</dt>
                <dd>{lastSuccess ? <time dateTime={lastSuccess}>{formatDubaiDateTime(lastSuccess)}</time> : status === 'Checking' ? 'Checking...' : 'No sync recorded'}</dd>
              </div>
            </dl>
            <p>{detail}{stockCoverage && <><br />{stockCoverage}</>}</p>
            <a href={`#products?store=${store.id}`}>Open products <span className="sr-only">for {store.name}</span><ArrowRight size={17} aria-hidden="true" /></a>
          </article>
        )
      })}
      <p className="dashboard-stock-note">Stock units use confirmed active Noon warehouse quantities, cached Amazon seller-fulfilled and FBA fulfillable quantities, and cached Trendyol variant quantities where available. Times are in Dubai.</p>
    </section>
  )
}
