import type { DatabaseSync } from 'node:sqlite'
import { currentTrendyolStock, type TrendyolCachedProduct } from '../../shared/cached-products.js'
import { isTrendyolStockUpdate, stockQuantityMaximum, validQuantity, type TrendyolStockUpdate } from '../../shared/stock-update.js'
import { configuredSellerId } from './production-check.js'

export function stockMaximum(env = process.env) {
  const limit = env.SMARTHUB_TRENDYOL_UAE_WRITE_MAX ?? ''
  if (env.SMARTHUB_TRENDYOL_LIVE_READS !== 'true' || env.SMARTHUB_TRENDYOL_UAE_WRITES !== 'true' ||
      env.SMARTHUB_AMAZON_ENV === 'sandbox' || !configuredSellerId(env) || !/^\d+$/.test(limit) ||
      !validQuantity(Number(limit), stockQuantityMaximum)) return
  return Number(limit)
}

export function openTrendyolStockStore(db: DatabaseSync, maximum: number, sellerId: string) {
  const account = db.prepare('SELECT seller_id FROM trendyol_uae_sync WHERE id = 1')
  const scoped = () => account.get()?.seller_id === sellerId
  const select = db.prepare(`SELECT variant_id, content_id, stock_fetched_at, last_fetched_at, quantity
    FROM trendyol_uae_listings WHERE barcode = ? LIMIT 2`)
  const pending = db.prepare(`SELECT 1 FROM trendyol_uae_stock_operations
    WHERE barcode = ? AND state IN ('pending','submitted','accepted','uncertain')`)
  function previous(data: TrendyolStockUpdate) {
    if (!scoped()) return
    const rows = select.all(data.barcode)
    const row = rows[0]
    if (rows.length !== 1 || row.variant_id !== data.listingId || row.content_id !== data.contentId ||
        row.stock_fetched_at !== data.checkedAt || typeof row.last_fetched_at !== 'string' ||
        !(Date.parse(data.checkedAt) >= Date.parse(row.last_fetched_at)) || !validQuantity(row.quantity, 3)) return
    return row.quantity
  }
  function transition(id: string, from: string, to: string, batchId?: string) {
    const result = db.prepare(`UPDATE trendyol_uae_stock_operations SET state = ?, batch_id = coalesce(?,batch_id)
      WHERE id = ? AND state = ?`).run(to, batchId ?? null, id, from)
    if (!result.changes) throw new Error('Unexpected stock operation state')
  }
  return {
    maximum, sellerId,
    advertise(products: TrendyolCachedProduct[]) {
      if (!scoped()) return products
      const seen = new Set<string>()
      const duplicates = new Set<string>()
      for (const row of products) {
        if (seen.has(row.barcode)) duplicates.add(row.barcode)
        seen.add(row.barcode)
      }
      for (const row of products) {
        if (currentTrendyolStock(row) && validQuantity(row.quantity, 3) && !duplicates.has(row.barcode) &&
            !pending.get(row.barcode)) row.writeMaximum = maximum
      }
      return products
    },
    reserve(data: TrendyolStockUpdate) {
      if (!isTrendyolStockUpdate(data, maximum)) return
      const quantity = previous(data)
      if (quantity === undefined || quantity === data.quantity) return
      const result = db.prepare(`INSERT OR IGNORE INTO trendyol_uae_stock_operations
        (id,variant_id,content_id,barcode,checked_at,quantity,state) VALUES (?,?,?,?,?,?,'pending')`)
        .run(data.id, data.listingId, data.contentId, data.barcode, data.checkedAt, data.quantity)
      if (result.changes) return quantity
    },
    submitted(data: TrendyolStockUpdate, quantity: number) {
      if (previous(data) !== quantity) throw new Error('Stale stock')
      transition(data.id, 'pending', 'submitted')
    },
    accepted(id: string, batchId: string) { transition(id, 'submitted', 'accepted', batchId) },
    rejected(id: string) { transition(id, 'accepted', 'failed') },
    interrupt(id: string) {
      const row = db.prepare('SELECT state FROM trendyol_uae_stock_operations WHERE id = ?').get(id)
      if (row?.state === 'pending') transition(id, 'pending', 'failed')
      else if (row?.state === 'submitted' || row?.state === 'accepted') transition(id, row.state, 'uncertain')
      else if (row?.state === 'confirmed') return 'confirmed'
      return row?.state === 'pending' || row?.state === 'failed' ? 'failed' : 'uncertain'
    },
    confirm(data: TrendyolStockUpdate, verified: { quantity: number; modifiedAt: string | null }) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (verified.quantity !== data.quantity || previous(data) === undefined) throw new Error('Stock mismatch')
        const updated = db.prepare(`UPDATE trendyol_uae_listings SET quantity = ?, stock_fetched_at = ?, stock_modified_at = ?
          WHERE variant_id = ? AND content_id = ? AND barcode = ? AND stock_fetched_at = ?`)
          .run(verified.quantity, new Date().toISOString(), verified.modifiedAt, data.listingId,
            data.contentId, data.barcode, data.checkedAt)
        if (updated.changes !== 1) throw new Error('Variant changed')
        transition(data.id, 'accepted', 'confirmed')
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}
