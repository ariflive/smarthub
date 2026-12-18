import { isSyncProgressCounts, type SyncProgressCounts } from './sync-progress.js'

export type NoonCountry = 'ae' | 'sa'

export function noonCatalogueRefreshEndpoint(country: NoonCountry) {
  return `/api/noon/catalogue-refresh?country=${country}`
}

export interface NoonOffer {
  partnerSku: string
  noonSku: string
  title: string
  offerCode: string
  activeNetStock: number
  live: boolean
  checkedAt: string
}

export function isPartnerSku(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value === value.trim() && value !== '.' && value !== '..' &&
    !/[\x00-\x1f\x7f]/.test(value)
}

export const noonCatalogRefreshStages = [
  'authenticating', 'creating', 'waiting', 'downloading', 'validating', 'saving',
  'cooldown', 'pricing', 'metadata', 'images', 'stock',
] as const
export type NoonCatalogRefreshStage = typeof noonCatalogRefreshStages[number]
export type NoonCatalogRefreshJob =
  | { state: 'idle' }
  | { state: 'pending' }
  | { state: 'running'; stage: NoonCatalogRefreshStage; progress?: SyncProgressCounts }
  | { state: 'succeeded'; productCount: number }
  | { state: 'timed-out'; message: string }
  | { state: 'failed'; message: string }
export interface NoonProductionSyncResults {
  productCount: number
  priceConfirmed?: number
  priceUnconfirmed?: number
  metadataEnriched?: number
  metadataFailed?: number
  imagesSaved?: number
  imagesMissing?: number
  stockConfirmed?: number
  stockUnavailable?: number
  stockFailed?: number
}

export type NoonCatalogRefreshStatus = NoonCatalogRefreshJob & {
  lastSuccessfulAt: string | null
  catalogueProductCount?: number | null
  metadataAt?: string | null
  stockAt?: string | null
  pipelineAt?: string | null
  cooldownUntil?: number
  enabled?: boolean
  warehouseStockEnabled?: boolean
  resumeAvailable?: boolean
  results?: NoonProductionSyncResults
}

export function isNoonCatalogRefreshStatus(value: unknown): value is NoonCatalogRefreshStatus {
  if (!value || typeof value !== 'object') return false
  const status = value as Record<string, unknown>
  if (status.lastSuccessfulAt !== null && (typeof status.lastSuccessfulAt !== 'string' ||
      !Number.isFinite(Date.parse(status.lastSuccessfulAt)))) return false
  for (const field of ['metadataAt', 'stockAt', 'pipelineAt'] as const) {
    const timestamp = status[field]
    if (timestamp != null && (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp)))) return false
  }
  if (status.cooldownUntil !== undefined && (typeof status.cooldownUntil !== 'number' ||
      !Number.isSafeInteger(status.cooldownUntil) || status.cooldownUntil < 0)) return false
  if (status.resumeAvailable !== undefined && typeof status.resumeAvailable !== 'boolean') return false
  if (status.enabled !== undefined && typeof status.enabled !== 'boolean') return false
  if (status.warehouseStockEnabled !== undefined && typeof status.warehouseStockEnabled !== 'boolean') return false
  const catalogueCount = status.catalogueProductCount
  if (catalogueCount != null && (typeof catalogueCount !== 'number' ||
      !Number.isSafeInteger(catalogueCount) || catalogueCount < 0)) return false
  if (status.results !== undefined) {
    if (!status.results || typeof status.results !== 'object') return false
    const counts = status.results as Record<string, unknown>
    if (typeof counts.productCount !== 'number') return false
    for (const field of ['productCount', 'priceConfirmed', 'priceUnconfirmed', 'metadataEnriched', 'metadataFailed', 'imagesSaved', 'imagesMissing',
      'stockConfirmed', 'stockUnavailable', 'stockFailed']) {
      const count = counts[field]
      if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)) return false
    }
  }
  switch (status.state) {
    case 'idle':
    case 'pending': return true
    case 'running': return noonCatalogRefreshStages.some(stage => stage === status.stage) &&
      (status.progress === undefined || isSyncProgressCounts(status.progress))
    case 'succeeded': return typeof status.productCount === 'number' &&
      Number.isSafeInteger(status.productCount) && status.productCount >= 0
    case 'failed':
    case 'timed-out': return typeof status.message === 'string'
    default: return false
  }
}
