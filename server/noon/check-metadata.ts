import { openCatalogRepository } from '../catalog-repository.js'
import { isPartnerSku } from '../../shared/noon.js'
import { NoonError, openNoonProductSession } from './client.js'
import { loadNoonTestCredentials } from './credentials.js'
import { OfferMetadataError } from './offer-metadata.js'

async function main() {
  const credentials = await loadNoonTestCredentials().catch(() => {
    throw new OfferMetadataError('Set NOON_CREDENTIALS_FILE to a readable Noon service-account JSON file.')
  })
  const repository = openCatalogRepository()
  const project = credentials.projectCode
  const summary = { queried: 0, enriched: 0, titles: 0, noonSkus: 0, imageUrls: 0, descriptions: 0, unavailable: 0 }
  try {
    const targets = repository.listNoonMetadataTargets(project)
    const valid = targets.filter(target => isPartnerSku(target.partnerSku))
    summary.unavailable = targets.length - valid.length
    if (!valid.length) return
    if (!repository.reserveNoonSample(project, Date.now(), 60_000)) {
      throw new OfferMetadataError('A recent Noon run or cooldown is active for this project.')
    }
    const session = await openNoonProductSession(credentials, repository.noonRequests(project))
    for (const { partnerSku } of valid) {
      summary.queried++
      const metadata = await session.readOfferMetadata(partnerSku).catch(error => {
        if (error instanceof NoonError && error.status === 404) return null
        throw error
      })
      if (!metadata?.title && !metadata?.noonSku) {
        summary.unavailable++
        continue
      }
      if (metadata.title) summary.titles++
      if (metadata.noonSku) summary.noonSkus++
      if (repository.enrichNoonListing(project, partnerSku, metadata, new Date().toISOString())) {
        summary.enriched++
      }
    }
  } catch (error) {
    if (error instanceof NoonError && error.retryAfterSeconds !== undefined) {
      const until = Date.now() + error.retryAfterSeconds * 1000
      if (Number.isSafeInteger(until)) repository.deferNoonSample(project, until)
    }
    throw error
  } finally {
    repository.close()
    console.log(JSON.stringify(summary))
  }
}

main().catch(error => {
  let message = 'Noon metadata lookup failed. Check the connection and local database.'
  if (error instanceof NoonError || error instanceof OfferMetadataError) message = error.message
  else if (error instanceof Error && error.name === 'TimeoutError') message = 'Noon metadata lookup timed out.'
  else if (error instanceof SyntaxError) message = 'Noon returned invalid JSON.'
  console.error(message)
  process.exitCode = 1
})
