import type { DatabaseSync } from 'node:sqlite'
import type { NoonCachedProduct, NoonWarehouseStock } from '../../shared/cached-products.js'
import type { openNoonImageCache } from './image-cache.js'
import { noonUaeScope } from './scope.js'

// Used on selection and persistence so a stale result cannot update an excluded listing.
export const isLatestNoonMember = `EXISTS (
  SELECT 1 FROM noon_catalog_import_members AS member
  WHERE member.project_code = marketplace_listings.project_code
    AND member.partner_sku = marketplace_listings.partner_sku
    AND member.export_code = (
      SELECT export_code FROM noon_catalog_imports
      WHERE project_code = marketplace_listings.project_code AND country = marketplace_listings.country
        AND report_source = 'noon_production_api'
      ORDER BY imported_at DESC, rowid DESC LIMIT 1
    )
)`

const latestProductionImports = `
  SELECT project_code, country, export_code, imported_at, unique_partner_skus, total_rows, errors
  FROM (
    SELECT *, row_number() OVER (
      PARTITION BY project_code, country ORDER BY imported_at DESC, rowid DESC
    ) AS rank
    FROM noon_catalog_imports WHERE report_source = 'noon_production_api' AND country IN ('ae', 'sa')
  ) WHERE rank = 1
`

// An older importer stamped every member in the same transaction as its history row.
// Recover only a complete, unambiguous match. A later cache refresh may make recovery impossible.
const legacyMembership = `
  SELECT latest.project_code, latest.export_code, latest.country
  FROM latest
  JOIN marketplace_listings AS listing
    ON listing.marketplace = 'Noon' AND listing.project_code = latest.project_code
    AND listing.country = latest.country AND listing.last_fetched_at = latest.imported_at
  WHERE latest.errors = 0 AND latest.total_rows = latest.unique_partner_skus
    AND latest.unique_partner_skus > 0
    AND (SELECT count(*) FROM noon_catalog_imports AS history
      WHERE history.project_code = latest.project_code AND history.country = latest.country
        AND history.imported_at = latest.imported_at) = 1
  GROUP BY latest.project_code, latest.export_code, latest.country
  HAVING count(*) = latest.unique_partner_skus
    AND sum(CASE WHEN lower(trim(listing.listing_status)) = 'live' THEN 1 ELSE 0 END) = count(*)
`

const legacyMembers = `
  SELECT verified.project_code, verified.export_code, listing.partner_sku
  FROM (${legacyMembership}) AS verified
  JOIN latest ON latest.project_code = verified.project_code AND latest.country = verified.country
    AND latest.export_code = verified.export_code
  JOIN marketplace_listings AS listing
    ON listing.marketplace = 'Noon' AND listing.project_code = latest.project_code
    AND listing.country = latest.country AND listing.last_fetched_at = latest.imported_at
`

export function migrateNoonCatalogMembership(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE noon_catalog_import_members (
      project_code TEXT NOT NULL,
      export_code TEXT NOT NULL,
      partner_sku TEXT NOT NULL,
      PRIMARY KEY (project_code, export_code, partner_sku),
      FOREIGN KEY (project_code, export_code) REFERENCES noon_catalog_imports (project_code, export_code)
    ) STRICT;
    WITH latest AS (${latestProductionImports})
    INSERT INTO noon_catalog_import_members (project_code, export_code, partner_sku)
    ${legacyMembers};
  `)
}

export function prepareNoonCachedProducts(database: DatabaseSync, imageCache?: ReturnType<typeof openNoonImageCache>) {
  const hasTable = (name: string) => !!database.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
  ).get(name)
  const hasHistory = hasTable('noon_catalog_imports')
  const hasMembers = hasTable('noon_catalog_import_members')
  const hasNoonSku = !!database.prepare("SELECT 1 FROM pragma_table_info('marketplace_listings') WHERE name = 'noon_sku'").get()
  const hasDescription = !!database.prepare("SELECT 1 FROM pragma_table_info('marketplace_listings') WHERE name = 'description'").get()
  const hasPricing = !!database.prepare("SELECT 1 FROM pragma_table_info('marketplace_listings') WHERE name = 'noon_selling_price'").get()
  const members = hasMembers ? 'SELECT project_code, export_code, partner_sku FROM noon_catalog_import_members' :
    legacyMembers
  const select = database.prepare(`
    ${hasHistory ? `WITH latest AS (${latestProductionImports}), members AS (${members})` : ''}
    SELECT listing.rowid AS id, CASE listing.country WHEN 'sa' THEN 'Noon KSA' ELSE 'Noon UAE' END AS marketplace,
      listing.country AS storeCountry, listing.project_code AS projectCode, listing.partner_sku AS partnerSku,
      listing.psku_code AS pskuCode, listing.title, listing.listing_status AS listingStatus,
      listing.image_url AS imageUrl, sample.stock_quantity AS quantity,
      sample.last_fetched_at AS stockFetchedAt, listing.last_fetched_at AS lastFetchedAt,
      NULL AS marketplaceUpdatedAt
      ${hasNoonSku ? ', listing.noon_sku AS noonSku' : ''}
      ${hasDescription ? ', listing.description' : ''}
      ${hasPricing ? ', listing.noon_selling_price AS salePrice, listing.noon_price_checked_at AS priceCheckedAt' : ''}
      ${hasHistory ? `, EXISTS (SELECT 1 FROM latest WHERE latest.country = listing.country) AS hasProductionExport,
        CASE WHEN member.partner_sku IS NOT NULL THEN latest.imported_at END AS productionConfirmedAt` : ''}
    FROM marketplace_listings AS listing
    LEFT JOIN noon_product_samples AS sample
      ON listing.country = 'ae' AND sample.project_code = listing.project_code AND sample.partner_sku = listing.partner_sku
    ${hasHistory ? `
      LEFT JOIN latest ON latest.project_code = listing.project_code AND latest.country = listing.country
      LEFT JOIN members AS member ON member.project_code = latest.project_code
        AND member.export_code = latest.export_code AND member.partner_sku = listing.partner_sku` : ''}
    WHERE listing.marketplace = 'Noon' AND listing.country IN ('ae', 'sa')
    ORDER BY lastFetchedAt DESC, listing.rowid
  `)
  const selectWarehouseStock = prepareNoonWarehouseStock(database)
  return () => {
    const warehouseStock = new Map<number, NoonWarehouseStock[]>()
    for (const { listingId, warehouseActive, ...stock } of selectWarehouseStock()) {
      const entries = warehouseStock.get(listingId) ?? []
      entries.push({ ...stock, warehouseActive: warehouseActive === 1 })
      warehouseStock.set(listingId, entries)
    }
    return (select.all() as unknown as (NoonCachedProduct & { hasProductionExport?: number })[])
      .map(({ hasProductionExport, productionConfirmedAt, ...product }): NoonCachedProduct => {
        const cachedImageUrl = imageCache?.urlFor(product.imageUrl)
        const scope = noonUaeScope()
        const stock = warehouseStock.get(product.id)?.map(row => ({
          ...row,
          ...(product.marketplace === 'Noon UAE' && scope && scope.project === product.projectCode &&
            scope.warehouse === row.warehouseCode ? { selectedForUae: true } : {}),
        }))
        return {
          ...product,
          ...(hasProductionExport ? { productionConfirmedAt: productionConfirmedAt ?? null } : {}),
          ...(cachedImageUrl ? { cachedImageUrl } : {}),
          ...(stock ? { warehouseStock: stock } : {}),
        }
      })
  }
}

function prepareNoonWarehouseStock(database: DatabaseSync) {
  const select = database.prepare(`
    WITH ranked AS (
      SELECT listing.rowid AS listingId, snapshot.warehouse_code AS warehouseCode,
        snapshot.warehouse_name AS warehouseName, snapshot.fulfillment_system_code AS fulfillmentSystemCode,
        snapshot.warehouse_active AS warehouseActive, snapshot.outcome, snapshot.fetched_at AS checkedAt,
        first_value(CASE WHEN snapshot.outcome = 'confirmed' THEN snapshot.quantity END) OVER confirmed AS quantity,
        first_value(CASE WHEN snapshot.outcome = 'confirmed' THEN snapshot.fetched_at END) OVER confirmed AS confirmedAt,
        row_number() OVER latest AS rank
      FROM noon_inventory AS snapshot
      JOIN marketplace_listings AS listing ON listing.marketplace = snapshot.marketplace
        AND listing.project_code = snapshot.project_code AND listing.country = snapshot.country
        AND listing.partner_sku = snapshot.partner_sku
      WHERE snapshot.marketplace = 'Noon' AND snapshot.country IN ('ae', 'sa')
      WINDOW warehouse AS (PARTITION BY listing.rowid, snapshot.warehouse_code),
        latest AS (warehouse ORDER BY snapshot.fetched_at DESC, snapshot.rowid DESC),
        confirmed AS (warehouse ORDER BY (snapshot.outcome = 'confirmed') DESC,
          snapshot.fetched_at DESC, snapshot.rowid DESC)
    )
    SELECT listingId, warehouseCode, warehouseName, fulfillmentSystemCode, warehouseActive,
      outcome, checkedAt, quantity, confirmedAt
    FROM ranked WHERE rank = 1 ORDER BY listingId, warehouseCode
  `)
  return () => select.all() as unknown as
    (Omit<NoonWarehouseStock, 'warehouseActive'> & { listingId: number; warehouseActive: number })[]
}
