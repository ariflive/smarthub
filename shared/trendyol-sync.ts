import { isSyncProgressCounts, type SyncProgressCounts } from './sync-progress.js'

export const trendyolRefreshEndpoint = '/api/trendyol/uae/catalogue-refresh'

export type TrendyolSyncJob =
  | { state: 'idle' }
  | { state: 'running'; progress?: SyncProgressCounts }
  | { state: 'succeeded'; listingCount: number }
  | { state: 'failed'; message: string }

export type TrendyolSyncStatus = TrendyolSyncJob & {
  enabled: boolean
  lastSuccessfulAt: string | null
}

export function isTrendyolSyncStatus(value: unknown): value is TrendyolSyncStatus {
  if (!value || typeof value !== 'object') return false
  const status = value as Partial<TrendyolSyncStatus>
  if (typeof status.enabled !== 'boolean' || !(status.lastSuccessfulAt === null ||
    (typeof status.lastSuccessfulAt === 'string' && Number.isFinite(Date.parse(status.lastSuccessfulAt))))) return false
  switch (status.state) {
    case 'idle': return true
    case 'running': return status.progress === undefined || isSyncProgressCounts(status.progress)
    case 'succeeded': return typeof status.listingCount === 'number' &&
      Number.isSafeInteger(status.listingCount) && status.listingCount >= 0
    case 'failed': return typeof status.message === 'string'
    default: return false
  }
}

export async function readTrendyolSyncStatus(response: Response) {
  if (response.status === 404) return null
  if (!response.ok && response.status !== 409) throw new Error('Could not read Trendyol refresh status.')
  const data: unknown = await response.json()
  if (!isTrendyolSyncStatus(data)) throw new Error('Invalid Trendyol refresh status.')
  return data
}
