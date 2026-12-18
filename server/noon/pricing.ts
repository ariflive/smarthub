import { isPartnerSku, type NoonCountry } from '../../shared/noon.js'
import type { SyncProgressCounts } from '../../shared/sync-progress.js'
import type { openCatalogRepository } from '../catalog-repository.js'
import type { openNoonProductSession } from './client.js'

const batchSize = 50

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function confirmedPrices(payload: unknown, skus: readonly string[], country: NoonCountry) {
  const prices = new Map<string, number>()
  if (!record(payload) || !Array.isArray(payload.items)) return prices
  const requested = new Set(skus)
  const seen = new Set<string>()
  for (const item of payload.items) {
    if (!record(item) || typeof item.partner_sku !== 'string' || !requested.has(item.partner_sku) ||
      item.country_code !== country) continue
    const sku = item.partner_sku
    if (seen.has(sku)) {
      prices.delete(sku)
      continue
    }
    seen.add(sku)
    if (record(item.status) && item.status.status_code === 'OK' && item.status.status_id === 0 &&
      typeof item.price === 'number' && Number.isFinite(item.price) && item.price >= 0) {
      prices.set(sku, item.price)
    }
  }
  return prices
}

export async function syncNoonPricing(
  repository: ReturnType<typeof openCatalogRepository>, project: string, country: NoonCountry, exportCode: string,
  openSession: () => Promise<Pick<Awaited<ReturnType<typeof openNoonProductSession>>, 'readPricing'>>,
  now: () => number, onProgress: (counts: SyncProgressCounts) => void,
) {
  const latestMatches = () => repository.noonImports.latestProductionCatalogue(country, project)?.exportCode === exportCode
  const targets = latestMatches() ? repository.listNoonInventoryTargets(project, 2_147_483_647, true, country) : []
  const total = targets.length
  let priceConfirmed = 0
  if (total === 0) return { priceConfirmed, priceUnconfirmed: 0 }
  onProgress({ processed: 0, total })
  const session = await openSession().catch(() => null)
  if (session) {
    for (let offset = 0; offset < total && latestMatches(); offset += batchSize) {
      const batch = targets.slice(offset, offset + batchSize)
      const skus = batch.map(row => row.partnerSku).filter(isPartnerSku)
      if (skus.length) {
        const checkedAt = new Date(now()).toISOString()
        let payload: unknown
        try {
          payload = await session.readPricing(skus, country)
        } catch {
          break
        }
        const prices = confirmedPrices(payload, skus, country)
        if (prices.size) priceConfirmed += repository.saveNoonSellingPrices(project, country, exportCode, prices, checkedAt)
      }
      onProgress({ processed: offset + batch.length, total })
    }
  }
  return { priceConfirmed, priceUnconfirmed: total - priceConfirmed }
}
