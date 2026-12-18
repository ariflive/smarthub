import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { formatDubaiDateTime } from '../shared/display-time'
import { readTrendyolSyncStatus, trendyolRefreshEndpoint, type TrendyolSyncStatus } from '../shared/trendyol-sync'
import { SyncProgress } from './sync-progress'

const label = 'Trendyol UAE catalogue refresh'

export function TrendyolRefresh({ onUpdated }: { onUpdated: () => void }) {
  const [status, setStatus] = useState<TrendyolSyncStatus | null>()
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState(false)
  const postInFlight = useRef(false)
  const lastSuccess = useRef<string | null | undefined>(undefined)
  const running = status?.state === 'running'
  const busy = starting || running

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const controller = new AbortController()
    async function poll() {
      try {
        const response = await fetch(trendyolRefreshEndpoint, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        })
        const current = await readTrendyolSyncStatus(response)
        if (controller.signal.aborted) return
        if (!postInFlight.current) {
          setStatus(current)
          setError(false)
          if (current?.lastSuccessfulAt && lastSuccess.current !== undefined &&
            current.lastSuccessfulAt !== lastSuccess.current) onUpdated()
          lastSuccess.current = current?.lastSuccessfulAt ?? null
        }
        if (!current) return
      } catch {
        if (controller.signal.aborted) return
        setError(true)
      }
      timer = setTimeout(() => void poll(), 1500)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [onUpdated])

  async function start() {
    if (postInFlight.current) return
    postInFlight.current = true
    setStarting(true)
    setError(false)
    try {
      const response = await fetch(trendyolRefreshEndpoint, { method: 'POST', signal: AbortSignal.timeout(5000) })
      setStatus(await readTrendyolSyncStatus(response))
    } catch {
      setError(true)
    } finally {
      postInFlight.current = false
      setStarting(false)
    }
  }

  if (status === null) return null
  const synchronizedAt = status?.lastSuccessfulAt
  return (
    <div className="noon-catalogue-refresh">
      <button type="button" className="control noon-refresh-button" data-brand="trendyol" aria-busy={busy}
        disabled={busy || error || !status?.enabled} onClick={() => void start()}>
        <RefreshCw size={15} aria-hidden="true" /> Refresh Trendyol UAE
      </button>
      <div className="noon-catalogue-status">
        <span>Trendyol UAE · Last successful synchronization</span>
        <span>{synchronizedAt ?
          <time dateTime={synchronizedAt}>{formatDubaiDateTime(synchronizedAt)}</time> : '—'}</span>
        {status?.enabled === false && <span>Production refresh is disabled.</span>}
        {error && <span role="alert">Could not check Trendyol refresh status. Rechecking automatically.</span>}
      </div>
      <div className="noon-sync-progress">
        {busy && <SyncProgress brand="trendyol" label={label} state="running"
          detail={running ? 'Retrieving approved products and variant stock…' : 'Starting refresh…'}
          counts={status?.state === 'running' ? status.progress : undefined} />}
        {!busy && status?.state === 'succeeded' && <SyncProgress brand="trendyol" label={label} state="succeeded"
          detail={`Synchronized ${status.listingCount.toLocaleString()} approved variants.`} />}
        {!busy && status?.state === 'failed' && <SyncProgress brand="trendyol" label={label} state="failed"
          detail={status.message} />}
      </div>
    </div>
  )
}
