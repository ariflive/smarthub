import express from 'express'
import type { openCatalogRepository } from '../catalog-repository.js'
import { createAmazonSpApiClient, amazonSandboxSpApiEndpoint } from './client.js'
import { amazonRateScopeId, amazonSandboxRateScopeId, loadAmazonCredentials, loadAmazonSandboxCredentials, type AmazonCredentials } from './credentials.js'
import { syncAmazonReadData, type AmazonSyncClient } from './sync.js'
import { openAmazonRequestCoordinator, openAmazonSandboxRequestCoordinator } from './request-coordinator.js'

type Repository = ReturnType<typeof openCatalogRepository>

export type AmazonEnvironment = 'production' | 'sandbox'

export interface AmazonRouterOptions {
  enabled?: boolean
  environment?: AmazonEnvironment
  loadCredentials?: () => Promise<AmazonCredentials>
  createClient?: (credentials: AmazonCredentials) => AmazonSyncClient
  now?: () => number
}

function isAllowedOrigin(request: express.Request, allowedOrigins: readonly string[]) {
  const fetchSite = request.get('sec-fetch-site')
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = request.get('origin')
  return origin === undefined || allowedOrigins.includes(origin)
}

export function createAmazonRouter(repository: Repository, options: AmazonRouterOptions = {},
  allowedOrigins: readonly string[] = []) {
  const router = express.Router()
  let syncPending = false
  const environment = options.environment ?? 'production'

  const isSandbox = environment === 'sandbox'
  const enabled = isSandbox
    ? process.env.SMARTHUB_AMAZON_SANDBOX_READS === 'true'
    : (options.enabled ?? process.env.SMARTHUB_AMAZON_LIVE_READS === 'true')

  const getCredentials = isSandbox
    ? (options.loadCredentials ?? loadAmazonSandboxCredentials)
    : (options.loadCredentials ?? loadAmazonCredentials)

  const createClient = options.createClient ?? (credentials =>
    createAmazonSpApiClient(credentials,
      isSandbox
        ? repository.amazonRequests(amazonSandboxRateScopeId(credentials))
        : repository.amazonRequests(amazonRateScopeId(credentials)),
      undefined,
      { endpoint: isSandbox ? amazonSandboxSpApiEndpoint : undefined }
    ))

  const marketplaceLabel = isSandbox ? 'Amazon Sandbox' : 'Amazon UAE'
  const readsLabel = isSandbox ? 'sandboxReadsEnabled' : 'liveReadsEnabled'

  router.get('/status', (_request, response) => {
    response.json({ marketplace: marketplaceLabel, [readsLabel]: enabled })
  })

  router.post('/sync', async (_request, response) => {
    if (!isAllowedOrigin(_request, allowedOrigins)) {
      response.status(403).json({ error: 'Same-origin Amazon sync request required.' })
      return
    }
    if (!enabled) {
      const errorMsg = isSandbox
        ? 'Amazon Sandbox reads are disabled. Set SMARTHUB_AMAZON_SANDBOX_READS=true to enable.'
        : 'Amazon live reads are disabled.'
      response.status(503).json({ error: errorMsg })
      return
    }
    if (syncPending) {
      response.status(429).json({ error: 'An Amazon sync is already running. Try again shortly.' })
      return
    }
    syncPending = true
    try {
      const credentials = await getCredentials()
      if (!credentials.sellerId?.trim() || !credentials.projectCode?.trim()) {
        response.status(503).json({
          error: 'Amazon sync requires a configured seller ID and local project code.',
        })
        return
      }
      const result = await syncAmazonReadData(repository, credentials.projectCode,
        credentials.sellerId, createClient(credentials), options.now)
      response.json(result)
    } catch (error) {
      const alreadyRunning = error instanceof Error && error.message === 'Amazon sync is already running.'
      const failure = alreadyRunning
        ? { status: 409, message: 'An Amazon sync is already running. Try again shortly.' }
        : { status: 503, message: 'Amazon sync could not start. Check the local configuration and retry.' }
      console.error(JSON.stringify({ event: 'amazon_sync', outcome: 'failed',
        code: alreadyRunning ? 'sync_in_progress' : 'sync_start_failed', environment }))
      response.status(failure.status).json({ error: failure.message })
    } finally {
      syncPending = false
    }
  })

  return router
}
