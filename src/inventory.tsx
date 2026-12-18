import { Pagination, pageSize } from './pagination'
import { useEffect, useState } from 'react'
import { ChevronDown, RefreshCw, Search, AlertTriangle } from 'lucide-react'
import { inventoryOutcomeText, inventoryQuantityText, type InventorySnapshot } from '../shared/inventory'
import type { InventoryRun } from '../shared/inventory-runs'
import { loadInventoryRuns, loadInventorySnapshots } from '../shared/inventory-client'
import { loadAmazonInventory } from '../shared/amazon-client'
import type { AmazonInventorySnapshot, AmazonStatusResponse } from '../shared/amazon'
import { formatDubaiDateTime } from '../shared/display-time'

type LoadState = { phase: 'loading' | 'error' } | { phase: 'ready'; snapshots: InventorySnapshot[]; total: number }
type AmazonLoadState = { phase: 'loading' | 'error' } | {
  phase: 'ready'; snapshots: AmazonInventorySnapshot[]; total: number
}
type RunLoadState = { phase: 'loading' | 'error' } | {
  phase: 'ready'; runs: InventoryRun[]; total: number
}

export function Inventory({ envStatus, amazonStatus }: { envStatus: 'production' | 'sandbox' | 'unknown'; amazonStatus: AmazonStatusResponse | null }) {
  const [state, setState] = useState<LoadState>({ phase: 'loading' })
  const [requestVersion, setRequestVersion] = useState(0)
  const [query, setQuery] = useState('')
  const [marketplace, setMarketplace] = useState('')
  const [page, setPage] = useState(1)

  const isSandbox = envStatus === 'sandbox'
  const amazonLabel = isSandbox ? 'Amazon Sandbox' : 'Amazon UAE'

  useEffect(() => {
    const controller = new AbortController()
    setState({ phase: 'loading' })
    async function load() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
        const params = new URLSearchParams({ limit: String(pageSize), offset: String((page - 1) * pageSize) })
        const search = query.trim()
        if (search) params.set('search', search)
        if (marketplace) params.set('marketplace', marketplace)
        const data = await loadInventorySnapshots(params, signal)
        if (!controller.signal.aborted) setState({
          phase: 'ready', snapshots: data.items, total: data.total,
        })
      } catch {
        if (!controller.signal.aborted) setState({ phase: 'error' })
      }
    }
    void load()
    return () => controller.abort()
  }, [requestVersion, page, query, marketplace])

  const snapshots = state.phase === 'ready' ? state.snapshots : []
  const total = state.phase === 'ready' ? state.total : 0
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const start = (page - 1) * pageSize
  const visible = snapshots

  function reload() {
    setPage(1)
    setState({ phase: 'loading' })
    setRequestVersion(version => version + 1)
  }

  return (
    <>
    <section className="surface catalog" aria-labelledby="inventory-title">
      <div className="catalog-title">
        <h2 id="inventory-title">Noon warehouse inventory history</h2>
        <p>Saved read-only snapshots by Partner SKU and warehouse. Times are shown in Dubai time.</p>
        {isSandbox && (
          <div className="env-notice sandbox" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>AMAZON SANDBOX MODE</span>
            <small>Showing synthetic data from the isolated Sandbox database. Not real seller inventory.</small>
          </div>
        )}
      </div>
      <div className="filters flex flex-wrap">
        <label className="control search">
          <Search size={17} aria-hidden="true" />
          <input aria-label="Search inventory by product, SKU, or warehouse"
            placeholder="Search by title, Partner SKU, warehouse, or fulfillment code…" value={query}
            onChange={event => { setQuery(event.target.value); setPage(1) }} />
        </label>
        <label className="control select">
          <select aria-label="Filter by marketplace" value={marketplace}
            onChange={event => { setMarketplace(event.target.value); setPage(1) }}>
            <option value="">All connected marketplaces</option>
            <option>Noon UAE</option>
            <option value={amazonLabel}>{amazonLabel} (separate snapshots below)</option>
            {!isSandbox && <option value="Trendyol">Trendyol UAE (stock in Products)</option>}
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </label>
        <button type="button" className="control cached-reload" disabled={state.phase === 'loading'} onClick={reload}>
          <RefreshCw size={15} aria-hidden="true" /> Reload inventory
        </button>
      </div>

      {marketplace === amazonLabel ? (
        <p className="table-message" role="status">{amazonLabel} listing and FBA snapshots are shown in the {amazonLabel} table below.</p>
      ) : marketplace === 'Trendyol' ? (
        <p className="table-message">See <a href="#products?store=trendyol-ae">Trendyol UAE products</a> for available variant stock.</p>
      ) : state.phase === 'loading' ? (
        <p className="table-message" role="status">Loading cached inventory…</p>
      ) : state.phase === 'error' ? (
        <div className="table-message" role="alert">
          Cached inventory could not be loaded.
          <button type="button" className="control" onClick={reload}>Retry</button>
        </div>
      ) : total === 0 ? (
        <p className="table-message" role="status">{snapshots.length === 0 ?
          query.trim() ? 'No inventory snapshots match your filters.' :
            'No saved Noon warehouse snapshots. Inventory is not checked automatically.' :
          'No inventory snapshots match your filters.'}</p>
      ) : (
        <>
          <div className="overflow-x-auto cached-table">
            <table>
              <thead><tr>{['Product', 'Partner SKU', 'Marketplace', 'Warehouse', 'Fulfillment',
                'Quantity', 'Result', 'Snapshot time'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
              <tbody>{visible.map(snapshot => (
                <tr key={snapshot.id}>
                  <th scope="row">{snapshot.title ?? 'Title unavailable'}</th>
                  <td className="sku">{snapshot.partnerSku}</td>
                  <td>{snapshot.marketplace}</td>
                  <td>{snapshot.warehouseName}<small className="cached-stock-time">{snapshot.warehouseCode}
                    {!snapshot.warehouseActive && ' · inactive'}</small></td>
                  <td>{snapshot.fulfillmentSystemCode}</td>
                  <td className="quantity">{snapshot.outcome === 'confirmed' ? inventoryQuantityText(snapshot) :
                    <span aria-label="Quantity unknown">{inventoryQuantityText(snapshot)}</span>}</td>
                  <td><span className="status" data-status={snapshot.outcome}>{inventoryOutcomeText(snapshot)}</span></td>
                  <td><time dateTime={snapshot.fetchedAt}>{formatDubaiDateTime(snapshot.fetchedAt)}</time>
                    {snapshot.stockUpdatedAt && <small className="cached-stock-time">Stock updated {formatDubaiDateTime(snapshot.stockUpdatedAt)}</small>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <footer className="catalog-footer cached-pagination">
            <span aria-live="polite">Showing {start + 1}–{start + visible.length} of {total} snapshots</span>
            <Pagination label="Inventory pages" page={page} count={pageCount} onChange={setPage} />
          </footer>
        </>
      )}
    </section>
    <AmazonInventoryHistory envStatus={envStatus} amazonStatus={amazonStatus} />
    <InventoryRunHistory />
    </>
  )
}

const amazonInventoryFields = [
  ['Total', 'totalQuantity'],
  ['Fulfillable', 'fulfillableQuantity'],
  ['Inbound working', 'inboundWorkingQuantity'],
  ['Inbound shipped', 'inboundShippedQuantity'],
  ['Inbound receiving', 'inboundReceivingQuantity'],
  ['Reserved', 'totalReservedQuantity'],
  ['Customer orders', 'pendingCustomerOrderQuantity'],
  ['Transshipment', 'pendingTransshipmentQuantity'],
  ['FC processing', 'fcProcessingQuantity'],
  ['Researching', 'totalResearchingQuantity'],
  ['Unfulfillable', 'totalUnfulfillableQuantity'],
  ['Customer damaged', 'customerDamagedQuantity'],
  ['Warehouse damaged', 'warehouseDamagedQuantity'],
  ['Distributor damaged', 'distributorDamagedQuantity'],
  ['Carrier damaged', 'carrierDamagedQuantity'],
  ['Defective', 'defectiveQuantity'],
  ['Expired', 'expiredQuantity'],
] as const

function AmazonInventoryQuantities({ snapshot }: { snapshot: AmazonInventorySnapshot }) {
  if (snapshot.source === 'listing') {
    return <span className="quantity">{snapshot.quantity ?? 'Unknown'}</span>
  }
  const values: Array<[string, number]> = []
  for (const [label, field] of amazonInventoryFields) {
    const value = snapshot[field]
    if (value !== null) values.push([label, value])
  }
  if (values.length === 0) return <span aria-label="No quantities returned">—</span>
  return (
    <details>
      <summary>{snapshot.totalQuantity ?? 'View'} FBA quantities</summary>
      <dl className="amazon-quantity-list">
        {values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
    </details>
  )
}

function AmazonInventoryHistory({ envStatus, amazonStatus }: { envStatus: 'production' | 'sandbox' | 'unknown'; amazonStatus: AmazonStatusResponse | null }) {
  const [state, setState] = useState<AmazonLoadState>({ phase: 'loading' })
  const [requestVersion, setRequestVersion] = useState(0)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const [page, setPage] = useState(1)

  const isSandbox = envStatus === 'sandbox'
  const amazonLabel = isSandbox ? 'Amazon Sandbox' : 'Amazon UAE'
  const sourceOptions = isSandbox
    ? [{ value: '', label: 'All Amazon Sandbox inventory sources' }, { value: 'listing', label: 'Seller listing availability' }, { value: 'fba', label: 'FBA inventory' }]
    : [{ value: '', label: 'All Amazon inventory sources' }, { value: 'listing', label: 'Seller listing availability' }, { value: 'fba', label: 'FBA inventory' }]

  useEffect(() => {
    const controller = new AbortController()
    setState({ phase: 'loading' })
    async function load() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
        const params = new URLSearchParams({
          limit: String(pageSize), offset: String((page - 1) * pageSize),
        })
        const search = query.trim()
        if (search) params.set('search', search)
        if (source) params.set('source', source)
        const data = await loadAmazonInventory(params, signal)
        if (!controller.signal.aborted) {
          setState({ phase: 'ready', snapshots: data.items, total: data.total })
        }
      } catch {
        if (!controller.signal.aborted) setState({ phase: 'error' })
      }
    }
    void load()
    return () => controller.abort()
  }, [page, query, requestVersion, source])

  const snapshots = state.phase === 'ready' ? state.snapshots : []
  const total = state.phase === 'ready' ? state.total : 0
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const start = (page - 1) * pageSize

  function reload() {
    setPage(1)
    setState({ phase: 'loading' })
    setRequestVersion(version => version + 1)
  }

  return (
    <section className="surface amazon-inventory-history" aria-labelledby="amazon-inventory-title">
      <div className="catalog-title">
        <h2 id="amazon-inventory-title">{amazonLabel} listing and FBA inventory</h2>
        <p>Separate cached listing availability and FBA snapshots. Times are shown in Dubai time.</p>
        {isSandbox && (
          <div className="env-notice sandbox" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>AMAZON SANDBOX MODE</span>
            <small>Showing synthetic data from the isolated Sandbox database. Not real seller inventory.</small>
          </div>
        )}
      </div>
      <div className="filters flex flex-wrap">
        <label className="control search">
          <Search size={17} aria-hidden="true" />
          <input aria-label={`Search ${amazonLabel} inventory by SKU, ASIN, product, or fulfillment`}
            placeholder={`Search by Seller SKU, ASIN, product, FNSKU, or channel…`}
            value={query} onChange={event => { setQuery(event.target.value); setPage(1) }} />
        </label>
        <label className="control select">
          <select aria-label={`Filter ${amazonLabel} inventory source`} value={source}
            onChange={event => { setSource(event.target.value); setPage(1) }}>
            {sourceOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </label>
        <button type="button" className="control cached-reload" disabled={state.phase === 'loading'} onClick={reload}>
          <RefreshCw size={15} aria-hidden="true" /> Reload {amazonLabel} inventory
        </button>
      </div>
      {state.phase === 'loading' ? (
        <p className="table-message" role="status">Loading cached {amazonLabel} inventory…</p>
      ) : state.phase === 'error' ? (
        <div className="table-message" role="alert">
          Cached {amazonLabel} inventory could not be loaded.
          <button type="button" className="control" onClick={reload}>Retry</button>
        </div>
      ) : total === 0 ? (
        <p className="table-message" role="status">No {amazonLabel} inventory snapshots match these filters.</p>
      ) : (
        <>
          <div className="overflow-x-auto cached-table">
            <table>
              <thead><tr>{['Product', 'Seller SKU', 'ASIN / FNSKU', 'Source',
                'Fulfillment channel', 'Quantities', 'Snapshot time'].map(label =>
                <th scope="col" key={label}>{label}</th>)}</tr></thead>
              <tbody>{snapshots.map(snapshot => (
                <tr key={snapshot.id}>
                  <th scope="row">{snapshot.productName ?? 'Product name unavailable'}</th>
                  <td className="sku">{snapshot.sellerSku}</td>
                  <td className="sku">{snapshot.asin ?? '—'}
                    {snapshot.fnSku && <small className="cached-stock-time">FNSKU {snapshot.fnSku}</small>}</td>
                  <td>{snapshot.source === 'fba' ? 'FBA' : 'Seller listing'}</td>
                  <td>{snapshot.fulfillmentChannelCode ?? '—'}</td>
                  <td><AmazonInventoryQuantities snapshot={snapshot} /></td>
                  <td><time dateTime={snapshot.fetchedAt}>{formatDubaiDateTime(snapshot.fetchedAt)}</time></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <footer className="catalog-footer cached-pagination">
            <span aria-live="polite">Showing {start + 1}–{start + snapshots.length} of {total} {amazonLabel} snapshots</span>
            <Pagination label={`${amazonLabel} inventory pages`} page={page} count={pageCount} onChange={setPage} />
          </footer>
        </>
      )}
    </section>
  )
}


function InventoryRunHistory() {
  const [state, setState] = useState<RunLoadState>({ phase: 'loading' })
  const [page, setPage] = useState(1)
  const [requestVersion, setRequestVersion] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setState({ phase: 'loading' })
    async function load() {
      try {
        const params = new URLSearchParams({
          limit: String(pageSize), offset: String((page - 1) * pageSize),
        })
        const data = await loadInventoryRuns(params,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]))
        if (!controller.signal.aborted) setState({ phase: 'ready', runs: data.items, total: data.total })
      } catch {
        if (!controller.signal.aborted) setState({ phase: 'error' })
      }
    }
    void load()
    return () => controller.abort()
  }, [page, requestVersion])

  const total = state.phase === 'ready' ? state.total : 0
  const runs = state.phase === 'ready' ? state.runs : []
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const start = (page - 1) * pageSize

  return (
    <section className="surface inventory-run-history" aria-labelledby="inventory-runs-title">
      <div className="catalog-title">
        <h2 id="inventory-runs-title">Inventory check runs</h2>
        <p>Read-only history of inventory checks. Times are shown in Dubai time.</p>
      </div>
      {state.phase === 'loading' ? (
        <p className="table-message" role="status">Loading inventory check history…</p>
      ) : state.phase === 'error' ? (
        <div className="table-message" role="alert">
          Inventory check history could not be loaded.
          <button type="button" className="control" onClick={() => {
            setState({ phase: 'loading' })
            setRequestVersion(version => version + 1)
          }}>Retry</button>
        </div>
      ) : total === 0 ? (
        <p className="table-message" role="status">No inventory checks have been run yet.</p>
      ) : (
        <>
          <div className="overflow-x-auto cached-table">
            <table>
              <thead><tr>{['Status', 'Started', 'Completed', 'SKUs checked', 'Confirmed',
                'Unavailable', 'Failed', 'Ambiguous'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
              <tbody>{runs.map(run => (
                <tr key={run.id}>
                  <th scope="row"><span className="status run-status" data-status={run.status}>{run.status}</span>
                    {run.status === 'failed' && <small className="cached-stock-time">{run.errorDetail}</small>}</th>
                  <td><time dateTime={run.startedAt}>{formatDubaiDateTime(run.startedAt)}</time></td>
                  <td>{run.endedAt ? <time dateTime={run.endedAt}>{formatDubaiDateTime(run.endedAt)}</time> : 'In progress'}</td>
                  <td className="quantity">{run.checkedSkuCount}</td>
                  <td className="quantity">{run.confirmedCount}</td>
                  <td className="quantity">{run.unavailableCount}</td>
                  <td className="quantity">{run.failedCount}</td>
                  <td className="quantity">{run.ambiguousCount}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <footer className="catalog-footer cached-pagination">
            <span aria-live="polite">Showing {start + 1}–{start + runs.length} of {total} runs</span>
            <Pagination label="Inventory run pages" page={page} count={pageCount} onChange={setPage} />
          </footer>
        </>
      )}
    </section>
  )
}
