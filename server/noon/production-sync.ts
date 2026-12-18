import { setTimeout as wait } from 'node:timers/promises'
import type { NoonCatalogRefreshStage, NoonCountry, NoonProductionSyncResults } from '../../shared/noon.js'
import type { SyncProgressCounts } from '../../shared/sync-progress.js'
import type { openCatalogRepository } from '../catalog-repository.js'
import { CatalogReportError } from './catalog-report.js'
import { refreshNoonProductionCatalog } from './catalog-sync.js'
import { NoonError, openNoonProductSession } from './client.js'
import type { NoonCredentials } from './credentials.js'
import { NoonInventoryError, retrieveNoonInventory } from './inventory.js'
import { syncNoonHeroImages } from './hero-images.js'
import { syncNoonMetadata } from './metadata-sync.js'
import { syncNoonPricing } from './pricing.js'

const maxCooldownWaitMs = 120_000

export async function syncNoonProduction(
  repository: ReturnType<typeof openCatalogRepository>, credentials: NoonCredentials,
  progress: (stage: NoonCatalogRefreshStage, retryAt?: number, counts?: SyncProgressCounts) => void,
  report: (results: NoonProductionSyncResults) => void,
  request: typeof fetch = fetch,
  pause = wait,
  now = Date.now,
  { country = 'ae', warehouseCodes }: { country?: NoonCountry; warehouseCodes?: ReadonlySet<string> } = {},
) {
  const catalogueOnly = country === 'sa' && !warehouseCodes?.size
  const project = credentials.projectCode
  async function waitForProject() {
    const deadline = now() + maxCooldownWaitMs
    for (;;) {
      const retryAt = repository.noonProduction.nextRequestAt(project)
      const delay = retryAt - now()
      if (delay <= 0) return
      if (retryAt > deadline) throw new CatalogReportError('A Noon job or cooldown is active. Resume when the wait ends.')
      progress('cooldown', retryAt)
      await pause(delay)
    }
  }

  await waitForProject()
  const pending = catalogueOnly ? undefined : repository.noonProduction.pending(project, country)
  const catalog = pending ? { exportCode: pending.exportCode, uniquePartnerSkus: pending.productCount } :
    await refreshNoonProductionCatalog(repository, credentials, progress, request, pause, true, now, country)
  if (catalog.uniquePartnerSkus === null || (country === 'ae' && catalog.uniquePartnerSkus === 0)) {
    throw new CatalogReportError('The saved Noon catalogue count is unavailable.')
  }
  const results: NoonProductionSyncResults = { productCount: catalog.uniquePartnerSkus }
  report(results)

  function verifyCatalogue() {
    if (repository.noonProduction.pending(project, country)?.exportCode !== catalog.exportCode) {
      throw new CatalogReportError('The Noon catalogue changed during synchronization. Resume from the Products page.')
    }
  }

  if (results.productCount === 0) {
    verifyCatalogue()
    repository.noonProduction.complete(project, catalog.exportCode, new Date(now()).toISOString(), country)
    return results
  }

  progress('pricing')
  const pricing = await syncNoonPricing(repository, project, country, catalog.exportCode,
    () => openNoonProductSession(credentials, repository.noonRequests(project), request),
    now, counts => progress('pricing', undefined, counts))
  Object.assign(results, pricing)
  report(results)
  if (catalogueOnly) return results

  await waitForProject()
  verifyCatalogue()
  progress('metadata')
  const metadata = await syncNoonMetadata(repository, project,
    () => openNoonProductSession(credentials, repository.noonRequests(project), request),
    pause, now, { country, productionOnly: true, onProgress: counts => progress('metadata', undefined, counts) })
  results.metadataEnriched = metadata.enriched
  results.metadataFailed = metadata.failed
  report(results)
  if ('stopped' in metadata) throw new CatalogReportError(`Metadata: ${metadata.stopped}`)

  verifyCatalogue()
  const images = await syncNoonHeroImages(repository, credentials, country, request, pause, {
    progress: counts => progress('images', undefined, counts),
  })
  if (images.parents) {
    results.imagesSaved = images.saved
    results.imagesMissing = images.missing
    report(results)
  }

  await waitForProject()
  verifyCatalogue()
  progress('stock')
  try {
    const stock = await retrieveNoonInventory(repository, project,
      () => openNoonProductSession(credentials, repository.noonRequests(project), request, 15 * 60_000),
      pause, now, { country, warehouseCodes, productionOnly: true, limit: 2_147_483_647,
        onProgress: counts => progress('stock', undefined, counts) })
    results.stockConfirmed = stock.confirmed
    results.stockUnavailable = stock.unavailable
    results.stockFailed = stock.failed + stock.ambiguous
    report(results)
    if (!stock.confirmed || results.stockFailed) {
      throw new CatalogReportError('Some warehouse quantities could not be confirmed. Saved quantities were retained.')
    }
  } catch (error) {
    if (error instanceof CatalogReportError) throw error
    const detail = error instanceof NoonError || error instanceof NoonInventoryError ? error.message :
      error instanceof Error && error.name === 'TimeoutError' ? 'The request timed out.' : 'The stock check could not complete.'
    throw new CatalogReportError(`Warehouse stock: ${detail}`)
  }
  if (metadata.failed) throw new CatalogReportError('Some product metadata could not be read. Saved metadata was retained.')
  verifyCatalogue()
  repository.noonProduction.complete(project, catalog.exportCode, new Date(now()).toISOString(), country)
  return results
}
