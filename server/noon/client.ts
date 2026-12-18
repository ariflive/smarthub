import { noonUaeScope } from './scope.js'
import { noonQuantityMaximum, validQuantity } from '../../shared/stock-update.js'
import { createPrivateKey, randomUUID, sign } from 'node:crypto'
import type { NoonCountry, NoonOffer } from '../../shared/noon.js'
import type { NoonCredentials } from './credentials.js'
import { parseStockResponse, parseWarehousePage, type NoonStockPair } from './inventory.js'
import { parseOfferMetadata } from './offer-metadata.js'
import type { NoonRequestCoordinator } from './request-coordinator.js'
import { setTimeout as wait } from 'node:timers/promises'

const gateway = 'https://noon-api-gateway.noon.partners'
const headers = { 'User-Agent': 'SmartHub/0.1.0' }

export interface NoonContentIssue {
  code: string
  message: string
}

export interface NoonContentImage {
  url: string
  sort: number
  visibility: string
  reviewStatus: string
  issues: NoonContentIssue[]
}

export interface NoonContentStatus {
  language: string
  content: {
    completeness: string
    missingAttributes: string[]
    invalidAttributes: string[]
  }
  qc: {
    status: string
    rejectionReasons: string[]
    comment: string
  }
  overallStatus: string
  errors: NoonContentIssue[]
}

export interface NoonContentResponse {
  skuParent: string
  attributes: Record<string, unknown>
  images: NoonContentImage[]
  statuses: NoonContentStatus[]
}

export interface NoonExportCreateResult {
  export_code: string
}

export interface NoonExportStatusResult {
  export_status: string
  download_url: string | null
  updated_at?: string
  export_code?: unknown
  export_category_code?: unknown
  project_code?: unknown
  params?: unknown
}

export class NoonError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterSeconds?: number,
    readonly upstreamStatus?: number) {
    super(message)
  }
}

async function createSession(
  credentials: NoonCredentials,
  request: typeof fetch,
  options: RequestInit,
  coordinator: NoonRequestCoordinator,
) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const claims = encode({ sub: credentials.keyId, iat: Math.floor(Date.now() / 1000), jti: randomUUID() })
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + claims
  let token: string
  try {
    const key = createPrivateKey(credentials.privateKey)
    if (key.asymmetricKeyType !== 'rsa') throw new Error('Invalid signing key type')
    token = unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')
  } catch {
    throw new NoonError(502, 'The Noon credentials do not contain a usable RSA private key.')
  }

  const login = await coordinator.request('identity-login', () => request(gateway + '/identity/public/v1/api/login', {
    ...options,
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, default_project_code: credentials.projectCode }),
  }), { signal: options.signal as AbortSignal })
  void login.body?.cancel().catch(() => {})
  if (login.status !== 200) throw identityFailure('Login', login)
  const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
  if (!cookie) throw new NoonError(502, 'Noon did not return a session cookie.')
  return cookie
}

export async function verifyNoonAuthentication(credentials: NoonCredentials, coordinator: NoonRequestCoordinator,
  request: typeof fetch = fetch) {
  const options = { redirect: 'error', signal: AbortSignal.timeout(10000) } as const
  const cookie = await createSession(credentials, request, options, coordinator)
  const response = await coordinator.request('identity-whoami', () => request(gateway + '/identity/v1/whoami', {
    ...options,
    method: 'GET',
    headers: { ...headers, Accept: 'application/json', Cookie: cookie },
  }), { signal: options.signal as AbortSignal })
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {})
    throw identityFailure('Whoami', response)
  }

  const identity: unknown = await response.json()
  if (!record(identity) || typeof identity.user_code !== 'string' || !identity.user_code.trim() ||
    typeof identity.username !== 'string' || !identity.username.trim()) {
    throw new NoonError(502, 'Noon returned an invalid whoami response.')
  }
}

function identityFailure(step: string, response: Response) {
  const { status } = response
  const prefix = `Noon ${step} returned HTTP ${status}.`
  if (status === 429) {
    const retryAfter = response.headers.get('Retry-After') ?? response.headers.get('X-Ratelimit-Retry-After') ?? ''
    const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) :
      Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000))
    const wait = Number.isSafeInteger(delay) ? `Wait at least ${delay} seconds` : 'Wait for the rate limit window to reset'
    return new NoonError(429, `${prefix} ${wait} before rerunning the test.`,
      Number.isSafeInteger(delay) ? delay : undefined, status)
  }
  if (status === 400 || status === 401 || status === 403) {
    const hint = step === 'Login' ?
      'Check for an expired or revoked key, verify the project permissions, and synchronize the Windows clock.' :
      'The session may have expired or the service account may lack access. Verify your credentials and permissions.'
    return new NoonError(502, `${prefix} ${hint}`, undefined, status)
  }
  return new NoonError(502, `${prefix} Check the Noon API status and try again later.`, undefined, status)
}

export async function readNoonOffer(
  partnerSku: string,
  credentials: NoonCredentials,
  coordinator: NoonRequestCoordinator,
  request: typeof fetch = fetch,
): Promise<NoonOffer> {
  const options = { redirect: 'error', signal: AbortSignal.timeout(10000) } as const
  const cookie = await createSession(credentials, request, options, coordinator)
  return readOffer(partnerSku, cookie, request, options, coordinator)
}

async function fetchOffer(partnerSku: string, cookie: string, request: typeof fetch, options: RequestInit,
  coordinator: NoonRequestCoordinator): Promise<unknown> {
  const result = await coordinator.request('offer', () => request(gateway + '/offer/v1/product/' + encodeURIComponent(partnerSku), {
    ...options,
    headers: { ...headers, Cookie: cookie },
  }), { signal: options.signal as AbortSignal })
  if (!result.ok) {
    void result.body?.cancel().catch(() => {})
    if (result.status === 404) throw new NoonError(404, 'No offer was found for this Partner SKU.')
    throw identityFailure('Offer lookup', result)
  }

  return result.json()
}

async function fetchContent(skuParent: string, cookie: string, request: typeof fetch, options: RequestInit,
  coordinator: NoonRequestCoordinator): Promise<NoonContentResponse> {
  const result = await coordinator.request('content-get', () => request(gateway + '/content/v1/product/content/get', {
    ...options,
    method: 'POST',
    headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sku_parent: skuParent }),
  }), { signal: options.signal as AbortSignal })
  if (!result.ok) {
    void result.body?.cancel().catch(() => {})
    throw identityFailure('Content get', result)
  }
  return parseNoonContent(await result.json())
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function issue(value: unknown): value is NoonContentIssue {
  return object(value) && typeof value.code === 'string' && typeof value.message === 'string'
}

function image(value: unknown): value is NoonContentImage {
  return object(value) && typeof value.url === 'string' && Number.isSafeInteger(value.sort) &&
    typeof value.visibility === 'string' && typeof value.review_status === 'string' &&
    Array.isArray(value.issues) && value.issues.every(issue)
}

function status(value: unknown): value is NoonContentStatus {
  return object(value) && typeof value.language === 'string' &&
    object(value.content) && typeof value.content.completeness === 'string' &&
    Array.isArray(value.content.missing_attributes) &&
    value.content.missing_attributes.every(item => typeof item === 'string') &&
    Array.isArray(value.content.invalid_attributes) &&
    value.content.invalid_attributes.every(item => typeof item === 'string') &&
    object(value.qc) && typeof value.qc.status === 'string' &&
    Array.isArray(value.qc.rejection_reasons) &&
    value.qc.rejection_reasons.every(item => typeof item === 'string') &&
    typeof value.qc.comment === 'string' &&
    typeof value.overall_status === 'string' &&
    Array.isArray(value.errors) && value.errors.every(issue)
}

export function parseNoonContent(data: unknown): NoonContentResponse {
  if (!object(data) || typeof data.sku_parent !== 'string' || !Array.isArray(data.images) ||
    !data.images.every(image) || !Array.isArray(data.statuses) || !data.statuses.every(status) ||
    !object(data.attributes)) throw new NoonError(502, 'Noon returned invalid content data.')
  return {
    skuParent: data.sku_parent,
    attributes: data.attributes,
    images: data.images.map(value => {
      const raw = value as unknown as Record<string, unknown>
      const image = value as NoonContentImage
      return {
        url: image.url,
        sort: image.sort,
        visibility: image.visibility,
        reviewStatus: raw['review_status'] as string,
        issues: (raw['issues'] as NoonContentIssue[]).map((item: unknown) => {
          const issue = item as NoonContentIssue
          return { code: issue.code, message: issue.message }
        }),
      }
    }),
    statuses: data.statuses.map(value => {
      const raw = value as unknown as Record<string, unknown>
      const status = value as NoonContentStatus
      return {
        language: status.language,
        content: {
          completeness: status.content.completeness,
          missingAttributes: (raw['content'] as Record<string, unknown>)['missing_attributes'] as string[],
          invalidAttributes: (raw['content'] as Record<string, unknown>)['invalid_attributes'] as string[],
        },
        qc: {
          status: status.qc.status,
          rejectionReasons: (raw['qc'] as Record<string, unknown>)['rejection_reasons'] as string[],
          comment: status.qc.comment,
        },
        overallStatus: raw['overall_status'] as string,
        errors: status.errors.map((item: unknown) => {
          const issue = item as NoonContentIssue
          return { code: issue.code, message: issue.message }
        }),
      }
    }),
  }
}

async function readOffer(partnerSku: string, cookie: string, request: typeof fetch, options: RequestInit,
  coordinator: NoonRequestCoordinator) {
  const data = await fetchOffer(partnerSku, cookie, request, options, coordinator)
  if (!record(data) || data.partner_sku !== partnerSku || typeof data.sku !== 'string' ||
    typeof data.title !== 'string' || !Array.isArray(data.offers) ||
    !data.offers.every(offer => record(offer) && typeof offer.country_code === 'string')) {
    throw invalidOffer()
  }
  const uaeOffers = data.offers.filter(offer => offer.country_code === 'ae')
  if (uaeOffers.length === 0) throw new NoonError(404, 'No UAE offer was found for this Partner SKU.')
  const [offer] = uaeOffers
  const quantity: unknown = offer.active_net_stock
  if (uaeOffers.length !== 1 || typeof offer.offer_code !== 'string' || typeof offer.live_status !== 'boolean' ||
    typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 0) {
    throw invalidOffer()
  }
  return {
    partnerSku,
    noonSku: data.sku,
    title: data.title,
    offerCode: offer.offer_code,
    activeNetStock: quantity,
    live: offer.live_status,
    checkedAt: new Date().toISOString(),
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidOffer() {
  return new NoonError(502, 'Noon returned unexpected offer data.')
}

export async function openNoonProductSession(credentials: NoonCredentials, coordinator: NoonRequestCoordinator,
  request: typeof fetch = fetch, deadlineMs = 50000) {
  const sessionDeadline = AbortSignal.timeout(deadlineMs)
  const options = () => ({
    redirect: 'error',
    signal: AbortSignal.any([sessionDeadline, AbortSignal.timeout(10000)]),
  } as const)
  const cookie = await createSession(credentials, request, options(), coordinator)
  async function getExportCategories() {
    const requestOptions = options()
    const response = await coordinator.request('export-categories', () =>
      request(gateway + '/impex/v1/export/category/list', {
        ...requestOptions, headers: { ...headers, Accept: 'application/json', Cookie: cookie },
      }), { signal: requestOptions.signal })
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {})
      throw identityFailure('Export category list', response)
    }
    const data: unknown = await response.json()
    if (!record(data) || !Array.isArray(data.export_categories) ||
      !data.export_categories.every(category => record(category) &&
        typeof category.export_category_code === 'string' && record(category.params))) {
      throw new NoonError(502, 'Noon returned an invalid export category list.')
    }
    return data.export_categories as { export_category_code: string; params: Record<string, unknown> }[]
  }

  async function inventoryRequest(path: string, step: string, body: object, signal?: AbortSignal): Promise<unknown> {
    const defaults = options()
    const requestOptions = signal ? { ...defaults, signal: AbortSignal.any([defaults.signal, signal]) } : defaults
    const endpoint = path === '/stock/v1/stock-update' ? 'stock-update' :
      path === '/impex/v1/export/create' ? 'export-create' :
      path === '/impex/v1/export/status' ? 'export-status' :
        path === '/pricing/v1/pricing/get' ? 'pricing' :
        path.includes('/warehouse-platform/') ? 'warehouse' : 'stock'
    const response = await coordinator.request(endpoint,
      () => request(gateway + path, {
      ...requestOptions, method: 'POST', headers: { ...headers, Accept: 'application/json',
        'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
    }), { signal: requestOptions.signal, retrySafe: endpoint !== 'stock-update' && endpoint !== 'export-create' && endpoint !== 'export-status' })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw identityFailure(step, response)
    }
    return response.json()
  }

  async function fetchStockResponse(pairs: readonly NoonStockPair[]) {
    return inventoryRequest('/stock/v1/stock-list', 'Stock lookup', {
      items: pairs.map(({ partnerSku, warehouseCode }) => ({ partner_sku: partnerSku, warehouse_code: warehouseCode })),
    })
  }

  return {
    getExportCategories,
    async listExportCategories() {
      return (await getExportCategories()).map(category => category.export_category_code)
    },
    readOffer(partnerSku: string) {
      return readOffer(partnerSku, cookie, request, options(), coordinator)
    },
    async readOfferMetadata(partnerSku: string, country: NoonCountry = 'ae') {
      const data = await fetchOffer(partnerSku, cookie, request, options(), coordinator)
      return parseOfferMetadata(data, partnerSku, country)
    },
    readPricing(partnerSkus: readonly string[], country: NoonCountry) {
      return inventoryRequest('/pricing/v1/pricing/get', 'Pricing lookup', {
        items: partnerSkus.map(partnerSku => ({ partner_sku: partnerSku, country_code: country })),
      })
    },
    async readWarehouses(pause: (milliseconds: number) => Promise<unknown> = milliseconds => wait(milliseconds)) {
      const warehouses = []
      const cursors = new Set<string>()
      let nextToken = ''
      let pageNumber = 0
      do {
        if (pageNumber++ > 0) await pause(2000)
        const data = await inventoryRequest('/warehouse-platform/v1/warehouses/list', 'Warehouse list',
          { next_token: nextToken, filters: null })
        const page = parseWarehousePage(data)
        warehouses.push(...page.warehouses)
        nextToken = page.nextToken
        if (nextToken && cursors.has(nextToken)) throw new NoonError(502, 'Noon returned a repeated warehouse page cursor.')
        if (nextToken) cursors.add(nextToken)
      } while (nextToken)
      return warehouses
    },
    async updateStock({ partnerSku, warehouseCode }: NoonStockPair, quantity: number) {
      const scope = noonUaeScope()
      const warehouses = process.env.SMARTHUB_NOON_UAE_WRITE_WAREHOUSES?.split(',').map(code => code.trim())
      if (process.env.SMARTHUB_NOON_UAE_WRITES !== 'true' || !scope ||
          credentials.projectCode !== scope.project || warehouseCode !== scope.warehouse ||
          process.env.SMARTHUB_NOON_UAE_WRITE_PROJECT !== scope.project ||
          warehouses?.length !== 1 || warehouses[0] !== scope.warehouse ||
          process.env.SMARTHUB_NOON_UAE_WRITE_FULFILLMENT !== 'directship_v2') {
        throw new Error('Unauthorized stock warehouse')
      }
      if (!validQuantity(quantity, noonQuantityMaximum)) throw new Error('Invalid stock quantity')
      const data = await inventoryRequest('/stock/v1/stock-update', 'Stock update', {
        items: [{ partner_sku: partnerSku, warehouse_code: warehouseCode, qty: quantity }],
      })
      if (!record(data) || !Array.isArray(data.items) || data.items.length !== 1) return 'uncertain'
      const item: unknown = data.items[0]
      if (!record(item) || item.partner_sku !== partnerSku || item.warehouse_code !== warehouseCode ||
        !record(item.status) || typeof item.status.status_code !== 'string' || !item.status.status_code) return 'uncertain'
      return item.status.status_code === 'OK' ? 'accepted' : 'failed'
    },
    async readStock(pairs: readonly NoonStockPair[], allowInvalidOptionalMetadata = false) {
      return parseStockResponse(await fetchStockResponse(pairs), pairs, allowInvalidOptionalMetadata)
    },
    async readContent(skuParent: string) {
      return fetchContent(skuParent, cookie, request, options(), coordinator)
    },
    async createExport(exportCategoryCode: string, params: object): Promise<NoonExportCreateResult> {
      const data = await inventoryRequest('/impex/v1/export/create', 'Create export', {
        export_category_code: exportCategoryCode,
        params,
      })
      if (!record(data) || typeof data.export_code !== 'string') {
        throw new NoonError(502, 'Noon returned an invalid export creation response.')
      }
      return { export_code: data.export_code }
    },

    async getExportStatus(exportCode: string, signal?: AbortSignal): Promise<NoonExportStatusResult> {
      const data = await inventoryRequest('/impex/v1/export/status', 'Get export status', {
        export_code: exportCode,
      }, signal)
      if (!record(data) || typeof data.export_status !== 'string') {
        throw new NoonError(502, 'Noon returned an invalid export status response.')
      }
      return {
        export_status: data.export_status.trim().toUpperCase(),
        download_url: typeof data.download_url === 'string' ? data.download_url : null,
        ...(typeof data.updated_at === 'string' ? { updated_at: data.updated_at } : {}),
        ...('params' in data ? { params: data.params, export_code: data.export_code,
          export_category_code: data.export_category_code, project_code: data.project_code } : {}),
      }
    },

    readStockResponse: fetchStockResponse,
  }
}
