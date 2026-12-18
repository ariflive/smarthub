import { trendyolStockRouter } from './trendyol/stock-router.js'
import { stockRouter } from './noon/stock-writes.js'
import express from 'express'
import { fileURLToPath } from 'node:url'
import type { openCatalogRepository } from './catalog-repository.js'
import { createAmazonRouter, type AmazonRouterOptions, type AmazonEnvironment } from './amazon/router.js'
import { createNoonRouter } from './noon/router.js'
import { createNoonCatalogRefreshRouter } from './noon/catalog-refresh-router.js'
import { createNoonImageRouter } from './noon/image-cache.js'
import { defaultPageLimit, maximumPageLimit } from '../shared/pagination.js'
import { trendyolRefreshEndpoint } from '../shared/trendyol-sync.js'
import { createTrendyolRefreshRouter } from './trendyol/router.js'

type Catalog = ReturnType<typeof openCatalogRepository>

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
    rawMarketplace === null || !['', 'Noon UAE', 'Amazon UAE', 'Amazon Sandbox', 'Trendyol'].includes(marketplace) ||
    rawSearch === null || search.length > 200) return null
  return { limit, offset, marketplace, search }
}

export function createApp(catalog: Catalog, expectedHost = '127.0.0.1:4310', serveClient = false,
  amazonOptions?: AmazonRouterOptions, devOrigin = 'http://127.0.0.1:5173') {
  const app = express()
  const allowedAmazonSyncOrigins = [`http://${expectedHost}`]
  if (!serveClient) allowedAmazonSyncOrigins.push(devOrigin)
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
  app.get('/api/health', (_request, response) => response.json({ status: 'ok' }))
  app.get(['/api/products', '/api/products/cached'], (_request, response) => {
    try { response.json(catalog.readCachedProducts()) }
    catch {
      console.error(JSON.stringify({ event: 'cached_products_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached products. Retry or restart SmartHub.' })
    }
  })
  app.get('/api/inventory', (request, response) => {
    const options = pageOptions(request, true)
    if (!options) {
      response.status(400).json({ error: 'Invalid inventory pagination or filter.' })
      return
    }
    try { response.json(catalog.readNoonInventorySnapshots(options)) }
    catch {
      console.error(JSON.stringify({ event: 'cached_inventory_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached inventory. Retry or restart SmartHub.' })
    }
  })
  app.get('/api/inventory-runs', (request, response) => {
    const options = pageOptions(request)
    if (!options) {
      response.status(400).json({ error: 'Invalid inventory run pagination or filter.' })
      return
    }
    try { response.json(catalog.readNoonInventoryRuns(options)) }
    catch {
      console.error(JSON.stringify({ event: 'cached_inventory_runs_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read inventory check history. Retry or restart SmartHub.' })
    }
  })
  app.get('/api/amazon/listings', (request, response) => {
    const options = pageOptions(request, true)
    if (!options) {
      response.status(400).json({ error: 'Invalid Amazon listings pagination or filter.' })
      return
    }
    try { response.json(catalog.amazon.readListings(options)) }
    catch {
      console.error(JSON.stringify({ event: 'amazon_listings_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached Amazon listings. Retry or restart SmartHub.' })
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
      console.error(JSON.stringify({ event: 'amazon_listing_details_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached Amazon listing details. Retry or restart SmartHub.' })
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
    try { response.json(catalog.amazon.readInventory({ ...options, source })) }
    catch {
      console.error(JSON.stringify({ event: 'amazon_inventory_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read cached Amazon inventory. Retry or restart SmartHub.' })
    }
  })
  app.get('/api/amazon/sync-runs', (request, response) => {
    const options = pageOptions(request)
    if (!options) {
      response.status(400).json({ error: 'Invalid Amazon sync-run pagination or filter.' })
      return
    }
    try { response.json(catalog.amazon.readSyncRuns(options)) }
    catch {
      console.error(JSON.stringify({ event: 'amazon_sync_runs_read', outcome: 'failed' }))
      response.status(503).json({ error: 'Could not read Amazon sync history. Retry or restart SmartHub.' })
    }
  })

  // Sandbox routes (if catalog supports them)
  if ('amazonSandbox' in catalog) {
    const sandboxCatalog = catalog as Catalog & { amazonSandbox: typeof catalog.amazon }
    app.get('/api/amazon-sandbox/listings', (request, response) => {
      const options = pageOptions(request, true)
      if (!options) {
        response.status(400).json({ error: 'Invalid Amazon Sandbox listings pagination or filter.' })
        return
      }
      try { response.json(sandboxCatalog.amazonSandbox.readListings(options)) }
      catch {
        console.error(JSON.stringify({ event: 'amazon_sandbox_listings_read', outcome: 'failed' }))
        response.status(503).json({ error: 'Could not read cached Amazon Sandbox listings. Retry or restart SmartHub.' })
      }
    })
    app.get('/api/amazon-sandbox/listing-details/:listingId', (request, response) => {
      const rawId = request.params.listingId
      const listingId = /^\d{1,15}$/.test(rawId) ? Number(rawId) : NaN
      if (!Number.isSafeInteger(listingId) || listingId < 1) {
        response.status(400).json({ error: 'Invalid Amazon Sandbox listing identifier.' })
        return
      }
      try {
        const details = sandboxCatalog.amazonSandbox.readListingDetails(listingId)
        if (!details) {
          response.status(404).json({ error: 'Cached Amazon Sandbox listing was not found.' })
          return
        }
        response.json(details)
      } catch {
        console.error(JSON.stringify({ event: 'amazon_sandbox_listing_details_read', outcome: 'failed' }))
        response.status(503).json({ error: 'Could not read cached Amazon Sandbox listing details. Retry or restart SmartHub.' })
      }
    })
    app.get('/api/amazon-sandbox/inventory', (request, response) => {
      const options = pageOptions(request, true)
      const rawSource = queryText(request, 'source')
      const source = rawSource === undefined ? undefined : rawSource
      if (!options || rawSource === null ||
        (source !== undefined && source !== 'listing' && source !== 'fba')) {
        response.status(400).json({ error: 'Invalid Amazon Sandbox inventory pagination or filter.' })
        return
      }
      try { response.json(sandboxCatalog.amazonSandbox.readInventory({ ...options, source })) }
      catch {
        console.error(JSON.stringify({ event: 'amazon_sandbox_inventory_read', outcome: 'failed' }))
        response.status(503).json({ error: 'Could not read cached Amazon Sandbox inventory. Retry or restart SmartHub.' })
      }
    })
    app.get('/api/amazon-sandbox/sync-runs', (request, response) => {
      const options = pageOptions(request)
      if (!options) {
        response.status(400).json({ error: 'Invalid Amazon Sandbox sync-run pagination or filter.' })
        return
      }
      try { response.json(sandboxCatalog.amazonSandbox.readSyncRuns(options)) }
      catch {
        console.error(JSON.stringify({ event: 'amazon_sandbox_sync_runs_read', outcome: 'failed' }))
        response.status(503).json({ error: 'Could not read Amazon Sandbox sync history. Retry or restart SmartHub.' })
      }
    })
    app.use('/api/amazon-sandbox', createAmazonRouter(catalog, { ...amazonOptions, environment: 'sandbox' }, allowedAmazonSyncOrigins))
  }

  app.use('/api/amazon', createAmazonRouter(catalog, amazonOptions, allowedAmazonSyncOrigins))
  if (!('amazonSandbox' in catalog) && amazonOptions?.environment !== 'sandbox') {
    if (serveClient && catalog.trendyolWrites) {
      app.use('/api/trendyol', trendyolStockRouter(catalog.trendyolWrites, allowedAmazonSyncOrigins))
    }
    if (serveClient && catalog.stockWrites) app.use('/api/noon', stockRouter(catalog, allowedAmazonSyncOrigins))
    app.use(createNoonImageRouter(catalog.noonImageCache))
    app.use('/api/noon', createNoonCatalogRefreshRouter(catalog, allowedAmazonSyncOrigins))
    app.use(trendyolRefreshEndpoint, createTrendyolRefreshRouter(catalog.trendyol, allowedAmazonSyncOrigins))
  }
  app.use('/api/noon', createNoonRouter(catalog))
  app.use('/api', (_request, response) => response.status(404).json({ error: 'API route not found' }))
  if (serveClient) app.use(express.static(fileURLToPath(new URL('../../client/', import.meta.url))))
  return app
}
