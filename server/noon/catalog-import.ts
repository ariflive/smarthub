import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { CatalogReportError, type parseCatalogReport } from './catalog-report.js'

interface CatalogImportSummary {
  country: string
  totalRowsProcessed: number
  newRecordsInserted: number
  existingRecordsUpdated: number
  duplicateRecordsMerged: number
  importErrors: number
  lastSuccessfulImportTime: string
  reportSource: string
  uniquePartnerSkus: number | null
  rowsWithDescription: number | null
  rowsWithImageUrl: number | null
  reportScope: string
  databaseRecordCount: number | null
}

export function openNoonImportStore(database: DatabaseSync) {
  function readImport(project: string, reportId: string) {
    const summary = database.prepare(`
      SELECT country, total_rows AS totalRowsProcessed, inserted AS newRecordsInserted,
        updated AS existingRecordsUpdated, duplicates AS duplicateRecordsMerged, errors AS importErrors,
        imported_at AS lastSuccessfulImportTime, report_source AS reportSource,
        unique_partner_skus AS uniquePartnerSkus, rows_with_description AS rowsWithDescription,
        rows_with_image_url AS rowsWithImageUrl, report_scope AS reportScope,
        cached_listing_count AS databaseRecordCount
      FROM noon_catalog_imports WHERE project_code = ? AND export_code = ?
    `).get(project, reportId)
    return summary as CatalogImportSummary | undefined
  }

  return {
    readImport,
    latestProductionCatalogue(country: string, project?: string) {
      return database.prepare(`
        SELECT export_code AS exportCode, imported_at AS synchronizedAt, unique_partner_skus AS productCount
        FROM noon_catalog_imports
        WHERE report_source = 'noon_production_api' AND country = ? AND (? IS NULL OR project_code = ?)
        ORDER BY imported_at DESC, rowid DESC LIMIT 1
      `).get(country, project ?? null, project ?? null) as
        { exportCode: string; synchronizedAt: string; productCount: number | null } | undefined
    },
    lastProductionSync(country = 'ae', project?: string) {
      const row = database.prepare(`
        SELECT max(imported_at) AS synchronizedAt FROM noon_catalog_imports
        WHERE report_source = 'noon_production_api' AND country = ? AND (? IS NULL OR project_code = ?)
      `).get(country, project ?? null, project ?? null)
      return typeof row?.synchronizedAt === 'string' ? row.synchronizedAt : null
    },
    importReport(project: string, country: string, report: ReturnType<typeof parseCatalogReport>,
      fetchedAt: string, production?: { exportCode: string; reservationUntil: number; trackPipeline?: boolean }) {
      const reportId = production?.exportCode ?? randomUUID()
      try {
        database.exec('BEGIN IMMEDIATE')
      } catch (cause) {
        throw new CatalogReportError('Could not begin the SQLite import transaction.', { cause })
      }
      try {
        if (production) {
          const existing = readImport(project, reportId)
          if (existing) {
            if (existing.country !== country) throw new CatalogReportError('This Noon export is already associated with another store.')
            database.exec('COMMIT')
            return { ...existing, alreadyImported: true }
          }
          const ownsReservation = database.prepare(`
            SELECT 1 FROM noon_sample_limits WHERE project_code = ? AND next_run_at = ? AND next_run_at > ?
          `).get(project, production.reservationUntil, Date.now())
          if (!ownsReservation) throw new CatalogReportError('The Noon synchronization reservation expired or changed.')
        }
        const exists = database.prepare(`
          SELECT 1 FROM marketplace_listings
          WHERE marketplace = 'Noon' AND project_code = ? AND country = ? AND partner_sku = ?
        `)
        const upsert = database.prepare(`
          INSERT INTO marketplace_listings (marketplace, project_code, country, partner_sku,
            psku_code, noon_sku, title, description, listing_status, image_url, last_fetched_at)
          VALUES ('Noon', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (marketplace, project_code, country, partner_sku) DO UPDATE SET
            psku_code = coalesce(excluded.psku_code, marketplace_listings.psku_code),
            noon_sku = coalesce(excluded.noon_sku, marketplace_listings.noon_sku),
            title = coalesce(excluded.title, marketplace_listings.title),
            description = coalesce(excluded.description, marketplace_listings.description),
            listing_status = coalesce(excluded.listing_status, marketplace_listings.listing_status),
            image_url = coalesce(excluded.image_url, marketplace_listings.image_url),
            last_fetched_at = excluded.last_fetched_at
          WHERE excluded.last_fetched_at >= marketplace_listings.last_fetched_at
        `)
        const seen = new Set<string>()
        let inserted = 0
        let updated = 0
        let duplicates = 0
        for (const listing of report.listings) {
          if (seen.has(listing.partnerSku)) duplicates++
          else if (exists.get(project, country, listing.partnerSku)) updated++
          else inserted++
          seen.add(listing.partnerSku)
          upsert.run(project, country, listing.partnerSku, listing.pskuCode, listing.noonSku,
            listing.title, listing.description, listing.listingStatus, listing.imageUrl, fetchedAt)
        }
        const cachedListingCount = database.prepare(`
          SELECT count(*) AS count FROM marketplace_listings
          WHERE marketplace = 'Noon' AND project_code = ? AND country = ?
        `).get(project, country)?.count as number
        database.prepare(`
          INSERT INTO noon_catalog_imports (project_code, export_code, country, total_rows,
            inserted, updated, duplicates, errors, imported_at, report_source, unique_partner_skus,
            rows_with_description, rows_with_image_url, report_scope, cached_listing_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown_or_filtered', ?)
        `).run(project, reportId, country, report.totalRows, inserted,
          updated, duplicates, report.totalRows - report.listings.length, fetchedAt,
          production ? 'noon_production_api' : 'seller_lab_partner_catalog',
          report.uniquePartnerSkus, report.rowsWithDescription, report.rowsWithImageUrl, cachedListingCount)
        if (production) {
          const insertMember = database.prepare(`
            INSERT INTO noon_catalog_import_members (project_code, export_code, partner_sku)
            VALUES (?, ?, ?)
          `)
          for (const sku of seen) insertMember.run(project, reportId, sku)
          const closedPending = database.prepare(`
            UPDATE noon_catalog_exports SET completed = 1, export_code = ?
            WHERE country = ? AND project_code = ? AND completed = 0 AND (export_code = ? OR export_code IS NULL)
          `).run(reportId, country, project, reportId)
          if (production.trackPipeline || closedPending.changes === 1) {
            database.prepare(`
              INSERT INTO noon_production_sync (project_code, country, export_code) VALUES (?, ?, ?)
              ON CONFLICT (project_code, country) DO UPDATE SET export_code = excluded.export_code, finished_at = NULL
            `).run(project, country, reportId)
          }
        }
        const summary = readImport(project, reportId)
        if (!summary) throw new CatalogReportError('SQLite did not retain the catalogue import history.')
        database.exec('COMMIT')
        return { ...summary, alreadyImported: false }
      } catch (error) {
        try {
          database.exec('ROLLBACK')
        } catch (cause) {
          throw new CatalogReportError('SQLite import failed and rollback could not be confirmed.', { cause })
        }
        if (error instanceof CatalogReportError) throw error
        throw new CatalogReportError('The SQLite import failed. All changes from this import were rolled back.', { cause: error })
      }
    },
  }
}
