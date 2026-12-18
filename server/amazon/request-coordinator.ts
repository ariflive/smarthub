import type { DatabaseSync } from 'node:sqlite'
import { openNoonRequestCoordinator, type NoonEndpointQuota, type MarketplaceRequestCoordinator }
  from '../noon/request-coordinator.js'

// Published defaults from the SP-API operation references, reduced by the
// shared coordinator's existing safety headroom. Dynamic limits are surfaced
// from response headers by the client; no undocumented values are inferred.
export const amazonEndpointQuotas: Readonly<Record<string, NoonEndpointQuota>> = {
  searchListingsItems: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 5, burstWindowMs: 1000 },
  getListingsItem: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 10, burstWindowMs: 1000 },
  searchCatalogItems: { rateRequests: 2, rateWindowMs: 1000, burstRequests: 2, burstWindowMs: 1000 },
  getCatalogItem: { rateRequests: 2, rateWindowMs: 1000, burstRequests: 2, burstWindowMs: 1000 },
  getInventorySummaries: { rateRequests: 2, rateWindowMs: 1000, burstRequests: 2, burstWindowMs: 1000 },
}

// Sandbox quotas: 5 requests/second, burst 15 per Amazon documentation
export const amazonSandboxEndpointQuotas: Readonly<Record<string, NoonEndpointQuota>> = {
  searchListingsItems: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 15, burstWindowMs: 1000 },
  getListingsItem: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 15, burstWindowMs: 1000 },
  searchCatalogItems: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 15, burstWindowMs: 1000 },
  getCatalogItem: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 15, burstWindowMs: 1000 },
  getInventorySummaries: { rateRequests: 5, rateWindowMs: 1000, burstRequests: 15, burstWindowMs: 1000 },
}

export function openAmazonRequestCoordinator(database: DatabaseSync, rateScopeId: string,
  pause?: (milliseconds: number) => Promise<unknown>, now?: () => number): MarketplaceRequestCoordinator {
  return openNoonRequestCoordinator(database, `amazon:${rateScopeId}`, pause, now, amazonEndpointQuotas, true)
}

export function openAmazonSandboxRequestCoordinator(database: DatabaseSync, rateScopeId: string,
  pause?: (milliseconds: number) => Promise<unknown>, now?: () => number): MarketplaceRequestCoordinator {
  return openNoonRequestCoordinator(database, `amazon:sandbox:${rateScopeId}`, pause, now, amazonSandboxEndpointQuotas, true)
}
