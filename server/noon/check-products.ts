import { openCatalogRepository } from '../catalog-repository.js'
import { NoonError, openNoonProductSession } from './client.js'
import { loadNoonTestCredentials } from './credentials.js'
import { normalizeNoonOffer, parseSampleSkus } from './product-sample.js'

async function main() {
  const skus = parseSampleSkus(process.argv.slice(2))
  const credentials = await loadNoonTestCredentials()
  const repository = openCatalogRepository()
  let count = 0
  try {
    if (!repository.reserveNoonSample(credentials.projectCode, Date.now())) {
      throw new NoonError(429, 'A recent sample run or Noon cooldown is still active for this project.')
    }
    const session = await openNoonProductSession(credentials, repository.noonRequests(credentials.projectCode))
    try {
      const categories = await session.listExportCategories()
      const codes = [...new Set(categories.filter(code => /^[a-z0-9_.-]{1,120}$/i.test(code)))]
      console.error('Noon export categories: ' + (codes.join(', ') || 'none available'))
      if (categories.length > 0 && codes.length === 0) {
        console.error('Noon returned category codes outside the supported display format.')
      }
    } catch (error) {
      if (!(error instanceof NoonError) || error.upstreamStatus !== 403 || skus.length === 0) throw error
      console.error('Noon denied access to report categories (HTTP 403). Checking offer access separately.')
    }

    if (skus.length === 0) {
      console.error('Partner SKUs are required for a product sample. Use the Seller Lab Partner Catalog export.')
    }
    for (const sku of skus) {
      const offer = await session.readOffer(sku).catch(error => {
        if (error instanceof NoonError && error.status === 404) {
          console.error('No UAE offer was available for a requested Partner SKU.')
          return null
        }
        throw error
      })
      if (!offer) continue
      const product = normalizeNoonOffer(offer)
      repository.saveNoonSample(credentials.projectCode, product)
      count += 1
      console.log(JSON.stringify({
        marketplace: product.marketplace,
        partnerSku: product.partnerSku,
        title: product.title,
        listingStatus: product.listingStatus ? 'Live' : 'Not live',
        quantity: product.stockQuantity,
        timestamp: product.lastFetchedAt,
      }))
    }
  } catch (error) {
    if (error instanceof NoonError && error.retryAfterSeconds !== undefined) {
      const until = Date.now() + error.retryAfterSeconds * 1000
      if (Number.isSafeInteger(until)) repository.deferNoonSample(credentials.projectCode, until)
    }
    throw error
  } finally {
    repository.close()
    console.log(JSON.stringify({ totalProductsReturned: count, timestamp: new Date().toISOString() }))
  }
}

main().catch(error => {
  let message = 'Check the local database and connection, then try again.'
  if (error instanceof NoonError) message = error.message
  else if (error instanceof Error && error.name === 'TimeoutError') message = 'A Noon request timed out.'
  else if (error instanceof SyntaxError) message = 'Noon returned invalid JSON.'
  else if (error instanceof Error && [
    'Supply at most 10 valid Noon Partner SKUs.',
    'Set NOON_CREDENTIALS_FILE to your Noon credentials JSON path.',
    'Cannot read the file specified by NOON_CREDENTIALS_FILE.',
    'The Noon credentials file is not valid JSON.',
    'Invalid Noon service account credentials',
  ].includes(error.message)) message = error.message
  console.error('Noon sample ended with an error. ' + message)
  process.exitCode = 1
})
