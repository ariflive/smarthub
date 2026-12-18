export const stockQuantityMaximum = 2_147_483_647 // Local ceiling compatible with Noon int32.
export const noonQuantityMaximum = stockQuantityMaximum

export interface NoonStockTarget {
  marketplace: 'Noon UAE'
  listingId: number
  sku: string
  warehouse: string
  checkedAt: string
}

export interface TrendyolStockTarget {
  marketplace: 'Trendyol UAE'
  listingId: number
  contentId: number
  barcode: string
  checkedAt: string
}

export type StockTarget = NoonStockTarget | TrendyolStockTarget

interface Confirmation {
  id: string
  quantity: number
  confirmed: true
}

export type StockUpdate = NoonStockTarget & Confirmation
export type TrendyolStockUpdate = TrendyolStockTarget & Confirmation

export function validQuantity(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 &&
    Number.isSafeInteger(maximum) && value <= maximum && value <= stockQuantityMaximum
}

function confirmed(value: unknown, maximum: number): value is Confirmation {
  if (!value || typeof value !== 'object') return false
  const data = value as Partial<Confirmation>
  return data.confirmed === true &&
    typeof data.id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(data.id) &&
    validQuantity(data.quantity, maximum)
}

export function isStockUpdate(value: unknown, maximum: number): value is StockUpdate {
  if (!confirmed(value, maximum)) return false
  const data = value as Partial<StockUpdate>
  return data.marketplace === 'Noon UAE' && Number.isSafeInteger(data.listingId) && typeof data.sku === 'string' && !!data.sku.trim() &&
    typeof data.warehouse === 'string' && !!data.warehouse.trim() && typeof data.checkedAt === 'string'
}

export function isTrendyolStockUpdate(value: unknown, maximum: number): value is TrendyolStockUpdate {
  if (!confirmed(value, maximum)) return false
  const data = value as Partial<TrendyolStockUpdate>
  return data.marketplace === 'Trendyol UAE' && typeof data.checkedAt === 'string' &&
    typeof data.listingId === 'number' && Number.isSafeInteger(data.listingId) && data.listingId > 0 &&
    typeof data.contentId === 'number' && Number.isSafeInteger(data.contentId) && data.contentId > 0 &&
    typeof data.barcode === 'string' && !!data.barcode && data.barcode === data.barcode.trim()
}
