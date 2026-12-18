import { openTrendyolStockStore, stockMaximum } from './trendyol/stock-store.js'
import { configuredSellerId } from './trendyol/production-check.js'
import { openStockWrites } from './noon/stock-writes.js'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CachedProduct, CachedProductsResponse } from '../shared/cached-products.js'
import type { InventorySnapshot, InventorySnapshotsResponse } from '../shared/inventory.js'
import type { InventoryRun, InventoryRunsResponse } from '../shared/inventory-runs.js'
import type { NoonCountry } from '../shared/noon.js'
import { defaultPageLimit, maximumPageLimit } from '../shared/pagination.js'
import { randomUUID } from 'node:crypto'
import { migrateCatalog } from './migrations.js'
import { openAmazonRepository } from './amazon/repository.js'
import { openAmazonRequestCoordinator } from './amazon/request-coordinator.js'
import type { NoonProductSample } from './noon/product-sample.js'
import { openNoonImportStore } from './noon/catalog-import.js'
import { isLatestNoonMember, prepareNoonCachedProducts } from './noon/catalog-membership.js'
import { openNoonImageCache } from './noon/image-cache.js'
import { openNoonProductionState } from './noon/production-state.js'
import type { NoonStockResult, NoonWarehouse } from './noon/inventory.js'
import type { NoonOfferMetadata } from './noon/offer-metadata.js'
import { openNoonRequestCoordinator, type NoonRequestCoordinator } from './noon/request-coordinator.js'
import { openTrendyolRepository } from './trendyol/repository.js'

function catalogDatabasePath() {
  const localAppData = process.env.LOCALAPPDATA
  const directory = process.env.SMARTHUB_DATA_DIR ?? (localAppData && join(localAppData, 'SmartHub'))
  if (!directory || !isAbsolute(directory)) {
    throw new Error('SmartHub requires LOCALAPPDATA or an absolute SMARTHUB_DATA_DIR')
  }
  return { directory, filename: join(directory, 'smarthub.sqlite') }
}

export function openNoonInventoryDiagnosticReader() {
  const { filename } = catalogDatabasePath()
  const database = new DatabaseSync(filename, { readOnly: true, enableForeignKeyConstraints: true })
  return {
    hasNoonProjectCooldown(projectCode: string, now: number) {
      return !!database.prepare(`
        SELECT 1 FROM noon_sample_limits WHERE project_code = ? AND next_run_at > ?
      `).get(projectCode, now)
    },
    listNoonInventoryTargets(projectCode: string, limit = 5) {
      return database.prepare(`
        SELECT partner_sku AS partnerSku FROM marketplace_listings
        WHERE marketplace = 'Noon' AND country = 'ae' AND project_code = ?
        ORDER BY partner_sku COLLATE NOCASE, partner_sku LIMIT ?
      `).all(projectCode, Math.min(5, Math.max(0, limit))) as { partnerSku: string }[]
    },
    close() { database.close() },
  }
}

export function openCatalogRepository({ production = false } = {}) {
  const { directory, filename } = catalogDatabasePath()
  mkdirSync(directory, { recursive: true })
  const database = new DatabaseSync(filename, {
    enableForeignKeyConstraints: true,
  })
  try {
    database.exec('PRAGMA busy_timeout = 3000')
    database.exec('PRAGMA journal_mode = WAL')
    migrateCatalog(database)
    const noonImageCache = openNoonImageCache(directory)
    const stockWrites = production ? openStockWrites(database) : undefined
    const readNoonCachedProducts = prepareNoonCachedProducts(database, noonImageCache)
    const trendyol = openTrendyolRepository(database)
    const limit = production ? stockMaximum() : undefined
    const sellerId = configuredSellerId()
    const trendyolWrites = limit === undefined || !sellerId ? undefined : openTrendyolStockStore(database, limit, sellerId)
    const selectCachedAmazonProducts = database.prepare(`
      SELECT listing.rowid AS id, 'Amazon UAE' AS marketplace,
        listing.partner_sku AS sellerSku, listing.asin, listing.title,
        listing.image_url AS imageUrl, listing.last_fetched_at AS lastFetchedAt,
        json_extract(details.details_json, '$.lastUpdatedDate') AS marketplaceUpdatedAt
      FROM marketplace_listings AS listing
      LEFT JOIN amazon_listing_details AS details
        ON details.marketplace = listing.marketplace
        AND details.project_code = listing.project_code
        AND details.country = listing.country
        AND details.partner_sku = listing.partner_sku
      WHERE listing.marketplace = 'Amazon' AND listing.country = 'ae'
      ORDER BY marketplaceUpdatedAt DESC, lastFetchedAt DESC, listing.rowid
    `)
    const insertInventoryRow = database.prepare(`
      INSERT INTO noon_inventory (marketplace, project_code, country, partner_sku, warehouse_code,
        warehouse_name, fulfillment_system_code, warehouse_active, quantity, stock_updated_at,
        processing_time, fetched_at, outcome, status_code, run_id)
      SELECT 'Noon', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM marketplace_listings
        WHERE marketplace = 'Noon' AND project_code = ? AND country = ? AND partner_sku = ?
          AND (? = 0 OR ${isLatestNoonMember}))
    `)
    function insertInventoryRows(projectCode: string, warehouses: readonly NoonWarehouse[],
      results: readonly NoonStockResult[], fetchedAt: string, runId: string | null, productionOnly = false,
      country: NoonCountry = 'ae') {
      const byCode = new Map(warehouses.map(warehouse => [warehouse.warehouseCode, warehouse]))
      const counts = { confirmed: 0, unavailable: 0, failed: 0, ambiguous: 0 }
      for (const result of results) {
        const warehouse = byCode.get(result.warehouseCode)
        if (!warehouse) continue
        const inserted = insertInventoryRow.run(projectCode, country, result.partnerSku, warehouse.warehouseCode,
          warehouse.displayName, warehouse.fulfillmentSystemCode, Number(warehouse.active),
          result.outcome === 'confirmed' ? result.quantity : null,
          result.outcome === 'confirmed' ? result.stockUpdatedAt : null,
          result.outcome === 'confirmed' ? result.processingTime : null, fetchedAt,
          result.outcome, result.statusCode, runId, projectCode, country, result.partnerSku, Number(productionOnly)).changes
        if (inserted === 1) counts[result.outcome]++
      }
      return counts
    }

    return {
      stockWrites,
      trendyolWrites,
      trendyol,
      amazon: openAmazonRepository(database),
      amazonRequests(rateScopeId: string, pause?: (milliseconds: number) => Promise<unknown>, now?: () => number) {
        return openAmazonRequestCoordinator(database, rateScopeId, pause, now)
      },
      noonImports: openNoonImportStore(database),
      noonProduction: openNoonProductionState(database),
      noonImageCache,
      noonRequests(projectCode: string, pause?: (milliseconds: number) => Promise<unknown>, now?: () => number): NoonRequestCoordinator {
        return openNoonRequestCoordinator(database, projectCode, pause, now)
      },
      readCachedProducts(): CachedProductsResponse {
        return {
          source: 'sqlite-cache',
          products: [
            ...(stockWrites?.advertise(readNoonCachedProducts()) ?? readNoonCachedProducts()),
            ...selectCachedAmazonProducts.all() as unknown as CachedProduct[],
            ...(trendyolWrites?.advertise(trendyol.readProducts()) ?? trendyol.readProducts()),
          ],
        }
      },
      readNoonInventorySnapshots(options: {
        limit?: number; offset?: number; search?: string; marketplace?: string
      } = {}): InventorySnapshotsResponse {
        const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
        const offset = Math.max(0, options.offset ?? 0)
        const search = options.search?.trim() ?? ''
        if (options.marketplace && options.marketplace !== 'Noon UAE') {
          return { source: 'sqlite-inventory', items: [], total: 0, limit, offset }
        }
        const from = `
          FROM noon_inventory AS inventory
          JOIN marketplace_listings AS listing
            ON listing.marketplace = inventory.marketplace
            AND listing.project_code = inventory.project_code
            AND listing.country = inventory.country
            AND listing.partner_sku = inventory.partner_sku
          WHERE inventory.marketplace = 'Noon' AND inventory.country = 'ae'
            ${search ? `AND (
              instr(lower(listing.partner_sku), lower(?)) > 0 OR
              instr(lower(coalesce(listing.psku_code, '')), lower(?)) > 0 OR
              instr(lower(coalesce(listing.title, '')), lower(?)) > 0 OR
              instr(lower(inventory.warehouse_code), lower(?)) > 0 OR
              instr(lower(inventory.warehouse_name), lower(?)) > 0 OR
              instr(lower(inventory.fulfillment_system_code), lower(?)) > 0
            )` : ''}
        `
        const searchParams = search ? Array(6).fill(search) : []
        const total = database.prepare(`SELECT count(*) AS count ${from}`).get(...searchParams)?.count as number
        const rows = database.prepare(`
          SELECT inventory.rowid AS id, 'Noon UAE' AS marketplace,
            inventory.project_code AS projectCode, inventory.partner_sku AS partnerSku,
            listing.psku_code AS pskuCode, listing.title AS title, inventory.warehouse_code AS warehouseCode,
            inventory.warehouse_name AS warehouseName,
            inventory.fulfillment_system_code AS fulfillmentSystemCode,
            inventory.warehouse_active AS warehouseActive, inventory.quantity,
            inventory.outcome, inventory.fetched_at AS fetchedAt,
            inventory.stock_updated_at AS stockUpdatedAt
          ${from}
          ORDER BY inventory.rowid DESC
          LIMIT ? OFFSET ?
        `).all(...searchParams, limit, offset) as unknown as (Omit<InventorySnapshot, 'warehouseActive'> & { warehouseActive: number })[]
        const snapshots: InventorySnapshot[] = rows.map(row => ({
          ...row,
          warehouseActive: row.warehouseActive === 1,
        }))
        return { source: 'sqlite-inventory', items: snapshots, total, limit, offset }
      },
      startNoonInventoryRun(projectCode: string, checkedSkuCount: number, startedAt: string, country: NoonCountry = 'ae') {
        const id = randomUUID()
        database.prepare(`
          INSERT INTO noon_inventory_runs (id, marketplace, project_code, country, status, started_at, checked_sku_count)
          VALUES (?, 'Noon', ?, ?, 'running', ?, ?)
        `).run(id, projectCode, country, startedAt, checkedSkuCount)
        return id
      },
      completeNoonInventoryRun(runId: string, endedAt: string, counts: {
        confirmed: number; unavailable: number; failed: number; ambiguous: number
      }) {
        database.prepare(`
          UPDATE noon_inventory_runs SET status = 'completed', ended_at = ?,
            confirmed_count = ?, unavailable_count = ?, failed_count = ?, ambiguous_count = ?
          WHERE id = ? AND status = 'running'
        `).run(endedAt, counts.confirmed, counts.unavailable, counts.failed, counts.ambiguous, runId)
      },
      failNoonInventoryRun(runId: string, endedAt: string, errorCode: string, errorDetail: string) {
        database.prepare(`
          UPDATE noon_inventory_runs SET status = 'failed', ended_at = ?,
            error_code = ?, error_detail = ?
          WHERE id = ? AND status = 'running'
        `).run(endedAt, errorCode, errorDetail, runId)
      },
      recoverInterruptedNoonInventoryRuns(projectCode: string, activeRunId: string, endedAt: string, country: NoonCountry = 'ae') {
        database.prepare(`
          UPDATE noon_inventory_runs SET status = 'failed', ended_at = ?,
            error_code = 'interrupted_run',
            error_detail = 'The inventory check stopped before it could be finalized. Saved results were retained.'
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ? AND id != ? AND status = 'running'
        `).run(endedAt, country, projectCode, activeRunId)
      },
      readNoonInventoryRuns(options: { limit?: number; offset?: number; marketplace?: string } = {}): InventoryRunsResponse {
        const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
        const offset = Math.max(0, options.offset ?? 0)
        if (options.marketplace && options.marketplace !== 'Noon UAE') {
          return { source: 'sqlite-inventory-runs', items: [], total: 0, limit, offset }
        }
        const total = database.prepare(`
          SELECT count(*) AS count FROM noon_inventory_runs WHERE marketplace = 'Noon' AND country = 'ae'
        `).get()?.count as number
        const runs = database.prepare(`
          SELECT id, 'Noon UAE' AS marketplace, project_code AS projectCode,
            status, started_at AS startedAt, ended_at AS endedAt,
            checked_sku_count AS checkedSkuCount, confirmed_count AS confirmedCount,
            unavailable_count AS unavailableCount, failed_count AS failedCount,
            ambiguous_count AS ambiguousCount, error_code AS errorCode,
            error_detail AS errorDetail
          FROM noon_inventory_runs
          WHERE marketplace = 'Noon' AND country = 'ae'
          ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?
        `).all(limit, offset) as unknown as InventoryRun[]
        return { source: 'sqlite-inventory-runs', items: runs, total, limit, offset }
      },
      countNoonInventoryListings(projectCode: string, productionOnly = false, country: NoonCountry = 'ae') {
        return database.prepare(`
          SELECT count(*) AS count FROM marketplace_listings
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ?
            ${productionOnly ? `AND ${isLatestNoonMember}` : ''}
        `).get(country, projectCode)?.count as number
      },
      listNoonInventoryTargets(projectCode: string, limit = 5, productionOnly = false, country: NoonCountry = 'ae') {
        return database.prepare(`
          SELECT partner_sku AS partnerSku FROM marketplace_listings
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ?
            ${productionOnly ? `AND ${isLatestNoonMember}` : ''}
          ORDER BY partner_sku COLLATE NOCASE, partner_sku LIMIT ?
        `).all(country, projectCode, Math.max(0, productionOnly ? limit : Math.min(5, limit))) as { partnerSku: string }[]
      },
      saveNoonInventorySnapshot(projectCode: string, warehouses: readonly NoonWarehouse[],
        results: readonly NoonStockResult[], fetchedAt: string, runId: string | null = null) {
        database.exec('BEGIN IMMEDIATE')
        try {
          insertInventoryRows(projectCode, warehouses, results, fetchedAt, runId)
          database.exec('COMMIT')
        } catch (error) {
          database.exec('ROLLBACK')
          throw error
        }
      },
      saveNoonInventoryBatch(projectCode: string, warehouses: readonly NoonWarehouse[],
        results: readonly NoonStockResult[], fetchedAt: string, runId: string, productionOnly = false, country: NoonCountry = 'ae') {
        database.exec('BEGIN IMMEDIATE')
        try {
          const counts = insertInventoryRows(projectCode, warehouses, results, fetchedAt, runId, productionOnly, country)
          const checkedSkuCount = database.prepare(`
            SELECT count(DISTINCT partner_sku) AS count FROM noon_inventory WHERE run_id = ?
          `).get(runId)?.count as number
          const updated = database.prepare(`
            UPDATE noon_inventory_runs SET checked_sku_count = ?,
              confirmed_count = confirmed_count + ?, unavailable_count = unavailable_count + ?,
              failed_count = failed_count + ?, ambiguous_count = ambiguous_count + ?
            WHERE id = ? AND status = 'running' AND project_code = ? AND country = ?
          `).run(checkedSkuCount, counts.confirmed, counts.unavailable, counts.failed, counts.ambiguous, runId, projectCode, country)
          if (updated.changes !== 1) throw new Error('Inventory run is no longer running.')
          database.exec('COMMIT')
        } catch (error) {
          database.exec('ROLLBACK')
          throw error
        }
      },
      countNoonMetadataListings(projectCode: string, productionOnly = false, country: NoonCountry = 'ae') {
        return database.prepare(`
          SELECT count(*) AS count FROM marketplace_listings
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ?
            ${productionOnly ? `AND ${isLatestNoonMember}` : ''}
        `).get(country, projectCode)?.count as number
      },
      listNoonMetadataTargets(projectCode: string, limit = 5, productionOnly = false, country: NoonCountry = 'ae') {
        return database.prepare(`
          SELECT partner_sku AS partnerSku
          FROM marketplace_listings
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ?
            ${productionOnly ? `AND ${isLatestNoonMember}` : ''}
            AND (nullif(trim(title), '') IS NULL OR nullif(trim(noon_sku), '') IS NULL)
          ORDER BY metadata_attempted_at, partner_sku
          LIMIT ?
        `).all(country, projectCode, limit) as { partnerSku: string }[]
      },
      enrichNoonListing(projectCode: string, partnerSku: string, metadata: NoonOfferMetadata, fetchedAt: string,
        productionOnly = false, country: NoonCountry = 'ae') {
        const noonSku = metadata.noonSku?.trim() || null
        const title = metadata.title?.trim() || null
        const result = database.prepare(`
          UPDATE marketplace_listings
          SET noon_sku = ${productionOnly ? "CASE WHEN nullif(trim(noon_sku), '') IS NULL THEN ? ELSE noon_sku END" : 'coalesce(?, noon_sku)'},
            title = ${productionOnly ? "CASE WHEN nullif(trim(title), '') IS NULL THEN ? ELSE title END" : 'coalesce(?, title)'},
            metadata_fetched_at = ?, metadata_attempted_at = ?,
            metadata_status = CASE WHEN nullif(trim(coalesce(?, noon_sku)), '') IS NOT NULL
              AND nullif(trim(coalesce(?, title)), '') IS NOT NULL THEN 'complete' ELSE 'partial' END
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ? AND partner_sku = ?
            ${productionOnly ? `AND ${isLatestNoonMember}` : ''}
            AND (metadata_fetched_at IS NULL OR metadata_fetched_at <= ?)
            AND (? IS NOT NULL OR ? IS NOT NULL)
        `).run(noonSku, title, fetchedAt, fetchedAt, noonSku, title,
          country, projectCode, partnerSku, fetchedAt,
          noonSku, title)
        return result.changes === 1
      },
      recordNoonMetadataAttempt(projectCode: string, partnerSku: string, status: 'failed' | 'unavailable', attemptedAt: string,
        productionOnly = false, country: NoonCountry = 'ae') {
        database.prepare(`
          UPDATE marketplace_listings SET metadata_status = ?, metadata_attempted_at = ?
          WHERE marketplace = 'Noon' AND country = ? AND project_code = ? AND partner_sku = ?
            ${productionOnly ? `AND ${isLatestNoonMember}` : ''}
            AND (metadata_attempted_at IS NULL OR metadata_attempted_at <= ?)
        `).run(status, attemptedAt, country, projectCode, partnerSku, attemptedAt)
      },
      missingNoonImages(project: string, country: NoonCountry) {
        return database.prepare(`
          SELECT rowid AS id, noon_sku AS sku FROM marketplace_listings
          WHERE marketplace = 'Noon' AND project_code = ? AND country = ?
            AND nullif(trim(image_url), '') IS NULL AND noon_sku IS NOT NULL AND ${isLatestNoonMember}
          ORDER BY rowid
        `).all(project, country) as { id: number; sku: string }[]
      },
      saveNoonHeroImage(project: string, country: NoonCountry, targets: { id: number; sku: string }[], url: string) {
        if (!noonImageCache.urlFor(url)) return 0
        return Number(database.prepare(`
          UPDATE marketplace_listings SET image_url = ?
          WHERE marketplace = 'Noon' AND project_code = ? AND country = ?
            AND nullif(trim(image_url), '') IS NULL AND ${isLatestNoonMember}
            AND (rowid, noon_sku) IN (SELECT json_extract(value, '$.id'), json_extract(value, '$.sku') FROM json_each(?))
        `).run(url, project, country, JSON.stringify(targets)).changes)
      },
      listNoonProductionImageUrls(projectCode: string) {
        return database.prepare(`
          SELECT DISTINCT image_url AS url FROM marketplace_listings
          WHERE marketplace = 'Noon' AND country = 'ae' AND project_code = ?
            AND image_url IS NOT NULL AND ${isLatestNoonMember}
          ORDER BY image_url
        `).all(projectCode) as { url: string }[]
      },
      saveNoonSellingPrices(projectCode: string, country: NoonCountry, exportCode: string,
        prices: ReadonlyMap<string, number>, checkedAt: string) {
        const update = database.prepare(`
          UPDATE marketplace_listings
          SET noon_selling_price = ?, noon_price_checked_at = ?
          WHERE marketplace = 'Noon' AND project_code = ? AND country = ? AND partner_sku = ?
            AND ${isLatestNoonMember}
            AND ? = (SELECT export_code FROM noon_catalog_imports
              WHERE project_code = ? AND country = ? AND report_source = 'noon_production_api'
              ORDER BY imported_at DESC, rowid DESC LIMIT 1)
            AND (noon_price_checked_at IS NULL OR noon_price_checked_at <= ?)
        `)
        database.exec('BEGIN IMMEDIATE')
        try {
          let saved = 0
          for (const [sku, price] of prices) {
            saved += Number(update.run(price, checkedAt, projectCode, country, sku,
              exportCode, projectCode, country, checkedAt).changes)
          }
          database.exec('COMMIT')
          return saved
        } catch (error) {
          database.exec('ROLLBACK')
          throw error
        }
      },
      updateNoonReservation(projectCode: string, expectedUntil: number, nextUntil: number, now: number) {
        return database.prepare(`
          UPDATE noon_sample_limits SET next_run_at = ?
          WHERE project_code = ? AND next_run_at = ? AND next_run_at > ?
        `).run(nextUntil, projectCode, expectedUntil, now).changes === 1
      },
      reserveNoonSample(projectCode: string, now: number, duration = 60_000) {
        const reservation = database.prepare(`
          INSERT INTO noon_sample_limits (project_code, next_run_at) VALUES (?, ?)
          ON CONFLICT (project_code) DO UPDATE SET next_run_at = excluded.next_run_at
          WHERE noon_sample_limits.next_run_at <= ?
        `).run(projectCode, now + duration, now)
        return reservation.changes === 1
      },
      readNoonExport(projectCode: string, country = 'ae') {
        return database.prepare(`
          SELECT export_code AS code, completed FROM noon_catalog_exports WHERE project_code = ? AND country = ?
        `).get(projectCode, country) as { code: string | null; completed: number } | undefined
      },
      pendingNoonExportProject(country: NoonCountry = 'ae', project?: string) {
        const row = database.prepare(`
          SELECT project_code FROM noon_catalog_exports
          WHERE country = ? AND completed = 0 AND export_code IS NOT NULL
            AND (? IS NULL OR project_code = ?) LIMIT 1
        `).get(country, project ?? null, project ?? null)
        return typeof row?.project_code === 'string' ? row.project_code : undefined
      },
      beginNoonExport(projectCode: string, replaceCompleted: boolean, country = 'ae') {
        return database.prepare(`
          INSERT INTO noon_catalog_exports (project_code, country) VALUES (?, ?)
          ON CONFLICT (project_code, country) DO UPDATE SET export_code = NULL, completed = 0
          WHERE completed = 1 AND ? = 1
        `).run(projectCode, country, Number(replaceCompleted)).changes === 1
      },
      setNoonExportCode(projectCode: string, code: string, country = 'ae') {
        return database.prepare(`
          UPDATE noon_catalog_exports SET export_code = ? WHERE project_code = ? AND country = ? AND export_code IS NULL
        `).run(code, projectCode, country).changes === 1
      },
      finishNoonExport(projectCode: string, exportCode: string, country = 'ae') {
        database.prepare('UPDATE noon_catalog_exports SET completed = 1 WHERE project_code = ? AND country = ? AND export_code = ?')
          .run(projectCode, country, exportCode)
      },
      clearRejectedNoonExport(projectCode: string, country = 'ae') {
        database.prepare('DELETE FROM noon_catalog_exports WHERE project_code = ? AND country = ? AND export_code IS NULL')
          .run(projectCode, country)
      },
      deferNoonSample(projectCode: string, nextRunAt: number) {
        database.prepare(`
          UPDATE noon_sample_limits SET next_run_at = max(next_run_at, ?) WHERE project_code = ?
        `).run(nextRunAt, projectCode)
      },
      saveNoonSample(projectCode: string, product: NoonProductSample) {
        database.prepare(`
          INSERT INTO noon_product_samples
            (project_code, partner_sku, noon_product_id, title, listing_status, stock_quantity, last_fetched_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (project_code, partner_sku) DO UPDATE SET
            noon_product_id = excluded.noon_product_id, title = excluded.title,
            listing_status = excluded.listing_status, stock_quantity = excluded.stock_quantity,
            last_fetched_at = excluded.last_fetched_at
          WHERE excluded.last_fetched_at >= noon_product_samples.last_fetched_at
        `).run(projectCode, product.partnerSku, product.noonProductId, product.title,
          Number(product.listingStatus), product.stockQuantity, product.lastFetchedAt)
      },
      close() {
        database.close()
      },
    }
  } catch (error) {
    database.close()
    throw error
  }
}
