import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type { AmazonListingDetails, AmazonListingDetailsStatus } from '../../shared/amazon.js'
import { isAmazonListingDetails } from '../../shared/amazon.js'
import {
  maximumAmazonListingDetailsLength,
  type AmazonFbaInventoryItem,
  type AmazonListingItem,
} from './contracts.js'
import type { AmazonSyncError, AmazonSyncStatus } from '../../shared/amazon-sync-runs.js'
import { openAmazonReadRepository } from './read-repository.js'

const inventoryColumns = [
  'fulfillable_quantity', 'inbound_working_quantity', 'inbound_shipped_quantity',
  'inbound_receiving_quantity', 'total_reserved_quantity', 'pending_customer_order_quantity',
  'pending_transshipment_quantity', 'fc_processing_quantity', 'total_researching_quantity',
  'total_unfulfillable_quantity', 'customer_damaged_quantity', 'warehouse_damaged_quantity',
  'distributor_damaged_quantity', 'carrier_damaged_quantity', 'defective_quantity', 'expired_quantity',
] as const
const listingDetailsRefreshMs = 24 * 60 * 60_000
const failedDetailsRetryMs = 60 * 60_000

function mergeJson(previous: unknown, current: unknown): unknown {
  if (!previous || !current || typeof previous !== 'object' || typeof current !== 'object' ||
    Array.isArray(previous) || Array.isArray(current)) return current
  const merged: Record<string, unknown> = { ...(previous as Record<string, unknown>) }
  for (const [key, value] of Object.entries(current)) {
    merged[key] = key in merged ? mergeJson(merged[key], value) : value
  }
  return merged
}

function mergeListingDetails(previous: AmazonListingDetails | null, current: AmazonListingDetails) {
  if (!previous) return current
  const merged = mergeJson(previous, current)
  return isAmazonListingDetails(merged) ? merged : null
}

export function openAmazonRepository(database: DatabaseSync) {
  const upsertListing = database.prepare(`
    INSERT INTO marketplace_listings
      (marketplace, project_code, country, partner_sku, asin, title, image_url, last_fetched_at)
    VALUES ('Amazon', ?, 'ae', ?, ?, ?, ?, ?)
    ON CONFLICT (marketplace, project_code, country, partner_sku) DO UPDATE SET
      asin = coalesce(excluded.asin, marketplace_listings.asin),
      title = coalesce(excluded.title, marketplace_listings.title),
      image_url = coalesce(excluded.image_url, marketplace_listings.image_url),
      last_fetched_at = excluded.last_fetched_at
    WHERE excluded.last_fetched_at >= marketplace_listings.last_fetched_at
  `)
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

  return {
    ...openAmazonReadRepository(database, 'Amazon UAE'),
    startSyncRun(projectCode: string, startedAt: string) {
      const id = randomUUID()
      transaction(() => {
        const interrupted = database.prepare(`
          SELECT id, started_at AS startedAt FROM amazon_sync_runs
          WHERE marketplace = 'Amazon' AND project_code = ? AND status = 'running'
        `).all(projectCode) as { id: string; startedAt: string }[]
        const now = Date.parse(startedAt)
        const staleRuns = interrupted.filter(run => !Number.isFinite(Date.parse(run.startedAt)) ||
          Date.parse(run.startedAt) < now - 30 * 60_000)
        if (staleRuns.length !== interrupted.length) throw new Error('Amazon sync is already running.')
        for (const run of staleRuns) {
          database.prepare(`
            UPDATE amazon_sync_runs SET status = 'failed', ended_at = ?
            WHERE id = ? AND status = 'running'
          `).run(startedAt, run.id)
        }
        const insertError = database.prepare(`
          INSERT INTO amazon_sync_run_errors (run_id, phase, code, detail)
          VALUES (?, 'listings', 'interrupted_run',
            'The Amazon sync stopped before it could be finalized. Saved results were retained.')
        `)
        for (const run of interrupted) insertError.run(run.id)
        database.prepare(`
          INSERT INTO amazon_sync_runs (id, marketplace, project_code, status, started_at)
          VALUES (?, 'Amazon', ?, 'running', ?)
        `).run(id, projectCode, startedAt)
      })
      return id
    },
    recordSyncError(runId: string, error: AmazonSyncError) {
      database.prepare(`
        INSERT INTO amazon_sync_run_errors (run_id, phase, code, detail, status_code)
        VALUES (?, ?, ?, ?, ?)
      `).run(runId, error.phase, error.code, error.detail, error.statusCode)
    },
    finishSyncRun(runId: string, endedAt: string, status: Exclude<AmazonSyncStatus, 'running'>,
      counts: { listingCount: number; catalogCount: number; listingDetailsCount: number;
        fbaCount: number; fbaSkippedCount: number }) {
      const updated = database.prepare(`
        UPDATE amazon_sync_runs SET status = ?, ended_at = ?, listing_count = ?,
          catalog_count = ?, listing_details_count = ?, fba_count = ?, fba_skipped_count = ?
        WHERE id = ? AND status = 'running'
      `).run(status, endedAt, counts.listingCount, counts.catalogCount, counts.listingDetailsCount,
        counts.fbaCount, counts.fbaSkippedCount, runId)
      if (updated.changes !== 1) throw new Error('Amazon sync run is no longer running.')
    },
    saveListing(projectCode: string, listing: AmazonListingItem, fetchedAt: string,
      runId: string | null = null) {
      const sellerSku = listing.sellerSku
      if (!sellerSku?.trim()) throw new Error('Amazon listing is missing its seller SKU.')
      return transaction(() => {
        const upserted = upsertListing.run(projectCode, sellerSku, listing.asin ?? null,
          listing.title ?? null, listing.imageUrl ?? null, fetchedAt).changes === 1
        let snapshotsSaved = 0
        if (upserted) {
          for (const availability of listing.fulfillmentAvailability ?? []) {
            if (!availability.fulfillmentChannelCode?.trim()) continue
            snapshotsSaved += Number(insertListingSnapshot.run(projectCode, sellerSku,
              listing.asin ?? null, availability.fulfillmentChannelCode,
              availability.quantity ?? null, fetchedAt, runId, projectCode, sellerSku).changes === 1)
          }
        }
        return { listingSaved: upserted, snapshotsSaved }
      })
    },
    enrichListingCatalog(projectCode: string, sellerSku: string,
      item: { asin?: string; title?: string; mainImageUrl?: string }, fetchedAt: string) {
      return database.prepare(`
        UPDATE marketplace_listings SET asin = coalesce(?, asin),
          title = coalesce(?, title), image_url = coalesce(?, image_url), last_fetched_at = ?
        WHERE marketplace = 'Amazon' AND project_code = ? AND country = 'ae'
          AND partner_sku = ? AND last_fetched_at <= ?
      `).run(item.asin ?? null, item.title ?? null, item.mainImageUrl ?? null,
        fetchedAt, projectCode, sellerSku, fetchedAt).changes === 1
    },
    needsListingDetails(projectCode: string, sellerSku: string, now: number) {
      const details = database.prepare(`
        SELECT status, last_attempted_at AS lastAttemptedAt, last_fetched_at AS lastFetchedAt
        FROM amazon_listing_details
        WHERE marketplace = 'Amazon' AND project_code = ? AND country = 'ae' AND partner_sku = ?
      `).get(projectCode, sellerSku) as {
        status: AmazonListingDetailsStatus
        lastAttemptedAt: string
        lastFetchedAt: string | null
      } | undefined
      if (!details) return true
      const lastFetchedAt = details.lastFetchedAt ? Date.parse(details.lastFetchedAt) : NaN
      if (details.status !== 'failed' && Number.isFinite(lastFetchedAt) &&
        now - lastFetchedAt < listingDetailsRefreshMs) return false
      const lastAttemptedAt = Date.parse(details.lastAttemptedAt)
      const retryAfter = details.status === 'failed' ? failedDetailsRetryMs : listingDetailsRefreshMs
      return !Number.isFinite(lastAttemptedAt) || now - lastAttemptedAt >= retryAfter
    },
    saveListingDetails(projectCode: string, sellerSku: string, details: AmazonListingDetails | null,
      status: Exclude<AmazonListingDetailsStatus, 'pending' | 'failed'>, attemptedAt: string) {
      return transaction(() => {
        const existing = database.prepare(`
          SELECT details_json AS detailsJson, last_fetched_at AS lastFetchedAt
          FROM amazon_listing_details
          WHERE marketplace = 'Amazon' AND project_code = ? AND country = 'ae' AND partner_sku = ?
        `).get(projectCode, sellerSku) as { detailsJson: string | null; lastFetchedAt: string | null } | undefined
        let cachedDetails = existing?.detailsJson ? JSON.parse(existing.detailsJson) as unknown : null
        if (cachedDetails !== null && !isAmazonListingDetails(cachedDetails)) {
          throw new Error('Stored Amazon listing details are invalid.')
        }
        if (details) {
          cachedDetails = mergeListingDetails(cachedDetails, details)
          if (cachedDetails === null) return false
        }
        const detailsJson = cachedDetails === null ? null : JSON.stringify(cachedDetails)
        if (detailsJson && detailsJson.length > maximumAmazonListingDetailsLength) return false
        const lastFetchedAt = details ? attemptedAt : existing?.lastFetchedAt ?? null
        database.prepare(`
          INSERT INTO amazon_listing_details
            (marketplace, project_code, country, partner_sku, details_json, status,
             last_attempted_at, last_fetched_at, error_code)
          VALUES ('Amazon', ?, 'ae', ?, ?, ?, ?, ?, NULL)
          ON CONFLICT (marketplace, project_code, country, partner_sku) DO UPDATE SET
            details_json = excluded.details_json,
            status = excluded.status,
            last_attempted_at = excluded.last_attempted_at,
            last_fetched_at = excluded.last_fetched_at,
            error_code = NULL
          WHERE excluded.last_attempted_at >= amazon_listing_details.last_attempted_at
        `).run(projectCode, sellerSku, detailsJson, status, attemptedAt, lastFetchedAt)
        return true
      })
    },
    recordListingDetailsFailure(projectCode: string, sellerSku: string, attemptedAt: string, errorCode: string) {
      database.prepare(`
        INSERT INTO amazon_listing_details
          (marketplace, project_code, country, partner_sku, details_json, status,
           last_attempted_at, last_fetched_at, error_code)
        VALUES ('Amazon', ?, 'ae', ?, NULL, 'failed', ?, NULL, ?)
        ON CONFLICT (marketplace, project_code, country, partner_sku) DO UPDATE SET
          status = 'failed',
          last_attempted_at = excluded.last_attempted_at,
          error_code = excluded.error_code
        WHERE excluded.last_attempted_at >= amazon_listing_details.last_attempted_at
      `).run(projectCode, sellerSku, attemptedAt, errorCode)
    },
    saveFbaInventory(projectCode: string, items: readonly AmazonFbaInventoryItem[], fetchedAt: string,
      runId: string | null = null) {
      return transaction(() => {
        let saved = 0
        let skipped = 0
        for (const item of items) {
          const sellerSku = item.sellerSku
          if (!sellerSku?.trim()) {
            skipped++
            continue
          }
          const details = item.inventoryDetails
          const quantities = [
            details?.fulfillableQuantity, details?.inboundWorkingQuantity,
            details?.inboundShippedQuantity, details?.inboundReceivingQuantity,
            details?.totalReservedQuantity, details?.pendingCustomerOrderQuantity,
            details?.pendingTransshipmentQuantity, details?.fcProcessingQuantity,
            details?.totalResearchingQuantity, details?.totalUnfulfillableQuantity,
            details?.customerDamagedQuantity, details?.warehouseDamagedQuantity,
            details?.distributorDamagedQuantity, details?.carrierDamagedQuantity,
            details?.defectiveQuantity, details?.expiredQuantity,
          ]
          const inserted = insertFbaSnapshot.run(projectCode, sellerSku, item.asin ?? null,
            item.fnSku ?? null, item.productName ?? null, item.totalQuantity ?? null,
            ...quantities.map(value => value ?? null), fetchedAt,
            runId, projectCode, sellerSku).changes === 1
          if (inserted) saved++
          else skipped++
        }
        return { saved, skipped }
      })
    },
  }
}
