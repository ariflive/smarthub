import { isPage, type Page } from './pagination.js'

export type InventoryOutcome = 'confirmed' | 'unavailable' | 'failed' | 'ambiguous'

export interface InventorySnapshot {
  id: number
  marketplace: 'Noon UAE'
  projectCode: string
  partnerSku: string
  pskuCode: string | null
  title: string | null
  warehouseCode: string
  warehouseName: string
  fulfillmentSystemCode: string
  warehouseActive: boolean
  quantity: number | null
  outcome: InventoryOutcome
  fetchedAt: string
  stockUpdatedAt: string | null
}

export interface InventorySnapshotsResponse extends Page<InventorySnapshot> {
  source: 'sqlite-inventory'
}

export function inventoryQuantityText(snapshot: Pick<InventorySnapshot, 'outcome' | 'quantity'>) {
  return snapshot.outcome === 'confirmed' && snapshot.quantity !== null ? String(snapshot.quantity) : '—'
}

export function inventoryOutcomeText(snapshot: Pick<InventorySnapshot, 'outcome'>) {
  return snapshot.outcome
}

function isInventorySnapshot(value: unknown): value is InventorySnapshot {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<InventorySnapshot>
  const validOutcome = row.outcome === 'confirmed' || row.outcome === 'unavailable' ||
    row.outcome === 'failed' || row.outcome === 'ambiguous'
  const validQuantity = row.outcome === 'confirmed'
    ? typeof row.quantity === 'number' && Number.isSafeInteger(row.quantity) && row.quantity >= 0
    : row.quantity === null
  return Number.isSafeInteger(row.id) && row.id! > 0 && row.marketplace === 'Noon UAE' &&
    typeof row.projectCode === 'string' && typeof row.partnerSku === 'string' &&
    (row.pskuCode === null || typeof row.pskuCode === 'string') &&
    (row.title === null || typeof row.title === 'string') && typeof row.warehouseCode === 'string' &&
    typeof row.warehouseName === 'string' && typeof row.fulfillmentSystemCode === 'string' &&
    typeof row.warehouseActive === 'boolean' && validOutcome && validQuantity &&
    typeof row.fetchedAt === 'string' && Number.isFinite(Date.parse(row.fetchedAt)) &&
    (row.stockUpdatedAt === null || (typeof row.stockUpdatedAt === 'string' && Number.isFinite(Date.parse(row.stockUpdatedAt))))
}

export function isInventorySnapshotsResponse(value: unknown): value is InventorySnapshotsResponse {
  return !!value && typeof value === 'object' && 'source' in value && value.source === 'sqlite-inventory' &&
    isPage(value) && value.items.every(isInventorySnapshot)
}
