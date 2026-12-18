import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { formatCooldown, formatDubaiDateTime } from '../shared/display-time'
import { isNoonCatalogRefreshStatus, noonCatalogueRefreshEndpoint, type NoonCatalogRefreshStage, type NoonCatalogRefreshStatus, type NoonCountry } from '../shared/noon'
import { SyncProgress } from './sync-progress'

const progress: Record<NoonCatalogRefreshStage, string> = {
  authenticating: 'Connecting to Noon…',
  creating: 'Requesting the Noon catalogue export…',
  waiting: 'Waiting for Noon to generate the report…',
  downloading: 'Downloading the report…',
  validating: 'Validating live listings…',
  saving: 'Saving the Noon catalogue…',
  images: 'Caching missing Noon images...',
  metadata: 'Enriching missing Noon product metadata…',
  stock: 'Synchronizing Noon warehouse stock…',
  pricing: 'Retrieving Noon selling prices…',
  cooldown: 'Waiting for the Noon cooldown…',
}

async function readStatus(response: Response) {
  if (!response.ok && response.status !== 409) throw new Error('Could not read refresh status')
  const data: unknown = await response.json()
  if (!isNoonCatalogRefreshStatus(data)) throw new Error('Invalid refresh status')
  return data
}

export function NoonCatalogueRefresh({ onUpdated, country = 'ae' }: {
  onUpdated: () => void
  country?: NoonCountry
}) {
  const endpoint = noonCatalogueRefreshEndpoint(country)
  const storeName = country === 'sa' ? 'Noon KSA' : 'Noon UAE'
  const actionLabel = country === 'sa' ? 'Noon KSA Catalogue Refresh' : 'Noon Catalogue Refresh'
  const [status, setStatus] = useState<NoonCatalogRefreshStatus | null>(null)
  const [starting, setStarting] = useState(false)
  const [connectionError, setConnectionError] = useState(false)
  const [checkVersion, setCheckVersion] = useState(0)
  const [clock, setClock] = useState(Date.now)
  const running = status?.state === 'running'
  const busy = starting || running
  const resume = status?.state === 'pending' || status?.state === 'timed-out' || status?.resumeAvailable
  const cooldownUntil = status?.cooldownUntil
  const secondsRemaining = cooldownUntil ? Math.max(0, Math.ceil((cooldownUntil - clock) / 1000)) : 0
  const coolingDown = secondsRemaining > 0

  useEffect(() => {
    if (!cooldownUntil) return
    setClock(Date.now())
    const timer = setInterval(() => {
      const now = Date.now()
      setClock(now)
      if (now >= cooldownUntil) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [cooldownUntil])

  useEffect(() => {
    const controller = new AbortController()
    void fetch(endpoint, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
      .then(async response => {
        if (response.status === 404) return
        const current = await readStatus(response)
        if (!controller.signal.aborted) {
          setStatus(current)
          setConnectionError(false)
          if (current.state === 'succeeded' || current.results) onUpdated()
        }
      })
      .catch(() => { if (!controller.signal.aborted) setConnectionError(true) })
    return () => controller.abort()
  }, [checkVersion, endpoint, onUpdated])

  useEffect(() => {
    if (!running) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const current = await readStatus(await fetch(endpoint, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        }))
        if (controller.signal.aborted) return
        setStatus(current.state === 'idle' ? {
          state: 'failed', message: 'The refresh was interrupted. Try refreshing again.',
          lastSuccessfulAt: current.lastSuccessfulAt,
        } : current)
        setConnectionError(false)
        if (current.state !== 'running' && (current.state === 'succeeded' || current.results)) onUpdated()
        if (current.state !== 'running') return
      } catch {
        if (controller.signal.aborted) return
        setConnectionError(true)
      }
      timer = setTimeout(() => void poll(), 1500)
    }
    timer = setTimeout(() => void poll(), 1000)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [endpoint, running, onUpdated])

  async function start() {
    setStarting(true)
    setConnectionError(false)
    try {
      const current = await readStatus(await fetch(endpoint, {
        method: 'POST', signal: AbortSignal.timeout(5000),
      }))
      setStatus(current)
    } catch {
      setConnectionError(true)
      setCheckVersion(version => version + 1)
    } finally {
      setStarting(false)
    }
  }

  if (!status && !connectionError) return null
  if (status?.enabled === false) return <p className="product-store-note" data-brand="noon">
    {storeName} catalogue refresh requires protected credentials and verified authorization.
  </p>
  const timestamps = [
    ['Catalogue', status?.lastSuccessfulAt], ['Metadata', status?.metadataAt],
    ['Warehouse stock', status?.stockAt], ['Full sync', status?.pipelineAt],
  ] as const
  const results = status?.results
  const productCount = results?.productCount ?? status?.catalogueProductCount

  return (
    <div className="noon-catalogue-refresh">
      <button type="button" className="control noon-refresh-button" aria-busy={busy}
        disabled={busy || coolingDown} onClick={() => {
          if (connectionError) setCheckVersion(version => version + 1)
          else void start()
        }}>
        <RefreshCw size={15} aria-hidden="true" />
        {connectionError && !running ? 'Check refresh status' :
          resume && !busy ? `Resume ${actionLabel}` : country === 'sa' ? 'Refresh Noon KSA Catalogue' : 'Refresh Noon Catalogue'}
      </button>
      <div className="noon-catalogue-status">
        <span>{storeName} · Last successful synchronization</span>
        <span>{timestamps.map(([label, value], index) => <span key={label}>
          {index > 0 ? ' · ' : ''}{label}: {value ?
            <time dateTime={value}>{formatDubaiDateTime(value)}</time> : '—'}
        </span>)}</span>
        {productCount != null && <span>
          {productCount.toLocaleString()} live listings
          {results?.priceConfirmed !== undefined && ` · Prices: ${results.priceConfirmed} confirmed, ${results.priceUnconfirmed} unconfirmed`}
          {results?.metadataEnriched !== undefined && ` · Metadata: ${results.metadataEnriched} enriched, ${results.metadataFailed} failed`}
          {results?.imagesSaved !== undefined && ` \u00b7 Images: ${results.imagesSaved} saved, ${results.imagesMissing} still missing`}
          {results?.stockConfirmed !== undefined && ` · Warehouse stock: ${results.stockConfirmed} confirmed, ${results.stockUnavailable} unavailable, ${results.stockFailed} failed or ambiguous`}
        </span>}
        {status?.warehouseStockEnabled === false && <span>Warehouse stock unavailable</span>}
        {connectionError && <span role="alert">Could not check Noon refresh status.</span>}
      </div>
      <div className="noon-sync-progress">
        {starting && <SyncProgress brand="noon" label={actionLabel} state="running" detail="Starting refresh…" />}
        {!starting && status?.state === 'running' && <SyncProgress brand="noon" label={progress[status.stage]}
          state={status.stage === 'cooldown' ? 'cooldown' : 'running'} detail={progress[status.stage]} counts={status.progress} />}
        {!starting && status?.state === 'succeeded' && <SyncProgress brand="noon" label={actionLabel}
          state="succeeded" detail={`Synchronized ${status.productCount.toLocaleString()} live ${storeName} listings.`} />}
        {!starting && (status?.state === 'failed' || status?.state === 'timed-out') &&
          <SyncProgress brand="noon" label={actionLabel} state="failed"
            detail={status.state === 'timed-out' ? `Timed out. ${status.message}` : status.message} />}
        {!busy && coolingDown && <SyncProgress brand="noon" label={actionLabel}
          state="cooldown" detail={resume ? 'Resume after the cooldown.' : 'The next refresh is available after the cooldown.'} />}
        {!busy && !coolingDown && resume && <SyncProgress brand="noon" label={actionLabel}
          state="resume" detail="Continue the saved Noon refresh." />}
        {coolingDown && <small className="sync-cooldown">{formatCooldown(secondsRemaining)} remaining</small>}
      </div>
    </div>
  )
}
