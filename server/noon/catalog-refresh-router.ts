import express from 'express'
import { setTimeout as wait } from 'node:timers/promises'
import type { NoonCatalogRefreshJob, NoonCountry, NoonProductionSyncResults } from '../../shared/noon.js'
import type { openCatalogRepository } from '../catalog-repository.js'
import { CatalogReportError } from './catalog-report.js'
import { loadNoonCatalogueCredentials, NoonCatalogPollingTimeout } from './catalog-sync.js'
import { authorizedKsaWarehouses, hasProtectedKsaCredentials, loadNoonCredentials } from './credentials.js'
import { noonKsaProject } from './scope.js'
import { syncNoonProduction } from './production-sync.js'

type Repository = ReturnType<typeof openCatalogRepository>

export function createNoonCatalogRefreshRouter(
  repository: Repository, allowedOrigins: readonly string[],
  loadCredentials = loadNoonCredentials, request: typeof fetch = fetch,
  pause = wait, now = Date.now, ksaWarehouses: ReadonlySet<string> | undefined = authorizedKsaWarehouses(),
  ksaCredentialsAvailable = hasProtectedKsaCredentials(),
) {
  const router = express.Router()
  const uae = storeRouter('ae')
  const ksa = storeRouter('sa')
  router.use('/catalogue-refresh', (req, res, next) => {
    const country = req.query.country
    if (country === undefined || country === 'ae') uae(req, res, next)
    else if (country === 'sa') ksa(req, res, next)
    else res.status(400).json({ error: 'Unsupported Noon store.' })
  })
  return router

  function storeRouter(country: NoonCountry) {
    const store = express.Router()
    const warehouseStockEnabled = country === 'ae' || !!ksaWarehouses?.size
    const catalogueProject = country === 'sa' ? noonKsaProject() : undefined
    function canRefresh() {
      return country === 'ae' || (!!catalogueProject && (warehouseStockEnabled || (ksaCredentialsAvailable &&
        !!repository.noonImports.latestProductionCatalogue(country, catalogueProject))
      ))
    }
    let job: NoonCatalogRefreshJob = { state: 'idle' }
    let project: string | undefined
    let results: NoonProductionSyncResults | undefined
    let waitingUntil: number | undefined

    function sendStatus(response: express.Response, code: number) {
      try {
        const scope = project ?? catalogueProject
        const downstream = warehouseStockEnabled ? repository.noonProduction.pending(scope, country) : undefined
        const pendingProject = repository.pendingNoonExportProject(country, scope)
        const activeProject = scope ?? downstream?.projectCode ?? pendingProject
        const catalogue = repository.noonImports.latestProductionCatalogue(country, activeProject)
        const timestamps = repository.noonProduction.timestamps(activeProject, country)
        const resumeAvailable = !!downstream || (!!pendingProject && pendingProject === activeProject)
        const current = job.state === 'idle' && resumeAvailable ? { state: 'pending' } : job
        const cooldownUntil = job.state === 'running' ? waitingUntil :
          activeProject ? repository.noonProduction.nextRequestAt(activeProject) : undefined
        response.status(code).json({
          ...current,
          lastSuccessfulAt: catalogue?.synchronizedAt ?? null,
          catalogueProductCount: catalogue?.productCount ?? null,
          ...timestamps,
          stockAt: warehouseStockEnabled ? timestamps.stockAt : null,
          enabled: canRefresh(),
          warehouseStockEnabled,
          resumeAvailable,
          results,
          ...(cooldownUntil && cooldownUntil > now() ? { cooldownUntil } : {}),
        })
      } catch {
        response.status(503).json({ error: 'Could not read the local Noon synchronization history.' })
      }
    }

    async function refresh() {
      try {
        const credentials = await loadNoonCatalogueCredentials(country, loadCredentials)
        if (catalogueProject && credentials.projectCode !== catalogueProject) {
          throw new CatalogReportError('The protected credentials do not match the verified Noon KSA project.')
        }
        project = credentials.projectCode
        const result = await syncNoonProduction(repository, credentials, (stage, retryAt, progress) => {
          job = { state: 'running', stage, progress }
          waitingUntil = retryAt
        }, current => { results = { ...current } }, request, pause, now,
        { country, warehouseCodes: country === 'sa' ? ksaWarehouses : undefined })
        job = { state: 'succeeded', productCount: result.productCount }
      } catch (error) {
        job = error instanceof NoonCatalogPollingTimeout ? { state: 'timed-out', message: error.message } :
          { state: 'failed', message: error instanceof CatalogReportError
            ? error.message : 'Could not refresh the Noon catalogue.' }
      }
    }

    store.get('/', (_request, response) => sendStatus(response, 200))
    store.post('/', (request, response) => {
      const origin = request.get('origin')
      const site = request.get('sec-fetch-site')
      if (!origin || !allowedOrigins.includes(origin) || (site && site !== 'same-origin')) {
        response.status(403).json({ error: 'Same-origin Noon catalogue refresh required.' })
        return
      }
      if (!canRefresh()) {
        response.status(403).json({ error: 'Noon KSA synchronization requires verified authorization.' })
        return
      }
      if (job.state === 'running') {
        sendStatus(response, 409)
        return
      }
      job = { state: 'running', stage: 'authenticating' }
      results = undefined
      waitingUntil = undefined
      void refresh()
      sendStatus(response, 202)
    })

    return store
  }
}
