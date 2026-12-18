import express from 'express'
import type { CachedProductsResponse } from '../shared/cached-products.js'
import type { InventorySnapshotsResponse } from '../shared/inventory.js'
import type { InventoryRunsResponse } from '../shared/inventory-runs.js'
import type { AmazonReadRepository } from './amazon/read-repository.js'
import { defaultPageLimit, maximumPageLimit } from '../shared/pagination.js'
import { createNoonImageRouter, type openNoonImageCache } from './noon/image-cache.js'
import { trendyolRefreshEndpoint } from '../shared/trendyol-sync.js'

interface ReadOnlyCatalog {
  noonImageCache?: ReturnType<typeof openNoonImageCache>
  trendyolLastSuccessfulAt?(): string | null
  readCachedProducts(): CachedProductsResponse
  readNoonInventorySnapshots(options: {
    limit?: number; offset?: number; search?: string; marketplace?: string
  }): InventorySnapshotsResponse
  readNoonInventoryRuns(options: {
    limit?: number; offset?: number; marketplace?: string
  }): InventoryRunsResponse
  amazon: AmazonReadRepository
}

function queryText(request: express.Request, name: string): string | undefined | null {
  const value = request.query[name]
  if (value === undefined) return undefined
  return typeof value === 'string' ? value : null
}

function pageOptions(request: express.Request, withSearch = false) {
  const rawLimit = queryText(request, 'limit')
  const rawOffset = queryText(request, 'offset')
  const rawMarketplace = queryText(request, 'marketplace')
  const rawSearch = withSearch ? queryText(request, 'search') : ''
  const limit = rawLimit === undefined ? defaultPageLimit :
    rawLimit !== null && /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN
  const offset = rawOffset === undefined ? 0 :
    rawOffset !== null && /^\d{1,10}$/.test(rawOffset) ? Number(rawOffset) : NaN
  const marketplace = rawMarketplace ?? ''
  const search = rawSearch ?? ''
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumPageLimit ||
    !Number.isSafeInteger(offset) || offset < 0 || offset > 2_147_483_647 ||
    rawMarketplace === null || !['', 'Noon UAE', 'Amazon UAE', 'Trendyol'].includes(marketplace) ||
    rawSearch === null || search.length > 200) return null
  return { limit, offset, marketplace, search }
}

export function createReadOnlyApp(catalog: ReadOnlyCatalog, expectedHost = '127.0.0.1:4311') {
  const app = express()
  app.disable('x-powered-by')
  app.use((request, response, next) => {
    if (request.headers.host !== expectedHost) {
      response.status(403).json({ error: 'Loopback host required' })
      return
    }
    next()
  })
  app.use('/api', (_request, response, next) => {
    response.set('Cache-Control', 'no-store')
    next()
  })
  app.get('/api/health', (_request, response) => response.json({ status: 'ok', mode: 'read-only' }))
  app.get(trendyolRefreshEndpoint, (_request, response) => {
    try {
      response.json({ enabled: false, state: 'idle', lastSuccessfulAt: catalog.trendyolLastSuccessfulAt?.() ?? null })
    } catch {
      response.status(503).json({ error: 'Could not read Trendyol synchronization status.' })
    }
  })
  if (catalog.noonImageCache) app.use(createNoonImageRouter(catalog.noonImageCache))
  app.get('/api/amazon/status', (_request, response) => {
    response.json({ marketplace: 'Amazon UAE', liveReadsEnabled: false })
  })
  app.get(['/api/products', '/api/products/cached'], (_request, response) => {
    try {
      response.json(catalog.readCachedProducts())
    } catch {
      console.error(JSON.stringify({ event: 'readonly_cached_products_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached products in read-only mode.' })
    }
  })
  app.get('/api/inventory', (request, response) => {
    const options = pageOptions(request, true)
    if (!options) {
      response.status(400).json({ error: 'Invalid inventory pagination or filter.' })
      return
    }
    try {
      response.json(catalog.readNoonInventorySnapshots(options))
    } catch {
      console.error(JSON.stringify({ event: 'readonly_inventory_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached inventory in read-only mode.' })
    }
  })
  app.get('/api/inventory-runs', (request, response) => {
    const options = pageOptions(request)
    if (!options) {
      response.status(400).json({ error: 'Invalid inventory run pagination or filter.' })
      return
    }
    try {
      response.json(catalog.readNoonInventoryRuns(options))
    } catch {
      console.error(JSON.stringify({ event: 'readonly_inventory_runs_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read inventory check history in read-only mode.' })
    }
  })
  app.get('/api/amazon/listings', (request, response) => {
    const options = pageOptions(request, true)
    if (!options) {
      response.status(400).json({ error: 'Invalid Amazon listings pagination or filter.' })
      return
    }
    try {
      response.json(catalog.amazon.readListings(options))
    } catch {
      console.error(JSON.stringify({ event: 'readonly_amazon_listings_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached Amazon listings in read-only mode.' })
    }
  })
  app.get('/api/amazon/listing-details/:listingId', (request, response) => {
    const rawId = request.params.listingId
    const listingId = /^\d{1,15}$/.test(rawId) ? Number(rawId) : NaN
    if (!Number.isSafeInteger(listingId) || listingId < 1) {
      response.status(400).json({ error: 'Invalid Amazon listing identifier.' })
      return
    }
    try {
      const details = catalog.amazon.readListingDetails(listingId)
      if (!details) {
        response.status(404).json({ error: 'Cached Amazon listing was not found.' })
        return
      }
      response.json(details)
    } catch {
      console.error(JSON.stringify({ event: 'readonly_amazon_listing_details_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached Amazon listing details in read-only mode.' })
    }
  })
  app.get('/api/amazon/inventory', (request, response) => {
    const options = pageOptions(request, true)
    const rawSource = queryText(request, 'source')
    const source = rawSource === undefined ? undefined : rawSource
    if (!options || rawSource === null ||
      (source !== undefined && source !== 'listing' && source !== 'fba')) {
      response.status(400).json({ error: 'Invalid Amazon inventory pagination or filter.' })
      return
    }
    try {
      response.json(catalog.amazon.readInventory({ ...options, source }))
    } catch {
      console.error(JSON.stringify({ event: 'readonly_amazon_inventory_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached Amazon inventory in read-only mode.' })
    }
  })
  app.get('/api/amazon/sync-runs', (request, response) => {
    const options = pageOptions(request)
    if (!options) {
      response.status(400).json({ error: 'Invalid Amazon sync-run pagination or filter.' })
      return
    }
    try {
      response.json(catalog.amazon.readSyncRuns(options))
    } catch {
      console.error(JSON.stringify({ event: 'readonly_amazon_sync_runs_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read Amazon sync history in read-only mode.' })
    }
  })
  app.use('/api', (_request, response) => response.status(404).json({ error: 'Read-only API route not found' }))
  return app
}
