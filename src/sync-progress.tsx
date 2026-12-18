import type { SyncProgressCounts } from '../shared/sync-progress'

type SyncState = 'running' | 'cooldown' | 'succeeded' | 'failed' | 'partial' | 'resume'

const labels: Record<SyncState, string> = {
  running: 'In progress', cooldown: 'Cooldown', succeeded: 'Succeeded',
  failed: 'Failed', partial: 'Partially completed', resume: 'Ready to resume',
}

export function SyncProgress({ brand, label, state, detail, counts }: {
  brand: 'noon' | 'amazon' | 'trendyol'
  label: string
  state: SyncState
  detail: string
  counts?: SyncProgressCounts
}) {
  const active = state === 'running' || state === 'cooldown'
  return (
    <div className="sync-progress" data-brand={brand} data-state={state}>
      <div className="sync-progress-label" role={state === 'failed' ? 'alert' : 'status'}>
        <strong>{labels[state]}</strong> <span>{detail}</span>
      </div>
      {(active || state === 'succeeded') && <progress aria-label={label}
        max={counts?.total ?? 1} value={counts?.processed ?? (state === 'succeeded' ? 1 : undefined)} />}
      {counts && <small>{counts.processed.toLocaleString()} of {counts.total.toLocaleString()}</small>}
    </div>
  )
}
