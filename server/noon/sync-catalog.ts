import { openCatalogRepository } from '../catalog-repository.js'
import { CatalogReportError } from './catalog-report.js'
import { catalogSyncFailure, isNoonCatalogSyncInput, loadNoonCatalogueCredentials, refreshNoonProductionCatalog,
  syncNoonProductionCatalog } from './catalog-sync.js'
import { authorizedKsaWarehouses } from './credentials.js'
import { noonKsaProject } from './scope.js'

async function main() {
  const args = process.argv.slice(2)
  const ksaLive = args[0] === '--ksa-live'
  if (ksaLive && args[1] !== '--authorized') {
    throw new CatalogReportError('After Noon confirms KSA report authorization, provide --authorized to request a KSA live catalogue.')
  }
  const [exportCode, count, ...remaining] = ksaLive ? args.slice(2) : args
  const country = ksaLive ? 'sa' : remaining.shift() ?? 'ae'
  const requestNewExport = ksaLive && exportCode === undefined
  const expectedUniqueSkus = /^\d+$/.test(count ?? '') ? Number(count) : NaN
  if (remaining.length || (country !== 'ae' && country !== 'sa') ||
    (!requestNewExport && !isNoonCatalogSyncInput(exportCode, expectedUniqueSkus, country))) {
    throw new CatalogReportError('Provide an existing Noon export code, its verified SKU count, and optionally ae or sa. Zero is accepted for KSA.')
  }
  if (!ksaLive && country === 'sa' && !authorizedKsaWarehouses()?.size) {
    throw new CatalogReportError('Noon KSA synchronization requires verified authorization.')
  }
  const credentials = await loadNoonCatalogueCredentials(country)
  if (ksaLive && (!noonKsaProject() || credentials.projectCode !== noonKsaProject())) {
    throw new CatalogReportError('Protected Noon credentials must match the configured KSA project.')
  }
  let repository
  try {
    repository = openCatalogRepository()
  } catch (error) {
    throw catalogSyncFailure('SQLite open or migration', error)
  }
  let result
  try {
    result = requestNewExport
      ? await refreshNoonProductionCatalog(repository, credentials, stage => console.error(`Noon KSA catalogue: ${stage}`),
        undefined, undefined, false, undefined, 'sa')
      : await syncNoonProductionCatalog(repository, credentials, exportCode, expectedUniqueSkus, undefined, undefined, country)
    if (ksaLive && result.uniquePartnerSkus === 0) {
      repository.noonProduction.complete(credentials.projectCode, result.exportCode, result.lastSuccessfulImportTime, 'sa')
    }
  } catch (error) {
    try { repository.close() } catch { /* Preserve the original sync failure. */ }
    throw error
  }
  try {
    repository.close()
  } catch (error) {
    throw catalogSyncFailure('SQLite close', error)
  }
  console.log(JSON.stringify(result, null, 2))
}

main().catch(error => {
  if (error instanceof CatalogReportError) console.error(error.message)
  else console.error('Unexpected Noon catalogue CLI failure.')
  process.exitCode = 1
})
