import express from 'express'
import { isPartnerSku } from '../../shared/noon.js'
import { NoonError, readNoonOffer } from './client.js'
import { loadNoonCredentials } from './credentials.js'
import type { openCatalogRepository } from '../catalog-repository.js'

type Repository = ReturnType<typeof openCatalogRepository>

export function createNoonRouter(repository: Repository) {
const noonRouter = express.Router()
let lookupPending = false

noonRouter.post('/offer-lookup', express.json({ limit: '2kb' }), async (request, response) => {
  const sku: unknown = request.body?.partnerSku
  if (!isPartnerSku(sku)) {
    response.status(400).json({ error: 'Enter a valid Noon Partner SKU.' })
    return
  }
  if (lookupPending) {
    response.status(429).json({ error: 'A Noon lookup is already running. Try again shortly.' })
    return
  }

  lookupPending = true
  try {
    const credentials = await loadNoonCredentials().catch(() => {
      throw new NoonError(503, 'Noon credentials are missing or unreadable. Set them up on this Windows account.')
    })
    response.json(await readNoonOffer(sku, credentials, repository.noonRequests(credentials.projectCode)))
  } catch (error) {
    const failure = error instanceof NoonError ? error :
      new NoonError(502, 'Could not complete the Noon lookup. Check your connection and configuration, then retry.')
    console.error(JSON.stringify({ event: 'noon_offer_lookup', outcome: 'failed', status: failure.status }))
    response.status(failure.status).json({ error: failure.message })
  } finally {
    lookupPending = false
  }
})

const handleBodyError: express.ErrorRequestHandler = (_error, _request, response, _next) => {
  response.status(400).json({ error: 'Send a valid JSON Partner SKU.' })
}
noonRouter.use(handleBodyError)
return noonRouter
}
