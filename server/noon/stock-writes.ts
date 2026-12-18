import express from 'express'
import type { DatabaseSync } from 'node:sqlite'
import { noonQuantityMaximum, isStockUpdate, validQuantity, type StockUpdate } from '../../shared/stock-update.js'
import type { NoonCachedProduct } from '../../shared/cached-products.js'
import type { openCatalogRepository } from '../catalog-repository.js'
import { isLatestNoonMember } from './catalog-membership.js'
import type { NoonStockResult } from './inventory.js'
import { loadNoonCredentials } from './credentials.js'
import { noonUaeScope } from './scope.js'
import { openNoonProductSession } from './client.js'

export function stockPolicy(env = process.env) {
  const project = env.SMARTHUB_NOON_UAE_WRITE_PROJECT
  const fulfillment = env.SMARTHUB_NOON_UAE_WRITE_FULFILLMENT
  const warehouses = env.SMARTHUB_NOON_UAE_WRITE_WAREHOUSES?.split(',').map(code => code.trim()).filter(Boolean)
  const limit = env.SMARTHUB_NOON_UAE_WRITE_MAX ?? ''
  const scope = noonUaeScope(env)
  if (env.SMARTHUB_NOON_UAE_WRITES !== 'true' || env.SMARTHUB_AMAZON_ENV === 'sandbox' ||
      !scope || project !== scope.project || fulfillment !== 'directship_v2' ||
      warehouses?.length !== 1 || warehouses[0] !== scope.warehouse ||
      !/^\d+$/.test(limit) || !validQuantity(Number(limit), noonQuantityMaximum)) return
  return { project, fulfillment, warehouses, warehouse: scope.warehouse, maximum: Number(limit) }
}

export function openStockWrites(db: DatabaseSync, policy = stockPolicy()) {
  if (!policy) return
  const { project, fulfillment, warehouses, warehouse, maximum } = policy
  const pending = db.prepare(`SELECT 1 FROM stock_operations WHERE project = ? AND sku = ? AND warehouse = ?
    AND state IN ('pending', 'submitted', 'uncertain')`)
  const member = db.prepare(`SELECT 1 FROM marketplace_listings WHERE rowid = ? AND marketplace = 'Noon'
    AND country = 'ae' AND project_code = ? AND partner_sku = ? AND ${isLatestNoonMember}`)
  const latest = db.prepare(`SELECT * FROM noon_inventory WHERE marketplace = 'Noon' AND country = 'ae'
    AND project_code = ? AND partner_sku = ? AND warehouse_code = ? ORDER BY fetched_at DESC, rowid DESC LIMIT 1`)
  function target(data: StockUpdate) {
    if (!isStockUpdate(data, maximum) || data.warehouse !== warehouse || !warehouses.includes(data.warehouse) ||
      !member.get(data.listingId, project, data.sku)) return
    const row = latest.get(project, data.sku, data.warehouse)
    if (row?.warehouse_active === 1 && row.fulfillment_system_code === fulfillment &&
      row.outcome === 'confirmed' && row.fetched_at === data.checkedAt && validQuantity(row.quantity, 3)) return row
  }
  return {
    project, maximum,
    advertise(products: NoonCachedProduct[]) {
      for (const product of products) {
        if (product.marketplace !== 'Noon UAE' || !product.productionConfirmedAt ||
          !member.get(product.id, project, product.partnerSku) ||
          pending.get(project, product.partnerSku, warehouse)) continue
        for (const row of product.warehouseStock ?? []) {
          if (row.warehouseCode === warehouse && row.selectedForUae === true && warehouses.includes(row.warehouseCode) &&
            row.fulfillmentSystemCode === fulfillment &&
            row.warehouseActive && row.outcome === 'confirmed' && validQuantity(row.quantity, 3)) row.writeMaximum = maximum
        }
      }
      return products
    },
    reserve(data: StockUpdate) {
      const row = target(data)
      if (!row) return
      const result = db.prepare(`INSERT OR IGNORE INTO stock_operations
        (id, project, sku, warehouse, checked_at, quantity, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')`)
        .run(data.id, project, data.sku, data.warehouse, data.checkedAt, data.quantity)
      if (result.changes) return row.quantity
    },
    transition(data: StockUpdate, result: 'submitted' | 'failed' | 'uncertain' | NoonStockResult) {
      const state = typeof result === 'string' ? result : 'confirmed'
      db.exec('BEGIN IMMEDIATE')
      try {
        if (state === 'submitted' && !target(data)) throw new Error('Stale stock')
        if (typeof result !== 'string') {
          const row = target(data)
          if (!row || result.outcome !== 'confirmed' || result.statusCode !== 'OK' ||
            result.partnerSku !== data.sku || result.warehouseCode !== data.warehouse ||
            result.quantity !== data.quantity) throw new Error('Stock could not be verified')
          db.prepare(`INSERT INTO noon_inventory (marketplace, project_code, country, partner_sku, warehouse_code,
            warehouse_name, fulfillment_system_code, warehouse_active, quantity, stock_updated_at, processing_time,
            fetched_at, outcome, status_code)
            VALUES ('Noon', ?, 'ae', ?, ?, ?, ?, 1, ?, ?, ?, ?, 'confirmed', 'OK')`)
            .run(project, data.sku, data.warehouse, row.warehouse_name, fulfillment, result.quantity,
              result.stockUpdatedAt, result.processingTime, new Date().toISOString())
        }
        const expected = state === 'submitted' ? 'pending' : 'submitted'
        const updated = db.prepare(`UPDATE stock_operations SET state = ? WHERE id = ?
          AND (state = ? OR (state = 'pending' AND ? = 'failed'))`).run(state, data.id, expected, state)
        if (!updated.changes) throw new Error('Operation closed')
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

export function stockRouter(catalog: ReturnType<typeof openCatalogRepository>, origins: readonly string[],
  credentials = loadNoonCredentials, connect = openNoonProductSession) {
  const router = express.Router()
  router.post('/stock', express.json({ limit: '4kb' }), async (req, res) => {
    const writes = catalog.stockWrites
    if (!writes || !origins.includes(req.get('origin') ?? '') || !req.is('application/json')) return res.sendStatus(403)
    const data: unknown = req.body
    if (!isStockUpdate(data, writes.maximum)) return res.sendStatus(400)
    const previous = writes.reserve(data)
    if (previous === undefined) return res.status(409).json({ state: 'blocked' })
    let submitted = false
    try {
      const auth = await credentials('ae')
      if (auth.projectCode !== writes.project) throw new Error('Wrong project')
      const session = await connect(auth, catalog.noonRequests(writes.project))
      const pair = { partnerSku: data.sku, warehouseCode: data.warehouse }
      const [current] = await session.readStock([pair], true)
      if (current?.outcome !== 'confirmed' || current.partnerSku !== data.sku ||
          current.warehouseCode !== data.warehouse || current.quantity !== previous) throw new Error('Refresh required')
      writes.transition(data, 'submitted')
      submitted = true
      const acknowledgement = await session.updateStock(pair, data.quantity)
      if (acknowledgement !== 'accepted') {
        writes.transition(data, acknowledgement)
        return res.json({ state: acknowledgement })
      }
      const [verified] = await session.readStock([pair], true)
      if (!verified) throw new Error('Missing stock read-back')
      writes.transition(data, verified)
      return res.json({ state: 'confirmed', quantity: verified.quantity })
    } catch {
      const state = submitted ? 'uncertain' : 'failed'
      writes.transition(data, state)
      return res.status(502).json({ state })
    }
  })
  return router
}
