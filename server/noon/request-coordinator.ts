import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'

export interface NoonEndpointQuota {
  rateRequests: number
  rateWindowMs: number
  burstRequests: number
  burstWindowMs: number
}

export interface NoonRequestCoordinator {
  request<T>(endpoint: string, operation: () => Promise<T>, options?: {
    retrySafe?: boolean; signal?: AbortSignal
  }): Promise<T>
}

export type MarketplaceRequestCoordinator = NoonRequestCoordinator

const safetyFactor = 0.8
const leaseMs = 15_000
const leasePollMs = 100
const retryAttempts = 3
const maxInlineRetryAfterMs = 5_000

// Values are copied from Noon endpoint Usage Plans. The safety factor reduces
// the local target below the published limit to leave room for clock/window edges.
export const noonEndpointQuotas: Readonly<Record<string, NoonEndpointQuota>> = {
  offer: { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  stock: { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  'content-get': { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  'stock-update': { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  pricing: { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  warehouse: { rateRequests: 30, rateWindowMs: 60_000, burstRequests: 15, burstWindowMs: 30_000 },
  'export-categories': { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  'export-create': { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
  'export-status': { rateRequests: 1500, rateWindowMs: 60_000, burstRequests: 1500, burstWindowMs: 60_000 },
}

function effectiveQuota(requests: number, windowMs: number, allowFractionalRate = false) {
  const requestedSafeCapacity = requests * safetyFactor
  if (allowFractionalRate && requestedSafeCapacity < 1) {
    const interval = windowMs / requestedSafeCapacity
    return { interval, tolerance: 0 }
  }
  const safeCapacity = Math.max(1, Math.floor(requestedSafeCapacity))
  const interval = windowMs / safeCapacity
  return { interval, tolerance: interval * (safeCapacity - 1) }
}

function retryAfterMilliseconds(response: Response, now: number, endpoint: string) {
  const exportRequest = endpoint === 'export-status' || endpoint === 'export-create'
  const header = response.headers.get('Retry-After') ??
    (exportRequest || ['offer', 'content-get', 'stock', 'stock-update', 'pricing', 'warehouse', 'export-categories'].includes(endpoint) ?
      response.headers.get('X-Ratelimit-Retry-After') : null)
  if (!header) return exportRequest ? 60_000 : undefined
  const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - now) / 1000
  if (!Number.isFinite(seconds) || (exportRequest && !Number.isSafeInteger(Math.ceil(seconds * 1000)))) {
    return exportRequest ? 60_000 : undefined
  }
  return Math.max(0, Math.ceil(seconds * 1000))
}

function pauseOrAbort(milliseconds: number, signal: AbortSignal | undefined,
  pause: (milliseconds: number) => Promise<unknown>) {
  if (!signal) return pause(milliseconds)
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pause(milliseconds).then(() => resolve(), reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function openNoonRequestCoordinator(database: DatabaseSync, projectCode: string,
  pause: (milliseconds: number) => Promise<unknown> = milliseconds => wait(milliseconds),
  now: () => number = Date.now,
  quotas: Readonly<Record<string, NoonEndpointQuota>> = noonEndpointQuotas,
  observeRateLimitHeader = false): NoonRequestCoordinator {
  const select = database.prepare(`
    SELECT main_theoretical_arrival AS mainArrival,
      burst_theoretical_arrival AS burstArrival
    FROM noon_request_limits WHERE project_code = ? AND endpoint = ?
  `)
  const upsert = database.prepare(`
    INSERT INTO noon_request_limits
      (project_code, endpoint, main_theoretical_arrival, burst_theoretical_arrival)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (project_code, endpoint) DO UPDATE SET
      main_theoretical_arrival = excluded.main_theoretical_arrival,
      burst_theoretical_arrival = excluded.burst_theoretical_arrival
  `)
  const state = database.prepare(`
    SELECT cooldown_until AS cooldownUntil, request_lease_until AS leaseUntil
    FROM noon_request_cooldowns WHERE project_code = ?
  `)
  const updateState = database.prepare(`
    INSERT INTO noon_request_cooldowns (project_code, cooldown_until, request_lease_until)
    VALUES (?, ?, ?)
    ON CONFLICT (project_code) DO UPDATE SET
      cooldown_until = max(noon_request_cooldowns.cooldown_until, excluded.cooldown_until),
      request_lease_until = excluded.request_lease_until
  `)
  const releaseLease = database.prepare(`
    UPDATE noon_request_cooldowns SET request_lease_until = 0
    WHERE project_code = ? AND request_lease_until = ?
  `)
  const extendCooldown = database.prepare(`
    INSERT INTO noon_request_cooldowns (project_code, cooldown_until, request_lease_until)
    VALUES (?, ?, 0)
    ON CONFLICT (project_code) DO UPDATE SET
      cooldown_until = max(noon_request_cooldowns.cooldown_until, excluded.cooldown_until)
  `)
  const saveObservedRateLimit = database.prepare(`
    INSERT INTO noon_request_limits (project_code, endpoint, main_theoretical_arrival, burst_theoretical_arrival)
    VALUES (?, ?, ?, 0)
    ON CONFLICT (project_code, endpoint) DO UPDATE SET
      main_theoretical_arrival = excluded.main_theoretical_arrival
  `)
  const extendObservedReservation = database.prepare(`
    INSERT INTO noon_request_limits (project_code, endpoint, main_theoretical_arrival, burst_theoretical_arrival)
    VALUES (?, ?, ?, 0)
    ON CONFLICT (project_code, endpoint) DO UPDATE SET
      main_theoretical_arrival = max(noon_request_limits.main_theoretical_arrival, excluded.main_theoretical_arrival)
  `)

  async function acquire(endpoint: string, signal?: AbortSignal) {
    const quota = quotas[endpoint]
    for (;;) {
      const timestamp = now()
      let waitUntil = timestamp
      let lease = 0
      database.exec('BEGIN IMMEDIATE')
      try {
        const current = state.get(projectCode) as { cooldownUntil?: number; leaseUntil?: number } | undefined
        const cooldownUntil = current?.cooldownUntil ?? 0
        const leaseUntil = current?.leaseUntil ?? 0
        waitUntil = Math.max(waitUntil, cooldownUntil,
          leaseUntil > timestamp ? Math.min(leaseUntil, timestamp + leasePollMs) : 0)
        const previous = select.get(projectCode, endpoint) as { mainArrival: number; burstArrival: number } | undefined
        const dynamicPlan = quota && observeRateLimitHeader
          ? select.get(projectCode, `observed:${endpoint}`) as { mainArrival?: number } | undefined
          : undefined
        const observedRate = dynamicPlan?.mainArrival ? dynamicPlan.mainArrival / 1_000_000 : undefined
        const requests = observedRate && Number.isFinite(observedRate) && observedRate > 0
          ? Math.min(quota.rateRequests, observedRate) : quota?.rateRequests
        const main = quota && requests !== undefined &&
          effectiveQuota(requests, quota.rateWindowMs, observeRateLimitHeader)
        const burst = quota && effectiveQuota(quota.burstRequests, quota.burstWindowMs)
        if (main && burst) {
          const mainArrival = previous?.mainArrival ?? 0
          const burstArrival = previous?.burstArrival ?? 0
          waitUntil = Math.max(waitUntil, mainArrival - main.tolerance, burstArrival - burst.tolerance)
          if (waitUntil <= timestamp) {
            const scheduledAt = timestamp
            upsert.run(projectCode, endpoint,
              Math.floor(Math.max(scheduledAt, mainArrival) + main.interval),
              Math.floor(Math.max(scheduledAt, burstArrival) + burst.interval))
          }
        }
        if (waitUntil <= timestamp) {
          lease = timestamp + leaseMs
          updateState.run(projectCode, current?.cooldownUntil ?? 0, lease)
        }
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
      if (waitUntil <= timestamp) return lease
      await pauseOrAbort(Math.max(1, waitUntil - timestamp), signal, pause)
    }
  }

  function observeRateLimit(endpoint: string, response: Response) {
    if (!observeRateLimitHeader || !quotas[endpoint]) return
    const parsed = Number(response.headers.get('x-amzn-RateLimit-Limit'))
    if (!Number.isFinite(parsed) || parsed <= 0) return
    const requests = Math.min(quotas[endpoint].rateRequests, parsed)
    const storedRate = Math.max(1, Math.floor(requests * 1_000_000))
    const main = effectiveQuota(requests, quotas[endpoint].rateWindowMs, true)
    const timestamp = now()
    database.exec('BEGIN IMMEDIATE')
    try {
      saveObservedRateLimit.run(projectCode, `observed:${endpoint}`, storedRate)
      extendObservedReservation.run(projectCode, endpoint, Math.floor(timestamp + main.interval))
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }

  async function execute<T>(endpoint: string, operation: () => Promise<T>, retrySafe: boolean,
    signal?: AbortSignal): Promise<T> {
    let lastError: unknown
    for (let attempt = 0; attempt < (retrySafe ? retryAttempts : 1); attempt++) {
      const lease = await acquire(endpoint, signal)
      try {
        const result = await operation()
        if (result instanceof Response) observeRateLimit(endpoint, result)
        if (result instanceof Response && result.status === 429) {
          const delay = retryAfterMilliseconds(result, now(), endpoint)
          if (delay !== undefined) extendCooldown.run(projectCode, now() + delay)
          if (retrySafe && attempt + 1 < retryAttempts && (delay === undefined || delay <= maxInlineRetryAfterMs)) {
            lastError = result
            void result.body?.cancel().catch(() => {})
            if (delay === undefined) await pauseOrAbort(250 * (2 ** attempt), signal, pause)
            continue
          }
        }
        if (result instanceof Response && result.status >= 500 && retrySafe && attempt + 1 < retryAttempts) {
          lastError = result
          void result.body?.cancel().catch(() => {})
          await pauseOrAbort(250 * (2 ** attempt), signal, pause)
          continue
        }
        return result
      } catch (error) {
        if (signal?.aborted) throw signal.reason
        lastError = error
        if (!retrySafe || attempt + 1 >= retryAttempts) throw error
        await pauseOrAbort(250 * (2 ** attempt), signal, pause)
      } finally {
        releaseLease.run(projectCode, lease)
      }
    }
    throw lastError
  }

  return {
    request(endpoint, operation, options) {
      return execute(endpoint, operation, options?.retrySafe !== false, options?.signal)
    },
  }
}
