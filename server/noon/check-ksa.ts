import { isPartnerSku } from '../../shared/noon.js'
import { openCatalogRepository } from '../catalog-repository.js'
import { downloadCatalogReportBytes } from './catalog-download.js'
import { CatalogReportError, parseCatalogReport } from './catalog-report.js'
import { catalogueCategory, isLiveCatalogueExport, isNoonExportCode,
  loadNoonCatalogueCredentials } from './catalog-sync.js'
import { NoonError, openNoonProductSession } from './client.js'
import { noonKsaProject } from './scope.js'
import { NoonInventoryError } from './inventory.js'

async function main() {
  const [authorization, exportCode, ...extra] = process.argv.slice(2)
  if (authorization !== '--authorized' || extra.length || (exportCode !== undefined && !isNoonExportCode(exportCode))) {
    throw new CatalogReportError('After Noon confirms KSA read authorization, provide --authorized and optionally an existing KSA export code.')
  }
  const credentials = await loadNoonCatalogueCredentials('sa')
  const project = credentials.projectCode
  if (!noonKsaProject() || project !== noonKsaProject()) {
    throw new CatalogReportError('Protected Noon credentials must match the configured KSA project.')
  }

  const repository = openCatalogRepository()
  try {
    const session = await openNoonProductSession(credentials, repository.noonRequests(project))
    const categories = await session.listExportCategories()
    const catalogueCategoryAvailable = categories.includes(catalogueCategory)
    const projectWarehouses = await session.readWarehouses()
    let verifiedCatalogueRows: number | undefined
    if (exportCode !== undefined) {
      const status = await session.getExportStatus(exportCode)
      if (status.export_status !== 'COMPLETE' || !isLiveCatalogueExport(status, exportCode, project, 'sa')) {
        throw new CatalogReportError('Noon did not confirm a completed KSA live catalogue export for this project.')
      }
      const report = parseCatalogReport(await downloadCatalogReportBytes(status, 'storage.googleapis.com', fetch))
      if (report.columns.filter(column => column === 'noon_status').length !== 1 ||
          report.totalRows !== report.uniquePartnerSkus ||
          report.listings.some(listing => !isPartnerSku(listing.partnerSku) ||
            listing.listingStatus?.trim().toLowerCase() !== 'live')) {
        throw new CatalogReportError('Noon returned an invalid live catalogue report.')
      }
      verifiedCatalogueRows = report.totalRows
    }
    console.log(JSON.stringify({
      project, requestedCountry: 'sa', catalogueCategoryAvailable, verifiedCatalogueRows,
      warehouseScope: 'project-wide; verify country in Seller Lab', projectWarehouses,
    }, null, 2))
    if (!catalogueCategoryAvailable) throw new CatalogReportError('The Noon Partner Catalogue report category is unavailable.')
  } finally {
    repository.close()
  }
}

main().catch(error => {
  if (error instanceof CatalogReportError || error instanceof NoonError || error instanceof NoonInventoryError) {
    console.error(error.message)
  } else {
    console.error(error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
      ? 'The Noon KSA Production check timed out.'
      : 'The Noon KSA Production check could not complete.')
  }
  process.exitCode = 1
})
