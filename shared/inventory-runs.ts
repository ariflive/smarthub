import { isPage, type Page } from './pagination.js'

export type InventoryRunStatus = 'running' | 'completed' | 'failed'

export interface InventoryRun {
  id: string
  marketplace: 'Noon UAE'
  projectCode: string
  status: InventoryRunStatus
  startedAt: string
  endedAt: string | null
  checkedSkuCount: number
  confirmedCount: number
  unavailableCount: number
  failedCount: number
  ambiguousCount: number
  errorCode: string | null
  errorDetail: string | null
}

export interface InventoryRunsResponse extends Page<InventoryRun> {
  source: 'sqlite-inventory-runs'
}

function text(value: unknown): value is string {
  return typeof value === 'string'
}

function timestamp(value: unknown): value is string {
  return text(value) && Number.isFinite(Date.parse(value))
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function isInventoryRun(value: unknown): value is InventoryRun {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<InventoryRun>
  const status = row.status === 'running' || row.status === 'completed' || row.status === 'failed'
  const ended = row.status === 'running' ? row.endedAt === null : timestamp(row.endedAt)
  const errors = row.status === 'failed'
    ? text(row.errorCode) && text(row.errorDetail)
    : row.errorCode === null && row.errorDetail === null
  return text(row.id) && row.id.length > 0 && row.marketplace === 'Noon UAE' &&
    text(row.projectCode) && status && timestamp(row.startedAt) && ended &&
    count(row.checkedSkuCount) && count(row.confirmedCount) && count(row.unavailableCount) &&
    count(row.failedCount) && count(row.ambiguousCount) && errors
}

export function isInventoryRunsResponse(value: unknown): value is InventoryRunsResponse {
  return !!value && typeof value === 'object' && 'source' in value && value.source === 'sqlite-inventory-runs' &&
    isPage(value) && value.items.every(isInventoryRun)
}
