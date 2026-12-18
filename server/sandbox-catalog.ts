import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { migrateCatalog } from './migrations.js'
import { openAmazonRepository } from './amazon/repository.js'
import { openAmazonSandboxRequestCoordinator } from './amazon/request-coordinator.js'
import type { AmazonSyncError, AmazonSyncStatus } from '../shared/amazon-sync-runs.js'
import {
  type AmazonFbaInventoryItem,
  type AmazonListingItem,
} from './amazon/contracts.js'
import type { CachedProductsResponse } from '../shared/cached-products.js'
import type { InventorySnapshot, InventorySnapshotsResponse } from '../shared/inventory.js'
import type { InventoryRun, InventoryRunsResponse } from '../shared/inventory-runs.js'
import type { MarketplaceRequestCoordinator } from './noon/request-coordinator.js'
import type { NoonProductSample } from './noon/product-sample.js'
import type { NoonStockResult, NoonWarehouse } from './noon/inventory.js'
import type { NoonOfferMetadata } from './noon/offer-metadata.js'

function sandboxDatabasePath() {
  const localAppData = process.env.LOCALAPPDATA
  const directory = process.env.SMARTHUB_SANDBOX_DATA_DIR ?? (localAppData && join(localAppData, 'SmartHub'))
  if (!directory || !isAbsolute(directory)) {
    throw new Error('Sandbox requires LOCALAPPDATA or an absolute SMARTHUB_SANDBOX_DATA_DIR')
  }
  return { directory, filename: join(directory, 'smarthub-sandbox.sqlite') }
}

function noonNotSupported(): never {
  throw new Error('Noon operations not supported in Sandbox mode')
}

export function openSandboxCatalogRepository() {
  const { directory, filename } = sandboxDatabasePath()
  mkdirSync(directory, { recursive: true })
  const database = new DatabaseSync(filename, {
    enableForeignKeyConstraints: true,
  })
  try {
    database.exec('PRAGMA busy_timeout = 3000')
    database.exec('PRAGMA journal_mode = WAL')
    migrateCatalog(database)

    const inventoryColumns = [
  'fulfillable_quantity', 'inbound_working_quantity', 'inbound_shipped_quantity',
  'inbound_receiving_quantity', 'total_reserved_quantity', 'pending_customer_order_quantity',
  'pending_transshipment_quantity', 'fc_processing_quantity', 'total_researching_quantity',
  'total_unfulfillable_quantity', 'customer_damaged_quantity', 'warehouse_damaged_quantity',
  'distributor_damaged_quantity', 'carrier_damaged_quantity', 'defective_quantity', 'expired_quantity',
] as const

    const insertListingSnapshot = database.prepare(`
      INSERT INTO amazon_inventory_snapshots
        (marketplace, project_code, country, partner_sku, source, asin,
         fulfillment_channel_code, quantity, fetched_at, run_id)
      SELECT 'Amazon', ?, 'ae', ?, 'listing', ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM marketplace_listings
        WHERE marketplace = 'Amazon' AND project_code = ? AND country = 'ae' AND partner_sku = ?)
    `)

    const insertFbaSnapshot = database.prepare(`
      INSERT INTO amazon_inventory_snapshots
        (marketplace, project_code, country, partner_sku, source, asin, fn_sku,
         product_name, total_quantity, ${inventoryColumns.join(', ')}, fetched_at, run_id)
      SELECT 'Amazon', ?, 'ae', ?, 'fba', ?, ?, ?, ?, ${inventoryColumns.map(() => '?').join(', ')}, ?, ?
      WHERE EXISTS (SELECT 1 FROM marketplace_listings
        WHERE marketplace = 'Amazon' AND project_code = ? AND country = 'ae' AND partner_sku = ?)
    `)

    function transaction<T>(work: () => T): T {
      database.exec('BEGIN IMMEDIATE')
      try {
        const result = work()
        database.exec('COMMIT')
        return result
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    }

    const amazonRepo = openAmazonRepository(database)

    return {
      amazon: amazonRepo,
      amazonSandbox: amazonRepo,
      trendyol: {
        readProducts: noonNotSupported,
        lastSuccessfulAt: noonNotSupported,
        replaceApprovedListings: noonNotSupported,
      },
      noonImports: {
        latestProductionCatalogue: noonNotSupported,
        lastProductionSync: noonNotSupported,
        readImport: noonNotSupported,
        importReport: noonNotSupported,
      },
      stockWrites: undefined,
      trendyolWrites: undefined,
      noonRequests: noonNotSupported,
      noonProduction: {
        pending: noonNotSupported, complete: noonNotSupported, nextRequestAt: noonNotSupported, timestamps: noonNotSupported,
      },
      noonImageCache: { urlFor: noonNotSupported, read: noonNotSupported, store: noonNotSupported },
      readCachedProducts(): CachedProductsResponse {
        return { source: 'sqlite-cache', products: [] }
      },
      readNoonInventorySnapshots(): InventorySnapshotsResponse {
        return { source: 'sqlite-inventory', items: [], total: 0, limit: 25, offset: 0 }
      },
      startNoonInventoryRun: noonNotSupported,
      completeNoonInventoryRun: noonNotSupported,
      failNoonInventoryRun: noonNotSupported,
      recoverInterruptedNoonInventoryRuns: noonNotSupported,
      readNoonInventoryRuns(): InventoryRunsResponse {
        return { source: 'sqlite-inventory-runs', items: [], total: 0, limit: 25, offset: 0 }
      },
      countNoonInventoryListings: noonNotSupported,
      listNoonInventoryTargets: noonNotSupported,
      saveNoonInventorySnapshot: noonNotSupported,
      saveNoonInventoryBatch: noonNotSupported,
      countNoonMetadataListings: noonNotSupported,
      listNoonMetadataTargets: noonNotSupported,
      missingNoonImages: noonNotSupported,
      saveNoonHeroImage: noonNotSupported,
      listNoonProductionImageUrls: noonNotSupported,
      saveNoonSellingPrices: noonNotSupported,
      enrichNoonListing: noonNotSupported,
      recordNoonMetadataAttempt: noonNotSupported,
      updateNoonReservation: noonNotSupported,
      reserveNoonSample: noonNotSupported,
      readNoonExport: noonNotSupported,
      pendingNoonExportProject: noonNotSupported,
      beginNoonExport: noonNotSupported,
      setNoonExportCode: noonNotSupported,
      finishNoonExport: noonNotSupported,
      clearRejectedNoonExport: noonNotSupported,
      deferNoonSample: noonNotSupported,
      saveNoonSample: noonNotSupported,
      amazonRequests(rateScopeId: string, pause?: (milliseconds: number) => Promise<unknown>, now?: () => number) {
        return openAmazonSandboxRequestCoordinator(database, rateScopeId, pause, now)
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
