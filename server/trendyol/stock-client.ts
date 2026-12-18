import { setTimeout as wait } from 'node:timers/promises'
import type { TrendyolStockUpdate } from '../../shared/stock-update.js'
import type { TrendyolCredentials } from './credentials.js'
import { readApprovedTrendyolPage, trendyolRequest } from './production-check.js'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function stockClient(credentials: TrendyolCredentials, target: TrendyolStockUpdate,
  extendCooldown: (until: number) => Promise<void>, request: typeof fetch, pause = wait) {
  const { barcode, quantity } = target
  const sellerId = credentials.sellerId
  const base = 'https://apigw.trendyol.com/integration'
  const query = new URLSearchParams({ barcode, size: '1', page: '0' })

  async function read() {
    const page = await readApprovedTrendyolPage(credentials, query, extendCooldown, request, true)
    if (!record(page) || page.page !== 0 || page.totalElements !== 1 ||
        !Array.isArray(page.content) || page.content.length !== 1) throw new Error('Ambiguous product')
    const product: unknown = page.content[0]
    if (!record(product) || product.contentId !== target.contentId || !Array.isArray(product.variants)) {
      throw new Error('Content identity changed')
    }
    const matches = product.variants.filter(row => record(row) && row.barcode === barcode)
    const row: unknown = matches[0]
    if (matches.length !== 1 || !record(row) || row.variantId !== target.listingId ||
        (row.supplierId !== sellerId && row.supplierId !== Number(sellerId)) || !record(row.stock) || typeof row.stock.quantity !== 'number' ||
        !Number.isSafeInteger(row.stock.quantity) || row.stock.quantity < 0) throw new Error('Unverified variant')
    const modified = row.stock.lastModifiedDate
    return {
      quantity: row.stock.quantity,
      modifiedAt: typeof modified === 'number' && Number.isSafeInteger(modified) && modified > 0 &&
        modified <= 8_640_000_000_000_000 ? new Date(modified).toISOString() : null,
    }
  }

  async function submit() {
    const result = await trendyolRequest(credentials,
      `${base}/inventory/sellers/${sellerId}/products/price-and-inventory`, extendCooldown, request, true,
      { barcode, quantity })
    if (!record(result) || typeof result.batchRequestId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,200}$/.test(result.batchRequestId)) throw new Error('Missing batch ID')
    return result.batchRequestId
  }

  async function verify(batchId: string) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await pause(1000 * (attempt + 1))
      const batch = await trendyolRequest(credentials,
        `${base}/product/sellers/${sellerId}/products/batch-requests/${batchId}`, extendCooldown, request, true)
      if (!record(batch) || batch.batchRequestId !== batchId) throw new Error('Batch mismatch')
      if (batch.status === 'IN_PROGRESS') continue
      // The documented inventory response can omit the outer status.
      if ((batch.status !== undefined && batch.status !== 'COMPLETED') ||
          batch.batchRequestType !== 'ProductInventoryUpdate' || batch.itemCount !== 1 ||
          !Array.isArray(batch.items) || batch.items.length !== 1) throw new Error('Invalid inventory batch')
      const item: unknown = batch.items[0]
      if (!record(item) || !record(item.requestItem) || item.requestItem.barcode !== barcode ||
          item.requestItem.quantity !== quantity) throw new Error('Batch item mismatch')
      if (item.status === 'IN_PROGRESS') continue
      if (item.status === 'FAILED') return false
      if (item.status !== 'SUCCESS' || batch.failedItemCount !== 0 ||
          !Array.isArray(item.failureReasons) || item.failureReasons.length) throw new Error('Unverified batch')
      return true
    }
    throw new Error('Batch still processing')
  }
  async function readBack() {
    let result = await read()
    for (let attempt = 1; result.quantity !== quantity && attempt <= 2; attempt++) {
      await pause(attempt * 1000)
      result = await read()
    }
    return result
  }
  return { read, submit, verify, readBack }
}
