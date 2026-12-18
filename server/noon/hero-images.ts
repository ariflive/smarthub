import { setTimeout as wait } from 'node:timers/promises'
import { noonParentSku } from '../../shared/product-links.js'
import type { NoonCountry } from '../../shared/noon.js'
import type { SyncProgressCounts } from '../../shared/sync-progress.js'
import type { openCatalogRepository } from '../catalog-repository.js'
import { NoonError, openNoonProductSession, type NoonContentResponse } from './client.js'
import type { NoonCredentials } from './credentials.js'

export function heroImage(content: NoonContentResponse) {
  return content.images
    .filter(image => image.reviewStatus === 'REVIEW_STATUS_VALID' &&
      image.visibility === 'VISIBILITY_STATUS_VISIBLE' && Number.isSafeInteger(image.sort) && image.url.trim().length > 0)
    .sort((a, b) => a.sort - b.sort)[0]?.url
}

export async function syncNoonHeroImages(
  repository: ReturnType<typeof openCatalogRepository>, credentials: NoonCredentials, country: NoonCountry,
  request: typeof fetch = fetch, pause = wait,
  options: { single?: boolean; parent?: string; progress?: (counts: SyncProgressCounts) => void } = {},
) {
  const project = credentials.projectCode
  const groups = new Map<string, { id: number; sku: string }[]>()
  for (const row of repository.missingNoonImages(project, country)) {
    const parent = noonParentSku(row.sku)
    if (!parent || (options.parent && parent !== options.parent)) continue
    const targets = groups.get(parent) ?? []
    targets.push(row)
    groups.set(parent, targets)
    if (options.single) break
  }
  const total = groups.size
  const result = { parents: total, matched: 0, saved: 0, missing: 0, failed: 0, rejectedHost: undefined as string | undefined, diagnostic: undefined as string | undefined, httpStatus: undefined as number | undefined }
  if (!total) return result
  for (const targets of groups.values()) result.missing += targets.length
  let processed = 0
  options.progress?.({ processed, total })
  let session: Awaited<ReturnType<typeof openNoonProductSession>> | undefined
  for (const [parent, targets] of groups) {
    let stage = 'get-content'
    try {
      if (processed) await pause(1000)
      session ??= await openNoonProductSession(credentials, repository.noonRequests(project), request, 15 * 60_000)
      const content = await session.readContent(parent)
      if (content.skuParent !== parent) {
        result.diagnostic = 'parent-mismatch'
        result.failed++
        continue
      }
      result.matched++
      const url = heroImage(content)
      if (!url) {
        result.diagnostic = !content.images.length ? 'no-images'
          : !content.images.some(image => image.reviewStatus === 'REVIEW_STATUS_VALID') ? 'none-approved'
          : !content.images.some(image => image.reviewStatus === 'REVIEW_STATUS_VALID' &&
            image.visibility === 'VISIBILITY_STATUS_VISIBLE') ? 'none-approved-visible' : 'empty-image-url'
        continue
      }
      stage = 'image-cache'
      const cached = await repository.noonImageCache.store(url, request, (reason, host) => {
        result.diagnostic = reason
        if (options.single) result.rejectedHost = host
      })
      if (cached !== 'cached' && cached !== 'downloaded') {
        result.failed++
        continue
      }
      stage = 'sqlite-save'
      const saved = repository.saveNoonHeroImage(project, country, targets, url)
      if (!saved) result.diagnostic = 'listing-not-updated'
      result.saved += saved
      result.missing -= saved
    } catch (error) {
      result.diagnostic = stage
      result.failed++
      if (error instanceof NoonError) result.httpStatus = error.upstreamStatus
      if (!session || !(error instanceof NoonError) || [401, 403, 429].includes(error.upstreamStatus ?? 0)) break
    } finally {
      options.progress?.({ processed: ++processed, total })
    }
  }
  return result
}
