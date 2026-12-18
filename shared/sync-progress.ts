export interface SyncProgressCounts {
  processed: number
  total: number
}

export function isSyncProgressCounts(value: unknown): value is SyncProgressCounts {
  if (!value || typeof value !== 'object') return false
  const { processed, total } = value as Partial<SyncProgressCounts>
  return typeof processed === 'number' && Number.isSafeInteger(processed) && processed >= 0 &&
    typeof total === 'number' && Number.isSafeInteger(total) && total > 0 && processed <= total
}
