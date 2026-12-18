import type { AmazonCredentials } from './credentials.js'
import { setTimeout as wait } from 'node:timers/promises'

const tokenEndpoint = 'https://api.amazon.com/auth/o2/token'
const maxAttempts = 3
const maxInlineRetryAfterMs = 30_000
const timeoutMs = 10_000

type Request = typeof fetch

export class AmazonLwaError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number) {
    super(message)
  }
}

function retryAfterMilliseconds(response: Response, now: number): number | undefined {
  const header = response.headers.get('Retry-After')
  if (!header) return undefined
  const delay = /^\d+(?:\.\d+)?$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now
  return Number.isFinite(delay) ? Math.max(0, Math.ceil(delay)) : undefined
}

export function createAmazonLwaTokenProvider(credentials: AmazonCredentials, request: Request = fetch,
  pause: (milliseconds: number) => Promise<unknown> = milliseconds => wait(milliseconds),
  now: () => number = Date.now) {
  let accessToken: string | undefined
  let expiresAt = 0
  let pending: Promise<string> | undefined

  async function exchange(): Promise<string> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let response: Response
      try {
        response = await request(tokenEndpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: credentials.refreshToken,
            client_id: credentials.clientId,
            client_secret: credentials.clientSecret,
          }).toString(),
        })
      } catch {
        if (attempt + 1 >= maxAttempts) throw new AmazonLwaError('Amazon authentication request failed.')
        await pause(250 * (2 ** attempt))
        continue
      }

      if (response.ok) {
        let data: unknown
        try { data = await response.json() }
        catch { throw new AmazonLwaError('Amazon returned an invalid authentication response.') }
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
          typeof (data as Record<string, unknown>).access_token !== 'string' ||
          !(data as Record<string, unknown>).access_token ||
          !Number.isSafeInteger((data as Record<string, unknown>).expires_in) ||
          ((data as Record<string, unknown>).expires_in as number) <= 0) {
          throw new AmazonLwaError('Amazon returned an invalid authentication response.')
        }
        const fields = data as { access_token: string; expires_in: number }
        const lifetime = fields.expires_in * 1000
        expiresAt = now() + lifetime - Math.min(60_000, Math.floor(lifetime / 10))
        accessToken = fields.access_token
        return accessToken
      }

      const retryAfterMs = retryAfterMilliseconds(response, now())
      void response.body?.cancel().catch(() => {})
      const retryable = response.status === 429 || response.status >= 500
      if (!retryable || attempt + 1 >= maxAttempts ||
        (retryAfterMs !== undefined && retryAfterMs > maxInlineRetryAfterMs)) {
        throw new AmazonLwaError(`Amazon authentication failed with HTTP ${response.status}.`,
          response.status, retryAfterMs)
      }
      await pause(retryAfterMs ?? 250 * (2 ** attempt))
    }
    throw new AmazonLwaError('Amazon authentication request failed.')
  }

  return {
    async getAccessToken(): Promise<string> {
      if (accessToken && now() < expiresAt) return accessToken
      if (!pending) {
        pending = exchange().finally(() => { pending = undefined })
      }
      return pending
    },
  }
}
