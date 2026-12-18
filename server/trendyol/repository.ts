import type { DatabaseSync } from 'node:sqlite'
import type { TrendyolCachedProduct } from '../../shared/cached-products.js'

export type TrendyolListing = Omit<TrendyolCachedProduct,
  'imageUrl' | 'marketplace' | 'storeCountry' | 'lastFetchedAt' | 'stockFetchedAt'> & {
  imageUrls: string[]
  stockModifiedAt: string | null
}

export function openTrendyolCacheReader(database: DatabaseSync) {
  const products = database.prepare(`
    SELECT variant_id AS id, 'Trendyol UAE' AS marketplace, 'ae' AS storeCountry,
      content_id AS contentId, product_main_id AS productMainId, seller_sku AS sellerSku,
      barcode, title, description, json_extract(image_urls, '$[0]') AS imageUrl,
      sale_price AS salePrice, list_price AS listPrice, quantity, stock_fetched_at AS stockFetchedAt,
      marketplace_updated_at AS marketplaceUpdatedAt, last_fetched_at AS lastFetchedAt
    FROM trendyol_uae_listings ORDER BY variant_id
  `)
  const success = database.prepare('SELECT last_successful_at FROM trendyol_uae_sync WHERE id = 1')
  return {
    readProducts: () => products.all() as unknown as TrendyolCachedProduct[],
    lastSuccessfulAt: () => success.get()?.last_successful_at as string | undefined ?? null,
  }
}

export function openTrendyolRepository(database: DatabaseSync) {
  const save = database.prepare(`
    INSERT INTO trendyol_uae_listings (variant_id, content_id, product_main_id, seller_sku,
      barcode, title, description, image_urls, sale_price, list_price, quantity,
      stock_fetched_at, stock_modified_at, marketplace_updated_at, last_fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (variant_id) DO UPDATE SET
      content_id = excluded.content_id, product_main_id = excluded.product_main_id,
      seller_sku = excluded.seller_sku, barcode = excluded.barcode, title = excluded.title,
      description = excluded.description, image_urls = excluded.image_urls,
      sale_price = excluded.sale_price, list_price = excluded.list_price,
      quantity = CASE WHEN excluded.barcode = barcode THEN coalesce(excluded.quantity, quantity)
        ELSE excluded.quantity END,
      stock_fetched_at = CASE WHEN excluded.quantity IS NULL AND excluded.barcode = barcode
        THEN stock_fetched_at ELSE excluded.stock_fetched_at END,
      stock_modified_at = CASE WHEN excluded.quantity IS NULL AND excluded.barcode = barcode
        THEN stock_modified_at ELSE excluded.stock_modified_at END,
      marketplace_updated_at = excluded.marketplace_updated_at, last_fetched_at = excluded.last_fetched_at
  `)
  const prune = database.prepare(`
    DELETE FROM trendyol_uae_listings WHERE variant_id NOT IN (SELECT value FROM json_each(?))
  `)
  const markSuccessful = database.prepare(`
    INSERT INTO trendyol_uae_sync (id, last_successful_at, seller_id) VALUES (1, ?, ?)
    ON CONFLICT (id) DO UPDATE SET last_successful_at = excluded.last_successful_at,
      seller_id = excluded.seller_id
  `)
  const scope = database.prepare('SELECT seller_id FROM trendyol_uae_sync WHERE id = 1')
  const hasListings = database.prepare('SELECT 1 FROM trendyol_uae_listings LIMIT 1')
  return {
    ...openTrendyolCacheReader(database),
    replaceApprovedListings(listings: readonly TrendyolListing[], synchronizedAt: string, sellerId: string) {
      if (!/^[1-9]\d{0,14}$/.test(sellerId)) throw new Error('Invalid Trendyol seller scope.')
      database.exec('BEGIN IMMEDIATE')
      try {
        const existing = scope.get()
        if ((existing && existing.seller_id !== sellerId) || (!existing && hasListings.get())) {
          throw new Error('Trendyol cache has a different or unknown seller. Use a separate database.')
        }
        for (const row of listings) {
          save.run(row.id, row.contentId, row.productMainId, row.sellerSku, row.barcode, row.title,
            row.description, JSON.stringify(row.imageUrls), row.salePrice, row.listPrice, row.quantity,
            row.quantity === null ? null : synchronizedAt, row.stockModifiedAt,
            row.marketplaceUpdatedAt, synchronizedAt)
        }
        prune.run(JSON.stringify(listings.map(row => row.id)))
        markSuccessful.run(synchronizedAt, sellerId)
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
  }
}
