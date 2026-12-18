import type { NoonStockPair } from './inventory.js'

export interface StockValidationFailure {
  field: string
  expectedType: string
  actualJsonType: string
  count: number
}

export interface StockTimestampStructure {
  actualJsonType: string
  count: number
  properties?: { name: string; actualJsonType: string }[]
}

export interface StockResponseDiagnostics {
  requestedPairs: number
  responseItems: number
  validItems: number
  apiErrorItems: number
  unmatchedItems: number
  duplicateItems: number
  missingPairs: number
  validationFailures: StockValidationFailure[]
  stockUpdatedAtStructures: StockTimestampStructure[]
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function jsonType(value: unknown, present: boolean) {
  if (!present) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function pairKey(partnerSku: string, warehouseCode: string) {
  return `${partnerSku}\u0000${warehouseCode}`
}

export function diagnoseStockResponse(data: unknown, requested: readonly NoonStockPair[]): StockResponseDiagnostics {
  const failures = new Map<string, StockValidationFailure>()
  const timestampStructures = new Map<string, StockTimestampStructure>()
  function failure(field: string, expectedType: string, value: unknown, present: boolean) {
    const actualJsonType = jsonType(value, present)
    const key = `${field}\u0000${expectedType}\u0000${actualJsonType}`
    const previous = failures.get(key)
    if (previous) previous.count++
    else failures.set(key, { field, expectedType, actualJsonType, count: 1 })
  }

  const report: StockResponseDiagnostics = {
    requestedPairs: requested.length, responseItems: 0, validItems: 0, apiErrorItems: 0,
    unmatchedItems: 0, duplicateItems: 0, missingPairs: 0, validationFailures: [], stockUpdatedAtStructures: [],
  }
  if (!object(data)) {
    failure('response', 'object', data, true)
    report.validationFailures = [...failures.values()]
    report.stockUpdatedAtStructures = [...timestampStructures.values()]
    return report
  }
  if (!Array.isArray(data.items)) {
    failure('items', 'array', data.items, 'items' in data)
    report.validationFailures = [...failures.values()]
    report.stockUpdatedAtStructures = [...timestampStructures.values()]
    return report
  }

  report.responseItems = data.items.length
  const expected = new Set(requested.map(pair => pairKey(pair.partnerSku, pair.warehouseCode)))
  const observed = new Map<string, number>()
  for (const item of data.items) {
    if (!object(item)) {
      failure('items[]', 'object', item, true)
      continue
    }
    const hasSku = 'partner_sku' in item
    const hasWarehouse = 'warehouse_code' in item
    if (typeof item.partner_sku !== 'string') failure('partner_sku', 'string', item.partner_sku, hasSku)
    if (typeof item.warehouse_code !== 'string') failure('warehouse_code', 'string', item.warehouse_code, hasWarehouse)
    if (typeof item.partner_sku !== 'string' || typeof item.warehouse_code !== 'string') continue

    const key = pairKey(item.partner_sku, item.warehouse_code)
    if (!expected.has(key)) {
      report.unmatchedItems++
      continue
    }
    observed.set(key, (observed.get(key) ?? 0) + 1)

    const hasTimestamp = 'stock_updated_at' in item
    const timestamp = item.stock_updated_at
    const timestampType = jsonType(timestamp, hasTimestamp)
    const propertyTypes = object(timestamp)
      ? Object.keys(timestamp).sort().map(name => ({ name, actualJsonType: jsonType(timestamp[name], true) }))
      : undefined
    const structureKey = `${timestampType}\u0000${JSON.stringify(propertyTypes ?? null)}`
    const previousStructure = timestampStructures.get(structureKey)
    if (previousStructure) previousStructure.count++
    else timestampStructures.set(structureKey, { actualJsonType: timestampType, count: 1,
      ...(propertyTypes ? { properties: propertyTypes } : {}) })

    if (!object(item.status)) {
      failure('status', 'object', item.status, 'status' in item)
      continue
    }
    if (typeof item.status.status_code !== 'string') {
      failure('status.status_code', 'string', item.status.status_code, 'status_code' in item.status)
      continue
    }
    if (item.status.status_code !== 'OK') {
      report.apiErrorItems++
      continue
    }

    const hasQuantity = 'qty' in item
    let valid = true
    if (typeof item.qty !== 'number' || !Number.isInteger(item.qty) || item.qty < 0 || item.qty > 2_147_483_647) {
      failure('qty', 'nonnegative int32 number', item.qty, hasQuantity)
      valid = false
    }

    if ('processing_time' in item && item.processing_time !== null && typeof item.processing_time !== 'string') {
      failure('processing_time', 'string or null', item.processing_time, true)
      valid = false
    }
    if ('stock_updated_at' in item && item.stock_updated_at !== null &&
      (typeof item.stock_updated_at !== 'string' || !Number.isFinite(Date.parse(item.stock_updated_at)))) {
      failure('stock_updated_at', 'date-time string or null', item.stock_updated_at, true)
      valid = false
    }
    if (valid) report.validItems++
  }

  for (const key of expected) {
    const count = observed.get(key) ?? 0
    if (count === 0) report.missingPairs++
    if (count > 1) report.duplicateItems += count - 1
  }
  report.validationFailures = [...failures.values()].sort((left, right) => left.field.localeCompare(right.field) ||
    left.actualJsonType.localeCompare(right.actualJsonType))
  report.stockUpdatedAtStructures = [...timestampStructures.values()].sort((left, right) =>
    left.actualJsonType.localeCompare(right.actualJsonType) ||
    JSON.stringify(left.properties ?? []).localeCompare(JSON.stringify(right.properties ?? [])))
  return report
}
