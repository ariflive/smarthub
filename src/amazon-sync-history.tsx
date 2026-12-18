import { Pagination, pageSize } from './pagination'
import { useEffect, useState } from 'react'
import { RefreshCw, AlertTriangle } from 'lucide-react'
import { loadAmazonStatus, loadAmazonSyncRuns, type AmazonStatusResponse } from '../shared/amazon-client'
import type { AmazonSyncRun } from '../shared/amazon-sync-runs'
import { formatDubaiDateTime } from '../shared/display-time'
import { SyncProgress } from './sync-progress'

type StatusState = { phase: 'loading' | 'error' } | { phase: 'ready'; status: AmazonStatusResponse }
type HistoryState = { phase: 'loading' | 'error' } | {
  phase: 'ready'; runs: AmazonSyncRun[]; total: number
}

export function AmazonSyncHistory({ envStatus, amazonStatus }: { envStatus: 'production' | 'sandbox' | 'unknown'; amazonStatus: AmazonStatusResponse | null }) {
  const [statusState, setStatusState] = useState<StatusState>({ phase: 'loading' })
  const [historyState, setHistoryState] = useState<HistoryState>({ phase: 'loading' })
  const [page, setPage] = useState(1)
  const [requestVersion, setRequestVersion] = useState(0)
  const [latestRun, setLatestRun] = useState<AmazonSyncRun | null>(null)

  const isSandbox = envStatus === 'sandbox'
  const marketplaceLabel = isSandbox ? 'Amazon Sandbox' : 'Amazon UAE'
  const readsEnabled = isSandbox ? amazonStatus?.sandboxReadsEnabled : amazonStatus?.liveReadsEnabled

  useEffect(() => {
    const controller = new AbortController()
    setStatusState({ phase: 'loading' })
    void loadAmazonStatus(AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]))
      .then(status => {
        if (!controller.signal.aborted) setStatusState({ phase: 'ready', status })
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatusState({ phase: 'error' })
      })
    return () => controller.abort()
  }, [requestVersion])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    setHistoryState({ phase: 'loading' })
    const params = new URLSearchParams({
      limit: String(pageSize), offset: String((page - 1) * pageSize),
    })
    const latestParams = new URLSearchParams({ limit: page === 1 ? String(pageSize) : '1' })
    const load = (query: URLSearchParams) => loadAmazonSyncRuns(query,
      AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]))
    async function readLatest(polling = false) {
      try {
        const data = await load(latestParams)
        if (controller.signal.aborted) return
        const latest = data.items[0] ?? null
        setLatestRun(latest)
        if (page === 1) setHistoryState({ phase: 'ready', runs: data.items, total: data.total })
        if (latest?.status !== 'running') return
      } catch {
        if (controller.signal.aborted) return
        if (!polling) {
          setLatestRun(null)
          if (page === 1) setHistoryState({ phase: 'error' })
          return
        }
      }
      timer = setTimeout(() => void readLatest(true), 3000)
    }
    void readLatest()
    if (page !== 1) {
      void load(params).then(data => {
        if (!controller.signal.aborted) setHistoryState({ phase: 'ready', runs: data.items, total: data.total })
      }).catch(() => {
        if (!controller.signal.aborted) setHistoryState({ phase: 'error' })
      })
    }
    return () => { controller.abort(); clearTimeout(timer) }
  }, [page, requestVersion])

  const runs = historyState.phase === 'ready' ? historyState.runs : []
  const total = historyState.phase === 'ready' ? historyState.total : 0
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const start = (page - 1) * pageSize
  const latestState = latestRun?.status === 'completed' ? 'succeeded' : latestRun?.status

  function reload() {
    setPage(1)
    setStatusState({ phase: 'loading' })
    setHistoryState({ phase: 'loading' })
    setRequestVersion(version => version + 1)
  }

  return (
    <section className="surface amazon-sync-history" aria-labelledby="amazon-sync-title">
      <div className="catalog-title">
        <h2 id="amazon-sync-title">{marketplaceLabel} read-only status</h2>
        <p>Cached synchronization history and sanitized errors. This view never starts a sync.</p>
        {isSandbox && (
          <div className="env-notice sandbox" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>AMAZON SANDBOX MODE</span>
            <small>Showing synthetic data from the isolated Sandbox database. Not real seller inventory.</small>
          </div>
        )}
      </div>
      <div className="amazon-sync-status" role="status">
        {statusState.phase === 'ready'
          ? readsEnabled
              ? 'Live reads are enabled in server configuration; this page does not trigger requests.'
              : `${marketplaceLabel} live reads are disabled. Cached ${marketplaceLabel} data remains viewable.`
          : statusState.phase === 'loading' ? `Checking ${marketplaceLabel} read status…` :
            `${marketplaceLabel} read status is unavailable.`}
      </div>
      <div className="filters flex flex-wrap">
        <button type="button" className="control cached-reload"
          disabled={historyState.phase === 'loading' || latestState === 'running'} onClick={reload}>
          <RefreshCw size={15} aria-hidden="true" /> Reload {marketplaceLabel} history
        </button>
      </div>
      {latestRun && latestState && <div className="amazon-sync-progress">
        <SyncProgress brand="amazon" label={`${marketplaceLabel} synchronization`} state={latestState}
          detail={latestState === 'running' ? 'Synchronizing Amazon data' :
            `${latestRun.listingCount.toLocaleString()} listings · ${latestRun.errors.length.toLocaleString()} errors`} />
      </div>}

      {historyState.phase === 'loading' ? (
        <p className="table-message" role="status">Loading {marketplaceLabel} sync history…</p>
      ) : historyState.phase === 'error' ? (
        <div className="table-message" role="alert">
          {marketplaceLabel} sync history could not be loaded.
          <button type="button" className="control" onClick={reload}>Retry</button>
        </div>
      ) : total === 0 ? (
        <p className="table-message" role="status">No {marketplaceLabel} sync history is cached yet.</p>
      ) : (
        <>
          <div className="overflow-x-auto cached-table">
            <table>
              <thead><tr>{['Status', 'Started', 'Completed', 'Listings', 'Catalog details',
                'Listing detail reads', 'FBA snapshots', 'Skipped FBA', 'Errors'].map(label =>
                <th scope="col" key={label}>{label}</th>)}</tr></thead>
              <tbody>{runs.map(run => <AmazonSyncRunRow key={run.id} run={run} />)}</tbody>
            </table>
          </div>
          <footer className="catalog-footer cached-pagination">
            <span aria-live="polite">Showing {start + 1}–{start + runs.length} of {total} {marketplaceLabel} sync runs</span>
            <Pagination label={`${marketplaceLabel} sync history pages`} page={page} count={pageCount} onChange={setPage} />
          </footer>
        </>
      )}
    </section>
  )
}

function AmazonSyncRunRow({ run }: { run: AmazonSyncRun }) {
  return (
    <tr>
      <th scope="row"><span className="status run-status" data-status={run.status}>{run.status}</span></th>
      <td><time dateTime={run.startedAt}>{formatDubaiDateTime(run.startedAt)}</time></td>
      <td>{run.endedAt ? <time dateTime={run.endedAt}>{formatDubaiDateTime(run.endedAt)}</time> : 'In progress'}</td>
      <td className="quantity">{run.listingCount}</td>
      <td className="quantity">{run.catalogCount}</td>
      <td className="quantity">{run.listingDetailsCount}</td>
      <td className="quantity">{run.fbaCount}</td>
      <td className="quantity">{run.fbaSkippedCount}</td>
      <td>{run.errors.length === 0 ? '—' :
        <details>
          <summary>{run.errors.length} {run.errors.length === 1 ? 'error' : 'errors'}</summary>
          <ul>{run.errors.map((error, index) =>
            <li key={`${error.phase}-${index}`}>
              {error.code.startsWith('listing_details_') ? 'listing details' : error.phase}:{' '}
              {error.detail}{error.statusCode ? ` (HTTP ${error.statusCode})` : ''}
            </li>)}
          </ul>
        </details>}</td>
    </tr>
  )
}
