import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TrendyolCredentials } from './credentials.js'

const cooldownMs = 60_000

export function configuredSellerId(env = process.env) {
  const sellerId = env.SMARTHUB_TRENDYOL_UAE_SELLER_ID
  return sellerId && /^[1-9]\d{0,14}$/.test(sellerId) ? sellerId : undefined
}

export function validateProductionCredentials(credentials: TrendyolCredentials): void {
  if (credentials.environment !== 'production' || !configuredSellerId() ||
      credentials.sellerId !== configuredSellerId()) {
    throw new Error('The stored Trendyol Production credentials must match the configured seller.')
  }
  if (/[:\x00-\x1f\x7f]/.test(credentials.apiKey) || /[\x00-\x1f\x7f]/.test(credentials.apiSecret)) {
    throw new Error('The stored Trendyol API key or secret has an invalid format.')
  }
}

export async function withTrendyolProductReads<T>(
  credentials: TrendyolCredentials,
  directory: string,
  operation: (extendCooldown: (until: number) => Promise<void>) => Promise<T>,
  scope: 'catalogue' | 'stock' = 'catalogue',
): Promise<T> {
  validateProductionCredentials(credentials)
  const sellerId = credentials.sellerId
  const lock = join(directory, `trendyol-${sellerId}-product-read.lock`)
  const cooldown = join(directory, `trendyol-${sellerId}-product-read.cooldown`)
  await mkdir(lock).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('The Trendyol product check is already locked.')
    throw error
  })
  try {
    const stored = await readFile(cooldown, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '0'
      throw error
    })
    const nextAllowed = Number(stored)
    if (!/^\d+$/.test(stored) || !Number.isSafeInteger(nextAllowed)) {
      throw new Error('The Trendyol product-check cooldown file is unreadable.')
    }
    const now = Date.now()
    if (nextAllowed > now) {
      throw new Error(`Wait ${Math.ceil((nextAllowed - now) / 1000)} seconds before checking Trendyol again.`)
    }
    // One shared seller lock covers catalogue pages, stock writes and batch verification.
    await writeFile(cooldown, String(now + (scope === 'stock' ? 3_000 : cooldownMs)))

    return await operation(async until => {
      await writeFile(cooldown, String(Math.max(until, Date.now() + cooldownMs)))
    })
  } finally {
    await rmdir(lock)
  }
}

export async function readApprovedTrendyolPage(
  credentials: TrendyolCredentials, query: URLSearchParams,
  extendCooldown: (until: number) => Promise<void>, request: typeof fetch,
  english = false,
): Promise<unknown> {
  validateProductionCredentials(credentials)
  const sellerId = credentials.sellerId
  const endpoint = `https://apigw.trendyol.com/integration/product/sellers/${sellerId}/products/approved?supplierId=${sellerId}&${query}`
  return trendyolRequest(credentials, endpoint, extendCooldown, request, english)
}

export async function trendyolRequest(
  credentials: TrendyolCredentials, endpoint: string, extendCooldown: (until: number) => Promise<void>,
  request: typeof fetch, english: boolean, stock?: { barcode: string; quantity: number },
): Promise<unknown> {
  validateProductionCredentials(credentials)
  const sellerId = credentials.sellerId
  if (new URL(endpoint).origin !== 'https://apigw.trendyol.com') throw new Error('Invalid Trendyol host')
  if (stock && endpoint !== `https://apigw.trendyol.com/integration/inventory/sellers/${sellerId}/products/price-and-inventory`) {
    throw new Error('Invalid stock endpoint')
  }
  const body = stock && JSON.stringify({ items: [{ barcode: stock.barcode, quantity: stock.quantity }] })
  const basicAuth = Buffer.from(`${credentials.apiKey}:${credentials.apiSecret}`).toString('base64')
  const response = await request(endpoint, {
    method: body ? 'POST' : 'GET',
    ...(body ? { body } : {}),
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'User-Agent': `${sellerId} - SelfIntegration`,
      storeFrontCode: 'AE',
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(english ? { 'Accept-Language': 'en' } : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new Error('Trendyol Production could not be reached. Check connectivity and try again after the cooldown.')
  })

  if (response.status === 200 || (body && response.ok)) return response.json().catch(() => null)

  await response.body?.cancel().catch(() => {})
  const retryAfter = response.headers.get('Retry-After')?.trim() ?? ''
  const now = Date.now()
  const retryAt = /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter)
  if (Number.isSafeInteger(retryAt) && retryAt > now) {
    await extendCooldown(retryAt)
  } else if (response.status === 429) {
    await extendCooldown(now + cooldownMs)
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Trendyol rejected access (HTTP ${response.status}). Verify the Production credentials and seller permissions.`)
  }
  if (response.status === 429) {
    throw new Error('Trendyol throttled the check (HTTP 429). Wait for the cooldown before trying again.')
  }
  throw new Error(`Trendyol Production returned HTTP ${response.status}.`)
}

export async function checkTrendyolProduction(
  credentials: TrendyolCredentials, directory: string, request: typeof fetch = fetch,
): Promise<number> {
  return withTrendyolProductReads(credentials, directory, async extendCooldown => {
    const payload = await readApprovedTrendyolPage(credentials, new URLSearchParams({ page: '0', size: '1' }),
      extendCooldown, request)
    if (!payload || typeof payload !== 'object' || !('content' in payload) ||
        !Array.isArray(payload.content) || payload.content.length > 1) {
      throw new Error('Trendyol returned an unexpected Product V2 response.')
    }
    return payload.content.length
  })
}
