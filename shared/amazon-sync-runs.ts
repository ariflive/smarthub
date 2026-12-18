import { isPage, type Page } from './pagination.js'

export type AmazonSyncPhase = 'listings' | 'catalog' | 'fba'
export type AmazonSyncStatus = 'running' | 'completed' | 'partial' | 'failed'

export interface AmazonSyncError {
  phase: AmazonSyncPhase
  code: string
  detail: string
  statusCode: number | null
}

export interface AmazonSyncRun {
  id: string
  marketplace: 'Amazon UAE' | 'Amazon Sandbox'
  projectCode: string
  status: AmazonSyncStatus
  startedAt: string
  endedAt: string | null
  listingCount: number
  catalogCount: number
  listingDetailsCount: number
  fbaCount: number
  fbaSkippedCount: number
  errors: AmazonSyncError[]
}

export interface AmazonSyncRunsResponse extends Page<AmazonSyncRun> {
  source: 'sqlite-amazon-sync-runs'
}

function isSyncError(value: unknown): value is AmazonSyncError {
  if (!value || typeof value !== 'object') return false
  const error = value as Partial<AmazonSyncError>
  return (error.phase === 'listings' || error.phase === 'catalog' || error.phase === 'fba') &&
    typeof error.code === 'string' && typeof error.detail === 'string' &&
    (error.statusCode === null || (Number.isSafeInteger(error.statusCode) &&
      (error.statusCode as number) >= 100 && (error.statusCode as number) <= 599))
}

function isRun(value: unknown): value is AmazonSyncRun {
  if (!value || typeof value !== 'object') return false
  const run = value as Partial<AmazonSyncRun>
  return typeof run.id === 'string' && run.id.length > 0 && (run.marketplace === 'Amazon UAE' || run.marketplace === 'Amazon Sandbox') &&
    typeof run.projectCode === 'string' && run.projectCode.length > 0 &&
    (run.status === 'running' || run.status === 'completed' || run.status === 'partial' ||
      run.status === 'failed') &&
    typeof run.startedAt === 'string' && Number.isFinite(Date.parse(run.startedAt)) &&
    (run.endedAt === null || (typeof run.endedAt === 'string' && Number.isFinite(Date.parse(run.endedAt)))) &&
    [run.listingCount, run.catalogCount, run.listingDetailsCount, run.fbaCount, run.fbaSkippedCount]
      .every(count => Number.isSafeInteger(count) && (count as number) >= 0) &&
    Array.isArray(run.errors) && run.errors.every(isSyncError)
}

export function isAmazonSyncRunsResponse(value: unknown): value is AmazonSyncRunsResponse {
  return !!value && typeof value === 'object' && 'source' in value &&
    value.source === 'sqlite-amazon-sync-runs' && isPage(value) && value.items.every(isRun)
}
