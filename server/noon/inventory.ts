import type { SyncProgressCounts } from '../../shared/sync-progress.js'
import type { NoonCountry } from '../../shared/noon.js'
import { authorizedKsaWarehouses } from './credentials.js'
import { noonKsaProject } from './scope.js'

export interface NoonWarehouse {
  warehouseCode: string
  displayName: string
  fulfillmentSystemCode: string
  active: boolean
}
export interface NoonStockPair {
  partnerSku: string
  warehouseCode: string
}

export interface NoonStockResult extends NoonStockPair {
  quantity: number | null
  stockUpdatedAt: string | null
  processingTime: string | null
  outcome: 'confirmed' | 'unavailable' | 'failed' | 'ambiguous'
  statusCode: string | null
}

export interface NoonInventoryRepository {
  countNoonInventoryListings(project: string, productionOnly?: boolean, country?: NoonCountry): number
  listNoonInventoryTargets(project: string, limit: number, productionOnly?: boolean, country?: NoonCountry): { partnerSku: string }[]
  reserveNoonSample(project: string, now: number, duration?: number): boolean
  updateNoonReservation(project: string, expectedUntil: number, nextUntil: number, now: number): boolean
  deferNoonSample(project: string, nextRunAt: number): void
  startNoonInventoryRun(project: string, checkedSkuCount: number, startedAt: string, country?: NoonCountry): string
  completeNoonInventoryRun(runId: string, endedAt: string, counts: {
    confirmed: number; unavailable: number; failed: number; ambiguous: number
  }): void
  failNoonInventoryRun(runId: string, endedAt: string, errorCode: string, errorDetail: string): void
  recoverInterruptedNoonInventoryRuns(project: string, activeRunId: string, endedAt: string, country?: NoonCountry): void
  saveNoonInventorySnapshot(project: string, warehouses: readonly NoonWarehouse[],
    results: readonly NoonStockResult[], fetchedAt: string, runId?: string | null): void
  saveNoonInventoryBatch(project: string, warehouses: readonly NoonWarehouse[],
    results: readonly NoonStockResult[], fetchedAt: string, runId: string, productionOnly?: boolean, country?: NoonCountry): void
}

export interface NoonInventorySession {
  readWarehouses(pause?: (milliseconds: number) => Promise<unknown>): Promise<NoonWarehouse[]>
  readStock(pairs: readonly NoonStockPair[], allowInvalidOptionalMetadata?: boolean): Promise<NoonStockResult[]>
}

export class NoonInventoryError extends Error {}

export const maxNoonStockPairsPerBatch = 100

export function batchNoonStockPairs(pairs: readonly NoonStockPair[], batchSize = maxNoonStockPairsPerBatch) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new NoonInventoryError('The local stock batch size must be a positive integer.')
  }
  const batches: NoonStockPair[][] = []
  for (let offset = 0; offset < pairs.length; offset += batchSize) {
    batches.push(pairs.slice(offset, offset + batchSize))
  }
  return batches
}

function sanitizedInventoryError(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { code: 'upstream_timeout', detail: 'The inventory read timed out.' }
  }
  if (error instanceof SyntaxError) {
    return { code: 'invalid_response', detail: 'The inventory service returned an invalid response.' }
  }
  if (error && typeof error === 'object' && 'upstreamStatus' in error &&
    typeof error.upstreamStatus === 'number' && Number.isSafeInteger(error.upstreamStatus)) {
    return { code: 'upstream_http_error', detail: `The inventory service returned HTTP ${error.upstreamStatus}.` }
  }
  return { code: 'inventory_check_failed', detail: 'The inventory check could not be completed.' }
}

const RFC3339_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i

function normalizeStockUpdatedAt(value: unknown): { valid: boolean; value: string | null } {
  if (value === undefined || value === null) return { valid: true, value: null }
  if (typeof value !== 'string' || !RFC3339_DATE_TIME.test(value)) return { valid: false, value: null }
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) return { valid: false, value: null }
  return { valid: true, value: new Date(milliseconds).toISOString() }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseWarehousePage(data: unknown) {
  if (!object(data) || !('next_token' in data) ||
    (data.next_token !== null && typeof data.next_token !== 'string') ||
    !Array.isArray(data.warehouses) || !data.warehouses.every(warehouse => object(warehouse) &&
      typeof warehouse.warehouse_code === 'string' && warehouse.warehouse_code.length > 0 &&
      typeof warehouse.display_name === 'string' && typeof warehouse.fulfillment_system_code === 'string' &&
      typeof warehouse.is_active === 'boolean')) {
    throw new NoonInventoryError('Noon returned invalid warehouse data.')
  }
  return {
    nextToken: data.next_token ?? '',
    warehouses: data.warehouses.map(warehouse => ({
      warehouseCode: warehouse.warehouse_code as string,
      displayName: warehouse.display_name as string,
      fulfillmentSystemCode: warehouse.fulfillment_system_code as string,
      active: warehouse.is_active as boolean,
    })),
  }
}

export function parseStockResponse(
  data: unknown, requested: readonly NoonStockPair[], allowInvalidOptionalMetadata = false,
): NoonStockResult[] {
  if (!object(data) || !Array.isArray(data.items) || !data.items.every(item => object(item) &&
    typeof item.partner_sku === 'string' && typeof item.warehouse_code === 'string' && object(item.status) &&
    typeof item.status.status_code === 'string')) {
    throw new NoonInventoryError('Noon returned invalid stock data.')
  }

  const expected = new Set(requested.map(({ partnerSku, warehouseCode }) => `${partnerSku}\u0000${warehouseCode}`))
  const grouped = new Map<string, Record<string, unknown>[]>()
  for (const item of data.items) {
    const row = item as Record<string, unknown>
    const key = `${row.partner_sku as string}\u0000${row.warehouse_code as string}`
    if (!expected.has(key)) continue
    grouped.set(key, [...(grouped.get(key) ?? []), row])
  }

  return requested.map(pair => {
    const key = `${pair.partnerSku}\u0000${pair.warehouseCode}`
    const matches = grouped.get(key) ?? []
    if (matches.length !== 1) {
      return { ...pair, quantity: null, stockUpdatedAt: null, processingTime: null,
        outcome: matches.length ? 'ambiguous' as const : 'unavailable' as const, statusCode: null }
    }
    const [row] = matches
    const status = row.status as Record<string, unknown>
    const statusCode = status.status_code as string
    if (statusCode !== 'OK') {
      return { ...pair, quantity: null, stockUpdatedAt: null, processingTime: null,
        outcome: 'failed' as const, statusCode }
    }
    const quantity = row.qty
    const stockUpdatedAt = normalizeStockUpdatedAt(row.stock_updated_at)
    const processingTime = typeof row.processing_time === 'string' ? row.processing_time : null
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 0 ||
      (!allowInvalidOptionalMetadata && (!stockUpdatedAt.valid || (row.processing_time != null && processingTime === null)))) {
      return { ...pair, quantity: null, stockUpdatedAt: null, processingTime: null,
        outcome: 'failed' as const, statusCode: 'INVALID_RESPONSE' }
    }
    return { ...pair, quantity, stockUpdatedAt: stockUpdatedAt.value,
      processingTime, outcome: 'confirmed' as const, statusCode }
  })
}

function retryAfter(error: unknown) {
  return !!error && typeof error === 'object' && 'retryAfterSeconds' in error &&
    typeof error.retryAfterSeconds === 'number' ? error.retryAfterSeconds : undefined
}

export async function retrieveNoonInventory(
  repository: NoonInventoryRepository,
  project: string,
  openSession: () => Promise<NoonInventorySession>,
  pause: (milliseconds: number) => Promise<unknown>,
  now = Date.now,
  { productionOnly = false, limit = 5, onProgress, country = 'ae', warehouseCodes }: {
    productionOnly?: boolean; limit?: number; onProgress?: (counts: SyncProgressCounts) => void
    country?: NoonCountry; warehouseCodes?: ReadonlySet<string>
  } = {},
) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new NoonInventoryError('The inventory listing limit must be a positive integer.')
  }
  if (country === 'sa' && !warehouseCodes?.size) throw new NoonInventoryError('KSA warehouse authorization is required.')
  const total = repository.countNoonInventoryListings(project, productionOnly, country)
  let targets = repository.listNoonInventoryTargets(project, limit, productionOnly, country)
  const summary = { total, testedListings: targets.length, warehouses: 0, pairs: 0,
    confirmed: 0, unavailable: 0, failed: 0, ambiguous: 0, quantities: [] as {
      partnerSku: string; warehouseCode: string; fulfillmentSystemCode: string; quantity: number | null;
      outcome: NoonStockResult['outcome']; statusCode: string | null;
    }[] }
  const startedAt = now()
  const runId = repository.startNoonInventoryRun(project, 0, new Date(startedAt).toISOString(), country)
  const leaseMs = 15 * 60_000
  let leaseUntil: number | null = null
  let cooldownUntil = 0
  try {
    if (!targets.length) {
      repository.completeNoonInventoryRun(runId, new Date(now()).toISOString(), {
        confirmed: 0, unavailable: 0, failed: 0, ambiguous: 0,
      })
      return summary
    }
    if (!repository.reserveNoonSample(project, startedAt, leaseMs)) {
      throw new NoonInventoryError('A recent Noon run or cooldown is active for this project.')
    }
    leaseUntil = startedAt + leaseMs
    repository.recoverInterruptedNoonInventoryRuns(project, runId, new Date(startedAt).toISOString(), country)
    if (productionOnly) {
      targets = repository.listNoonInventoryTargets(project, limit, true, country)
      summary.total = repository.countNoonInventoryListings(project, true, country)
      summary.testedListings = targets.length
      if (!targets.length) {
        repository.completeNoonInventoryRun(runId, new Date(now()).toISOString(), summary)
        return summary
      }
    }
    const renewReservation = () => {
      const renewedAt = now()
      const nextLeaseUntil = renewedAt + leaseMs
      if (!repository.updateNoonReservation(project, leaseUntil!, nextLeaseUntil, renewedAt)) {
        throw new NoonInventoryError('The inventory check reservation expired. Rerun to continue.')
      }
      leaseUntil = nextLeaseUntil
    }
    const session = await openSession()
    const warehouseRows = await session.readWarehouses(async milliseconds => {
      await pause(milliseconds)
      renewReservation()
    })
    const ksaWarehouses = country === 'ae' && project === noonKsaProject() ? authorizedKsaWarehouses() : undefined
    const warehouses = [...new Map(warehouseRows.map(warehouse => [warehouse.warehouseCode, warehouse])).values()]
      .filter(({ warehouseCode }) => !ksaWarehouses?.has(warehouseCode) &&
        (!warehouseCodes || warehouseCodes.has(warehouseCode)))
    if (warehouseCodes && warehouses.length !== warehouseCodes.size) {
      throw new NoonInventoryError('Noon did not return all authorized warehouses for this project.')
    }
    summary.warehouses = warehouses.length
    if (!warehouses.length) {
      repository.completeNoonInventoryRun(runId, new Date(now()).toISOString(), {
        confirmed: 0, unavailable: 0, failed: 0, ambiguous: 0,
      })
      return summary
    }

    const pairs = targets.flatMap(({ partnerSku }) => warehouses.map(warehouse => ({
      partnerSku, warehouseCode: warehouse.warehouseCode,
    })))
    summary.pairs = pairs.length
    const reportProgress = () => onProgress?.({ processed: summary.quantities.length, total: pairs.length })
    reportProgress()
    const batches = batchNoonStockPairs(pairs)
    for (const batch of batches) {
      renewReservation()
      await pause(1000)
      let results: NoonStockResult[]
      try {
        results = await session.readStock(batch, productionOnly)
      } catch (error) {
        results = batch.map(pair => ({ ...pair, quantity: null, stockUpdatedAt: null,
          processingTime: null, outcome: 'failed', statusCode: null }))
        repository.saveNoonInventoryBatch(project, warehouses, results, new Date(now()).toISOString(), runId, productionOnly, country)
        recordResults(results, warehouses, summary)
        throw error
      }
      repository.saveNoonInventoryBatch(project, warehouses, results, new Date(now()).toISOString(), runId, productionOnly, country)
      recordResults(results, warehouses, summary)
      reportProgress()
    }
    repository.completeNoonInventoryRun(runId, new Date(now()).toISOString(), {
      confirmed: summary.confirmed, unavailable: summary.unavailable,
      failed: summary.failed, ambiguous: summary.ambiguous,
    })
    return summary
  } catch (error) {
    const sanitized = sanitizedInventoryError(error)
    repository.failNoonInventoryRun(runId, new Date(now()).toISOString(), sanitized.code, sanitized.detail)
    const delay = retryAfter(error)
    if (delay !== undefined) {
      const until = now() + delay * 1000
      if (Number.isSafeInteger(until)) cooldownUntil = until
    }
    throw error
  } finally {
    if (leaseUntil !== null) {
      const finishedAt = now()
      repository.updateNoonReservation(project, leaseUntil, Math.max(finishedAt + 60_000, cooldownUntil), finishedAt)
    }
  }
}

function recordResults(results: readonly NoonStockResult[], warehouses: readonly NoonWarehouse[],
  summary: { confirmed: number; unavailable: number; failed: number; ambiguous: number; quantities: {
    partnerSku: string; warehouseCode: string; fulfillmentSystemCode: string; quantity: number | null;
    outcome: NoonStockResult['outcome']; statusCode: string | null;
  }[] }) {
  const warehouseByCode = new Map(warehouses.map(warehouse => [warehouse.warehouseCode, warehouse]))
  for (const result of results) {
    summary[result.outcome]++
    const warehouse = warehouseByCode.get(result.warehouseCode)
    summary.quantities.push({ partnerSku: result.partnerSku, warehouseCode: result.warehouseCode,
      fulfillmentSystemCode: warehouse?.fulfillmentSystemCode ?? 'unknown', quantity: result.quantity,
      outcome: result.outcome, statusCode: result.statusCode })
  }
}
