import type { DatabaseSync } from 'node:sqlite'
import type { NoonCountry } from '../../shared/noon.js'

export function openNoonProductionState(database: DatabaseSync) {
  return {
    pending(project?: string, country: NoonCountry = 'ae') {
      return database.prepare(`
        SELECT sync.project_code AS projectCode, sync.export_code AS exportCode, report.unique_partner_skus AS productCount
        FROM noon_production_sync AS sync
        JOIN noon_catalog_imports AS report
          ON report.project_code = sync.project_code AND report.export_code = sync.export_code AND report.country = sync.country
        WHERE sync.country = ? AND sync.finished_at IS NULL
          AND (? IS NULL OR sync.project_code = ?)
          AND sync.export_code = (
            SELECT export_code FROM noon_catalog_imports
            WHERE project_code = sync.project_code AND country = sync.country AND report_source = 'noon_production_api'
            ORDER BY imported_at DESC, rowid DESC LIMIT 1
          )
        ORDER BY report.imported_at DESC LIMIT 1
      `).get(country, project ?? null, project ?? null) as
        { projectCode: string; exportCode: string; productCount: number } | undefined
    },
    complete(project: string, exportCode: string, at: string, country: NoonCountry = 'ae') {
      database.prepare(`
        UPDATE noon_production_sync SET finished_at = ?, last_success_at = ?
        WHERE project_code = ? AND country = ? AND export_code = ?
      `).run(at, at, project, country, exportCode)
    },
    nextRequestAt(project: string) {
      const row = database.prepare(`
        SELECT max(
          coalesce((SELECT next_run_at FROM noon_sample_limits WHERE project_code = ?), 0),
          coalesce((SELECT cooldown_until FROM noon_request_cooldowns WHERE project_code = ?), 0)
        ) AS nextAt
      `).get(project, project)
      return Number(row?.nextAt ?? 0)
    },
    timestamps(project?: string, country: NoonCountry = 'ae') {
      const scope = project ?? null
      return database.prepare(`
        SELECT
          (SELECT max(metadata_fetched_at) FROM marketplace_listings
            WHERE marketplace = 'Noon' AND country = ? AND (? IS NULL OR project_code = ?)) AS metadataAt,
          (SELECT max(fetched_at) FROM noon_inventory
            WHERE marketplace = 'Noon' AND country = ? AND outcome = 'confirmed'
              AND (? IS NULL OR project_code = ?)) AS stockAt,
          (SELECT max(last_success_at) FROM noon_production_sync WHERE country = ?
            AND (? IS NULL OR project_code = ?)) AS pipelineAt
      `).get(country, scope, scope, country, scope, scope, country, scope, scope) as
        { metadataAt: string | null; stockAt: string | null; pipelineAt: string | null }
    },
  }
}
