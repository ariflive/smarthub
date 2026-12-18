import { setTimeout as wait } from 'node:timers/promises'
import { isPartnerSku, type NoonCountry } from '../../shared/noon.js'
import type { SyncProgressCounts } from '../../shared/sync-progress.js'
import type { openCatalogRepository } from '../catalog-repository.js'
import { NoonError, type openNoonProductSession } from './client.js'
import { OfferMetadataError } from './offer-metadata.js'

const batchSize = 10
const leaseMs = 90_000
const productionSessionReuseMs = 40_000

type Repository = ReturnType<typeof openCatalogRepository>
type Session = Pick<Awaited<ReturnType<typeof openNoonProductSession>>, 'readOfferMetadata'>

function shouldStop(error: unknown) {
  return error instanceof NoonError && [401, 403, 429].includes(error.upstreamStatus ?? 0)
}

function describeFailure(error: unknown) {
  if (error instanceof NoonError || error instanceof OfferMetadataError) return error.message
  if (error instanceof Error && error.name === 'TimeoutError') return 'A Noon metadata request timed out.'
  return 'The metadata sync could not continue. Check the connection and local database.'
}

export async function syncNoonMetadata(
  repository: Repository, project: string, openSession: () => Promise<Session>,
  pause = wait, now = Date.now, options: {
    productionOnly?: boolean; limit?: number; onProgress?: (counts: SyncProgressCounts) => void; country?: NoonCountry
  } = {},
) {
  const { productionOnly = false, limit, country = 'ae' } = options
  const total = repository.countNoonMetadataListings(project, productionOnly, country)
  let targets = repository.listNoonMetadataTargets(project, -1, productionOnly, country)
  const summary = { total, enriched: 0, skipped: total - targets.length, failed: 0, remaining: targets.length }
  if (!targets.length) return summary

  const startedAt = now()
  if (!repository.reserveNoonSample(project, startedAt, leaseMs)) {
    return { ...summary, stopped: 'A recent Noon run or cooldown is active for this project.' }
  }

  let leaseUntil = startedAt + leaseMs
  let cooldownUntil = 0
  let productionSession: Session | undefined
  let productionSessionStartedAt = 0

  function renewReservation(timestamp: number) {
    const nextLeaseUntil = timestamp + leaseMs
    if (!repository.updateNoonReservation(project, leaseUntil, nextLeaseUntil, timestamp)) {
      throw new OfferMetadataError('The project reservation expired. Rerun the command to resume.')
    }
    leaseUntil = nextLeaseUntil
  }

  try {
    if (productionOnly) {
      targets = repository.listNoonMetadataTargets(project, -1, true, country)
      summary.total = repository.countNoonMetadataListings(project, true, country)
      summary.skipped = summary.total - targets.length
      summary.remaining = targets.length
    }
    const selected = targets.slice(0, limit ?? targets.length)
    let processed = 0
    const reportProgress = () => options.onProgress?.({ processed, total: selected.length })
    if (selected.length) reportProgress()
    for (let offset = 0; offset < selected.length; offset += batchSize) {
      renewReservation(now())

      let session: Session | undefined
      for (const { partnerSku } of selected.slice(offset, offset + batchSize)) {
        if (productionOnly) renewReservation(now())
        if (!isPartnerSku(partnerSku)) {
          repository.recordNoonMetadataAttempt(project, partnerSku, 'unavailable', new Date(now()).toISOString(), productionOnly, country)
          summary.skipped++
          summary.remaining--
          processed++
          reportProgress()
          continue
        }

        if (productionOnly) {
          const timestamp = now()
          if (!productionSession || timestamp - productionSessionStartedAt >= productionSessionReuseMs) {
            productionSessionStartedAt = timestamp
            productionSession = await openSession()
          }
          session = productionSession
        } else session ??= await openSession()
        let metadata
        try {
          await pause(1000)
          const activeSession = session
          metadata = await activeSession.readOfferMetadata(partnerSku, country)
        } catch (error) {
          if (error instanceof NoonError && error.status === 404) {
            metadata = null
          } else {
            repository.recordNoonMetadataAttempt(project, partnerSku, 'failed', new Date(now()).toISOString(), productionOnly, country)
            summary.failed++
            summary.remaining--
            processed++
            reportProgress()
            if (shouldStop(error)) throw error
            continue
          }
        }

        const attemptedAt = new Date(now()).toISOString()
        if (!metadata?.title && !metadata?.noonSku) {
          repository.recordNoonMetadataAttempt(project, partnerSku, 'unavailable', attemptedAt, productionOnly, country)
          summary.skipped++
        } else if (repository.enrichNoonListing(project, partnerSku, metadata, attemptedAt, productionOnly, country)) {
          summary.enriched++
        } else {
          summary.skipped++
        }
        summary.remaining--
        processed++
        reportProgress()
      }
    }
    return summary
  } catch (error) {
    if (error instanceof NoonError && error.retryAfterSeconds !== undefined) {
      const until = now() + error.retryAfterSeconds * 1000
      if (Number.isSafeInteger(until)) cooldownUntil = until
    }
    return { ...summary, stopped: describeFailure(error) }
  } finally {
    const finishedAt = now()
    const nextAllowedAt = Math.max(finishedAt + 60_000, cooldownUntil)
    repository.updateNoonReservation(project, leaseUntil, nextAllowedAt, finishedAt)
  }
}
