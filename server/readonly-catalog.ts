import { lstatSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import type { CachedProduct, CachedProductsResponse } from '../shared/cached-products.js'
import type { InventorySnapshot, InventorySnapshotsResponse } from '../shared/inventory.js'
import type { InventoryRun, InventoryRunsResponse } from '../shared/inventory-runs.js'
import { defaultPageLimit, maximumPageLimit } from '../shared/pagination.js'
import { openAmazonReadRepository, type AmazonReadRepository } from './amazon/read-repository.js'
import { prepareNoonCachedProducts } from './noon/catalog-membership.js'
import { openNoonImageCache } from './noon/image-cache.js'
import { openTrendyolCacheReader } from './trendyol/repository.js'

const sidecarSuffixes = ['-wal', '-shm', '-journal']

function databaseFilename() {
  const localAppData = process.env.LOCALAPPDATA
  const directory = process.env.SMARTHUB_DATA_DIR ?? (localAppData && join(localAppData, 'SmartHub'))
  if (!directory || !isAbsolute(directory)) {
    throw new Error('Read-only SmartHub requires LOCALAPPDATA or an absolute SMARTHUB_DATA_DIR.')
  }
  return join(directory, 'smarthub.sqlite')
}

function isMissingPath(error: unknown) {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function pathErrorCode(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined
}

function ensureNoSidecars(filename: string) {
  for (const suffix of sidecarSuffixes) {
    const sidecar = `${filename}${suffix}`
    try {
      lstatSync(sidecar)
    } catch (error) {
      if (isMissingPath(error)) continue
      throw new Error(`Read-only SmartHub could not verify SQLite sidecar state: ${sidecar}`, { cause: error })
    }
    throw new Error(`Read-only SmartHub refused startup because a SQLite sidecar exists: ${sidecar}`)
  }
}

export function openReadOnlyCatalogRepository() {
  const filename = databaseFilename()
  try {
    if (!lstatSync(dirname(filename)).isDirectory()) {
      throw new Error('Read-only SmartHub requires an accessible database directory.')
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Read-only SmartHub requires')) throw error
    if (pathErrorCode(error) === 'ENOENT') {
      throw new Error('Read-only SmartHub requires an existing database directory; it will not create one.', { cause: error })
    }
    throw new Error('Read-only SmartHub could not access the existing database directory.', { cause: error })
  }
  try {
    if (!lstatSync(filename).isFile()) {
      throw new Error('Read-only SmartHub requires an existing regular SQLite database file.')
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Read-only SmartHub requires')) throw error
    if (pathErrorCode(error) === 'ENOENT') {
      throw new Error('Read-only SmartHub requires an existing database; it will not create one.', { cause: error })
    }
    throw new Error('Read-only SmartHub could not access the existing database file.', { cause: error })
  }

  ensureNoSidecars(filename)

  const uri = pathToFileURL(filename)
  uri.searchParams.set('immutable', '1')
  let database: DatabaseSync | undefined
  try {
    const connection = new DatabaseSync(uri.href, {
      readOnly: true,
      enableForeignKeyConstraints: true,
    })
    database = connection
    connection.exec('PRAGMA query_only = ON')
    if (connection.prepare('PRAGMA query_only').get()?.query_only !== 1) {
      throw new Error('SQLite did not enable query-only mode.')
    }
    const version = connection.prepare('PRAGMA user_version').get()?.user_version
    if (version !== 15 && version !== 16 && version !== 17 && version !== 18 && version !== 19 && version !== 20 && version !== 21 && version !== 22) {
      throw new Error(`Read-only SmartHub requires database schema version 15 through 22; found ${version ?? 'unknown'}.`)
    }
    ensureNoSidecars(filename)

    const noonImageCache = openNoonImageCache(dirname(filename))
    const readNoonCachedProducts = prepareNoonCachedProducts(connection, noonImageCache)
    const trendyol = version >= 18 ? openTrendyolCacheReader(connection) : undefined
    const selectCachedAmazonProducts = connection.prepare(`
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
    const amazon = openAmazonReadRepository(connection)
    function readAmazon<T>(read: () => T): T {
      ensureNoSidecars(filename)
      const result = read()
      ensureNoSidecars(filename)
      return result
    }

    return {
      noonImageCache,
      trendyolLastSuccessfulAt: () => readAmazon(() => trendyol?.lastSuccessfulAt() ?? null),
      readCachedProducts(): CachedProductsResponse {
        ensureNoSidecars(filename)
        const products = [
          ...readNoonCachedProducts(),
          ...selectCachedAmazonProducts.all() as unknown as CachedProduct[],
          ...(trendyol?.readProducts() ?? []),
        ]
        ensureNoSidecars(filename)
        return { source: 'sqlite-cache', products }
      },
      amazon: {
        readListings: (options?: Parameters<AmazonReadRepository['readListings']>[0]) =>
          readAmazon(() => amazon.readListings(options)),
        readListingDetails: (listingId: number) =>
          readAmazon(() => amazon.readListingDetails(listingId)),
        readInventory: (options?: Parameters<AmazonReadRepository['readInventory']>[0]) =>
          readAmazon(() => amazon.readInventory(options)),
        readSyncRuns: (options?: Parameters<AmazonReadRepository['readSyncRuns']>[0]) =>
          readAmazon(() => amazon.readSyncRuns(options)),
      },
      readNoonInventorySnapshots(options: {
        limit?: number; offset?: number; search?: string; marketplace?: string
      } = {}): InventorySnapshotsResponse {
        const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
        const offset = Math.max(0, options.offset ?? 0)
        ensureNoSidecars(filename)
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
        const total = connection.prepare(`SELECT count(*) AS count ${from}`).get(...searchParams)?.count as number
        const rows = connection.prepare(`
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
        `).all(...searchParams, limit, offset) as unknown as
          (Omit<InventorySnapshot, 'warehouseActive'> & { warehouseActive: number })[]
        const items: InventorySnapshot[] = rows.map(row => ({
          ...row,
          warehouseActive: row.warehouseActive === 1,
        }))
        ensureNoSidecars(filename)
        return { source: 'sqlite-inventory', items, total, limit, offset }
      },
      readNoonInventoryRuns(options: {
        limit?: number; offset?: number; marketplace?: string
      } = {}): InventoryRunsResponse {
        const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
        const offset = Math.max(0, options.offset ?? 0)
        ensureNoSidecars(filename)
        if (options.marketplace && options.marketplace !== 'Noon UAE') {
          return { source: 'sqlite-inventory-runs', items: [], total: 0, limit, offset }
        }
        const total = connection.prepare(`
          SELECT count(*) AS count FROM noon_inventory_runs WHERE marketplace = 'Noon'
          ${version >= 17 ? "AND country = 'ae'" : ''}
        `).get()?.count as number
        const items = connection.prepare(`
          SELECT id, 'Noon UAE' AS marketplace, project_code AS projectCode,
            status, started_at AS startedAt, ended_at AS endedAt,
            checked_sku_count AS checkedSkuCount, confirmed_count AS confirmedCount,
            unavailable_count AS unavailableCount, failed_count AS failedCount,
            ambiguous_count AS ambiguousCount, error_code AS errorCode,
            error_detail AS errorDetail
          FROM noon_inventory_runs
          WHERE marketplace = 'Noon'
          ${version >= 17 ? "AND country = 'ae'" : ''}
          ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?
        `).all(limit, offset) as unknown as InventoryRun[]
        ensureNoSidecars(filename)
        return { source: 'sqlite-inventory-runs', items, total, limit, offset }
      },
      close() {
        connection.close()
      },
    }
  } catch (error) {
    database?.close()
    throw error
  }
}
