import express from 'express'
import { isAbsolute, join } from 'node:path'
import type { TrendyolSyncJob } from '../../shared/trendyol-sync.js'
import { loadTrendyolCredentials } from './credentials.js'
import type { openTrendyolRepository } from './repository.js'
import { syncTrendyolUae } from './sync.js'

export function createTrendyolRefreshRouter(
  repository: ReturnType<typeof openTrendyolRepository>, allowedOrigins: readonly string[],
  enabled = process.env.SMARTHUB_TRENDYOL_LIVE_READS === 'true',
  loadCredentials = loadTrendyolCredentials, sync = syncTrendyolUae,
) {
  const router = express.Router()
  let job: TrendyolSyncJob = { state: 'idle' }

  function sendStatus(response: express.Response, code: number) {
    try {
      response.status(code).json({ ...job, enabled, lastSuccessfulAt: repository.lastSuccessfulAt() })
    } catch {
      response.status(503).json({ error: 'Could not read Trendyol synchronization status.' })
    }
  }

  async function refresh() {
    try {
      const localAppData = process.env.LOCALAPPDATA
      if (!localAppData || !isAbsolute(localAppData)) throw new Error('Windows LocalAppData is unavailable.')
      const credentials = await loadCredentials().catch(() => {
        throw new Error('Could not load Trendyol credentials. Provision them under the Windows account running SmartHub.')
      })
      const listingCount = await sync(repository, credentials, join(localAppData, 'SmartHub'), progress => {
        job = { state: 'running', progress }
      })
      job = { state: 'succeeded', listingCount }
    } catch (error) {
      const message = error instanceof Error && !('code' in error) ? error.message : 'Could not refresh the Trendyol UAE catalogue.'
      job = { state: 'failed', message }
      console.error(JSON.stringify({ event: 'trendyol_uae_refresh', outcome: 'failed' }))
    }
  }

  router.get('/', (_request, response) => sendStatus(response, 200))
  router.post('/', (request, response) => {
    const origin = request.get('origin')
    const site = request.get('sec-fetch-site')
    if (!origin || !allowedOrigins.includes(origin) || (site && site !== 'same-origin')) {
      response.status(403).json({ error: 'Same-origin Trendyol UAE refresh required.' })
      return
    }
    if (!enabled) {
      response.status(403).json({ error: 'Trendyol UAE Production reads are disabled.' })
      return
    }
    if (job.state === 'running') {
      sendStatus(response, 409)
      return
    }
    job = { state: 'running' }
    sendStatus(response, 202)
    void refresh()
  })
  return router
}
