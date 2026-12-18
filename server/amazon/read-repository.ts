import type { DatabaseSync } from 'node:sqlite'
import {
  isAmazonListingDetails,
  type AmazonInventoryResponse,
  type AmazonListingDetailsResponse,
  type AmazonListingsResponse,
} from '../../shared/amazon.js'
import type { AmazonSyncError, AmazonSyncRunsResponse } from '../../shared/amazon-sync-runs.js'
import { defaultPageLimit, maximumPageLimit } from '../../shared/pagination.js'

export interface AmazonReadRepository {
  readListings(options?: {
    limit?: number; offset?: number; search?: string; marketplace?: string
  }): AmazonListingsResponse
  readListingDetails(listingId: number): AmazonListingDetailsResponse | null
  readInventory(options?: {
    limit?: number; offset?: number; search?: string; marketplace?: string; source?: 'listing' | 'fba'
  }): AmazonInventoryResponse
  readSyncRuns(options?: {
    limit?: number; offset?: number; marketplace?: string
  }): AmazonSyncRunsResponse
}

export function openAmazonReadRepository(database: DatabaseSync, marketplaceLabel: 'Amazon UAE' | 'Amazon Sandbox' = 'Amazon UAE'): AmazonReadRepository {
  const marketplaceFilter = marketplaceLabel === 'Amazon Sandbox' ? 'Amazon Sandbox' : 'Amazon UAE'
  return {
    readListings(options: {
      limit?: number; offset?: number; search?: string; marketplace?: string
    } = {}): AmazonListingsResponse {
      const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
      const offset = Math.max(0, options.offset ?? 0)
      if (options.marketplace && options.marketplace !== marketplaceFilter) {
        return { source: 'sqlite-amazon-listings', items: [], total: 0, limit, offset }
      }
      const search = options.search?.trim() ?? ''
      const from = `FROM marketplace_listings AS listing
        WHERE listing.marketplace = 'Amazon' AND listing.country = 'ae'
        ${search ? `AND (
          instr(lower(listing.partner_sku), lower(?)) > 0 OR
          instr(lower(coalesce(listing.asin, '')), lower(?)) > 0 OR
          instr(lower(coalesce(listing.title, '')), lower(?)) > 0
        )` : ''}`
      const parameters = search ? [search, search, search] : []
      const total = database.prepare(`SELECT count(*) AS count ${from}`).get(...parameters)?.count as number
      const items = database.prepare(`
        SELECT listing.rowid AS id, ? AS marketplace,
          listing.project_code AS projectCode, listing.partner_sku AS sellerSku,
          listing.asin, listing.title, listing.image_url AS imageUrl,
          listing.last_fetched_at AS lastFetchedAt
        ${from}
        ORDER BY listing.partner_sku COLLATE NOCASE, listing.partner_sku, listing.rowid
        LIMIT ? OFFSET ?
      `).all(marketplaceLabel, ...parameters, limit, offset) as unknown as AmazonListingsResponse['items']
      return { source: 'sqlite-amazon-listings', items, total, limit, offset }
    },
    readListingDetails(listingId: number): AmazonListingDetailsResponse | null {
      const row = database.prepare(`
        SELECT listing.rowid AS listingId, listing.partner_sku AS sellerSku, listing.asin,
          details.details_json AS detailsJson, details.status,
          details.last_attempted_at AS lastAttemptedAt,
          details.last_fetched_at AS lastFetchedAt, details.error_code AS lastErrorCode
        FROM marketplace_listings AS listing
        LEFT JOIN amazon_listing_details AS details
          ON details.marketplace = listing.marketplace
          AND details.project_code = listing.project_code
          AND details.country = listing.country
          AND details.partner_sku = listing.partner_sku
        WHERE listing.rowid = ? AND listing.marketplace = 'Amazon' AND listing.country = 'ae'
      `).get(listingId) as {
        listingId: number
        sellerSku: string
        asin: string | null
        detailsJson: string | null
        status: AmazonListingDetailsResponse['status'] | null
        lastAttemptedAt: string | null
        lastFetchedAt: string | null
        lastErrorCode: string | null
      } | undefined
      if (!row) return null
      const details = row.detailsJson === null ? null : JSON.parse(row.detailsJson) as unknown
      if (details !== null && !isAmazonListingDetails(details)) {
        throw new Error('Stored Amazon listing details are invalid.')
      }
      return {
        source: 'sqlite-amazon-listing-details',
        listingId: row.listingId,
        marketplace: marketplaceLabel,
        sellerSku: row.sellerSku,
        asin: row.asin,
        details,
        status: row.status ?? 'pending',
        lastAttemptedAt: row.lastAttemptedAt,
        lastFetchedAt: row.lastFetchedAt,
        lastErrorCode: row.lastErrorCode,
      }
    },
    readInventory(options: {
      limit?: number; offset?: number; search?: string; marketplace?: string; source?: 'listing' | 'fba'
    } = {}): AmazonInventoryResponse {
      const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
      const offset = Math.max(0, options.offset ?? 0)
      if (options.marketplace && options.marketplace !== marketplaceFilter) {
        return { source: 'sqlite-amazon-inventory', items: [], total: 0, limit, offset }
      }
      const search = options.search?.trim() ?? ''
      const from = `FROM amazon_inventory_snapshots AS snapshot
        JOIN marketplace_listings AS listing
          ON listing.marketplace = snapshot.marketplace
          AND listing.project_code = snapshot.project_code
          AND listing.country = snapshot.country
          AND listing.partner_sku = snapshot.partner_sku
        WHERE snapshot.marketplace = 'Amazon' AND snapshot.country = 'ae'
        ${options.source ? 'AND snapshot.source = ?' : ''}
        ${search ? `AND (
          instr(lower(snapshot.partner_sku), lower(?)) > 0 OR
          instr(lower(coalesce(snapshot.asin, '')), lower(?)) > 0 OR
          instr(lower(coalesce(listing.title, '')), lower(?)) > 0 OR
          instr(lower(coalesce(snapshot.product_name, '')), lower(?)) > 0 OR
          instr(lower(coalesce(snapshot.fn_sku, '')), lower(?)) > 0 OR
          instr(lower(coalesce(snapshot.fulfillment_channel_code, '')), lower(?)) > 0
        )` : ''}`
      const parameters = [
        ...(options.source ? [options.source] : []),
        ...(search ? Array(6).fill(search) : []),
      ]
      const total = database.prepare(`SELECT count(*) AS count ${from}`).get(...parameters)?.count as number
      const items = database.prepare(`
        SELECT snapshot.id, ? AS marketplace,
          snapshot.project_code AS projectCode, snapshot.partner_sku AS sellerSku,
          snapshot.source, snapshot.asin, snapshot.fn_sku AS fnSku,
          coalesce(snapshot.product_name, listing.title) AS productName,
          snapshot.fulfillment_channel_code AS fulfillmentChannelCode,
          snapshot.quantity, snapshot.total_quantity AS totalQuantity,
          snapshot.fulfillable_quantity AS fulfillableQuantity,
          snapshot.inbound_working_quantity AS inboundWorkingQuantity,
          snapshot.inbound_shipped_quantity AS inboundShippedQuantity,
          snapshot.inbound_receiving_quantity AS inboundReceivingQuantity,
          snapshot.total_reserved_quantity AS totalReservedQuantity,
          snapshot.pending_customer_order_quantity AS pendingCustomerOrderQuantity,
          snapshot.pending_transshipment_quantity AS pendingTransshipmentQuantity,
          snapshot.fc_processing_quantity AS fcProcessingQuantity,
          snapshot.total_researching_quantity AS totalResearchingQuantity,
          snapshot.total_unfulfillable_quantity AS totalUnfulfillableQuantity,
          snapshot.customer_damaged_quantity AS customerDamagedQuantity,
          snapshot.warehouse_damaged_quantity AS warehouseDamagedQuantity,
          snapshot.distributor_damaged_quantity AS distributorDamagedQuantity,
          snapshot.carrier_damaged_quantity AS carrierDamagedQuantity,
          snapshot.defective_quantity AS defectiveQuantity,
          snapshot.expired_quantity AS expiredQuantity,
          snapshot.fetched_at AS fetchedAt, snapshot.run_id AS runId
        ${from}
        ORDER BY snapshot.fetched_at DESC, snapshot.id DESC
        LIMIT ? OFFSET ?
      `).all(marketplaceLabel, ...parameters, limit, offset) as unknown as AmazonInventoryResponse['items']
      return { source: 'sqlite-amazon-inventory', items, total, limit, offset }
    },
    readSyncRuns(options: {
      limit?: number; offset?: number; marketplace?: string
    } = {}): AmazonSyncRunsResponse {
      const limit = Math.min(maximumPageLimit, Math.max(1, options.limit ?? defaultPageLimit))
      const offset = Math.max(0, options.offset ?? 0)
      if (options.marketplace && options.marketplace !== marketplaceFilter) {
        return { source: 'sqlite-amazon-sync-runs', items: [], total: 0, limit, offset }
      }
      const total = database.prepare(`
        SELECT count(*) AS count FROM amazon_sync_runs WHERE marketplace = 'Amazon'
      `).get()?.count as number
      const rows = database.prepare(`
        SELECT id, ? AS marketplace, project_code AS projectCode, status,
          started_at AS startedAt, ended_at AS endedAt, listing_count AS listingCount,
          catalog_count AS catalogCount, listing_details_count AS listingDetailsCount,
          fba_count AS fbaCount, fba_skipped_count AS fbaSkippedCount
        FROM amazon_sync_runs WHERE marketplace = 'Amazon'
        ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?
      `).all(marketplaceLabel, limit, offset) as Omit<AmazonSyncRunsResponse['items'][number], 'errors'>[]
      const items = rows.map(row => ({
        ...row,
        errors: database.prepare(`
          SELECT phase, code, detail, status_code AS statusCode
          FROM amazon_sync_run_errors WHERE run_id = ? ORDER BY id
        `).all(row.id) as unknown as AmazonSyncError[],
      }))
      return { source: 'sqlite-amazon-sync-runs', items, total, limit, offset }
    },
  }
}
