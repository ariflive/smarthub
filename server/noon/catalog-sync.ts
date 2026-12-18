import { setTimeout as sleep } from 'node:timers/promises'
import type { openCatalogRepository } from '../catalog-repository.js'
import { downloadCatalogReportBytes } from './catalog-download.js'
import { CatalogReportError, parseCatalogReport } from './catalog-report.js'
import { NoonError, openNoonProductSession, type NoonExportStatusResult } from './client.js'
import { loadNoonCredentials, type NoonCredentials } from './credentials.js'
import { isPartnerSku, type NoonCatalogRefreshStage, type NoonCountry } from '../../shared/noon.js'

const pollingLimitMs = 15 * 60_000
const reservationDurationMs = pollingLimitMs + 120_000
const pollIntervalMs = 20_000
const maxPolls = 45
const stalePendingMs = 60 * 60_000
export const catalogueCategory = 'noon_catalog_catalogexport'

export function isLiveCatalogueExport(status: NoonExportStatusResult, exportCode: string, project: string, country: NoonCountry) {
  return status.export_code === exportCode && status.project_code === project &&
    status.export_category_code === catalogueCategory && matchesLiveExportParams(status.params, country)
}

function matchesLiveExportParams(value: unknown, country: NoonCountry) {
  if (typeof value !== 'string') return false
  try {
    const params: unknown = JSON.parse(value)
    return !!params && typeof params === 'object' && 'country' in params && params.country === country &&
      'noon_status' in params && params.noon_status === 'live'
  } catch {
    return false
  }
}

export class NoonCatalogPollingTimeout extends CatalogReportError {}

type CatalogSyncRepository = Pick<ReturnType<typeof openCatalogRepository>,
  'noonImports' | 'noonRequests' | 'reserveNoonSample' | 'updateNoonReservation' |
  'readNoonExport' | 'beginNoonExport' | 'setNoonExportCode' | 'finishNoonExport' | 'clearRejectedNoonExport'>

type SyncStage = 'credentials' | 'SQLite open or migration' | 'SQLite import history' |
  'SQLite job reservation' | 'SQLite request coordination' | 'authentication' | 'export creation' | 'export status' | 'download' |
  'validation' | 'SQLite import transaction' | 'SQLite close'

export function catalogSyncFailure(stage: SyncStage, error: unknown) {
  let detail = 'The operation failed.'
  if (error instanceof CatalogReportError || error instanceof NoonError) {
    detail = error.message
  } else if (error instanceof SyntaxError && (stage === 'authentication' || stage === 'export status')) {
    detail = 'Noon returned an invalid JSON response.'
  } else if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) {
    detail = 'The operation timed out or was interrupted.'
  } else if (stage === 'credentials') {
    const fileMissing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    const invalidJson = error instanceof Error && [
      'The Noon credentials file is not valid JSON.', 'Invalid Noon service account credentials',
    ].includes(error.message)
    detail = fileMissing ? 'The protected credentials file or Windows PowerShell could not be found.' :
      invalidJson ? 'The decrypted credentials are invalid.' :
        'Could not read or decrypt the protected credentials. Run under the Windows user who provisioned them.'
  } else if (stage === 'authentication' || stage === 'export status' || stage === 'export creation') {
    detail = 'The request failed before a usable Noon response was received.'
  }
  const cause = error instanceof CatalogReportError ? error.cause : error
  if (cause instanceof Error &&
      'code' in cause && cause.code === 'ERR_SQLITE_ERROR' &&
      'errcode' in cause && typeof cause.errcode === 'number' && Number.isInteger(cause.errcode)) {
    if (!(error instanceof CatalogReportError)) {
      switch (cause.errcode & 255) {
        case 1:
          if (cause.message === 'no such column: request_lease_until') {
            detail = 'SQLite schema is missing noon_request_cooldowns.request_lease_until.'
          } else if (cause.message === 'no such column: cached_listing_count') {
            detail = 'SQLite schema is missing noon_catalog_imports.cached_listing_count.'
          } else if (/(?:^|: )no such (?:table|column):|has no column named /.test(cause.message)) {
            detail = 'SQLite schema is missing a required table or column.'
          } else {
            detail = 'SQLite could not prepare or execute the statement.'
          }
          break
        case 5:
        case 6:
          detail = 'The SQLite database is busy or locked.'
          break
        case 8:
          detail = 'The SQLite database is read-only.'
          break
        case 14:
          detail = 'SQLite could not open the database.'
          break
        case 19:
          detail = 'A SQLite constraint rejected the operation.'
          break
        default:
          detail = 'SQLite rejected the operation.'
      }
    }
    detail += ` SQLite error code ${cause.errcode}.`
  }
  return new CatalogReportError(`[${stage}] ${detail}`)
}

export async function loadNoonCatalogueCredentials(country: NoonCountry, load = loadNoonCredentials) {
  return load(country).catch(error => { throw catalogSyncFailure('credentials', error) })
}

export async function syncNoonProductionCatalog(
  repository: CatalogSyncRepository,
  credentials: NoonCredentials,
  exportCode: string,
  expectedUniqueSkus: number,
  request: typeof fetch = fetch,
  pause: (milliseconds: number) => Promise<unknown> = sleep,
  country: NoonCountry = 'ae',
) {
  if (!isNoonCatalogSyncInput(exportCode, expectedUniqueSkus, country)) {
    throw new CatalogReportError('Provide an existing Noon export code and its verified SKU count (zero is accepted for KSA).')
  }
  return syncCatalogue(repository, credentials, { exportCode, expectedUniqueSkus }, request, pause,
    undefined, false, Date.now, country)
}

export function refreshNoonProductionCatalog(
  repository: CatalogSyncRepository,
  credentials: NoonCredentials,
  progress: (stage: NoonCatalogRefreshStage, retryAt?: number) => void,
  request: typeof fetch = fetch,
  pause: (milliseconds: number) => Promise<unknown> = sleep,
  trackPipeline = false,
  now = Date.now,
  country: NoonCountry = 'ae',
) {
  return syncCatalogue(repository, credentials, undefined, request, pause, progress, trackPipeline, now, country)
}

async function syncCatalogue(
  repository: CatalogSyncRepository, credentials: NoonCredentials,
  existingExport: { exportCode: string; expectedUniqueSkus: number } | undefined,
  request: typeof fetch, pause: (milliseconds: number) => Promise<unknown>,
  progress?: (stage: NoonCatalogRefreshStage, retryAt?: number) => void,
  trackPipeline = false,
  now = Date.now,
  country: NoonCountry = 'ae',
) {
  const project = credentials.projectCode
  let exportCode = existingExport?.exportCode
  const expectedUniqueSkus = existingExport?.expectedUniqueSkus
  let stage: SyncStage = 'SQLite import history'
  let reservationUntil: number | undefined
  try {
    if (exportCode) {
      const existing = repository.noonImports.readImport(project, exportCode)
      if (existing) {
        if (existing.country !== country) throw new CatalogReportError('This Noon export is already associated with another store.')
        return { exportCode, ...existing, alreadyImported: true }
      }
    }

    stage = 'SQLite job reservation'
    const startedAt = now()
    if (!repository.reserveNoonSample(project, startedAt, reservationDurationMs)) {
      throw new CatalogReportError('Another Noon job is active or its cooldown has not elapsed.')
    }
    reservationUntil = startedAt + reservationDurationMs

    stage = 'SQLite request coordination'
    const coordinator = repository.noonRequests(project)
    const pending = !exportCode ? repository.readNoonExport(project, country) : undefined
    const resuming = pending?.completed === 0
    if (resuming) {
      if (!pending.code) throw new CatalogReportError('The previous export request has an unknown outcome. Recover its export code from Noon Request Logs and synchronize it with the existing-export command.')
      exportCode = pending.code
    }
    stage = 'authentication'
    progress?.('authenticating')
    const session = await openNoonProductSession(
      credentials, coordinator, request, pollingLimitMs + 30_000,
    )
    if (!exportCode) {
      stage = 'export creation'
      progress?.('creating')
      if (!repository.beginNoonExport(project, true, country)) {
        throw new CatalogReportError('A Noon export is already pending.')
      }
      try {
        const created = await session.createExport(catalogueCategory, { country, noon_status: 'live' })
        if (!isNoonExportCode(created.export_code)) throw new CatalogReportError('Noon returned an invalid export code.')
        exportCode = created.export_code
        if (!repository.setNoonExportCode(project, exportCode, country)) {
          throw new CatalogReportError('The export code could not be saved.')
        }
      } catch (error) {
        if (error instanceof NoonError && [400, 401, 403, 404, 429].includes(error.upstreamStatus ?? 0)) {
          repository.clearRejectedNoonExport(project, country)
          throw error
        }
        throw new CatalogReportError('Noon export creation could not be confirmed. Check Noon Request Logs before starting another export.')
      }
    }
    stage = 'export status'
    const deadline = performance.now() + pollingLimitMs
    progress?.('waiting')
    let delay = 0
    let limitHits = 0
    let undatedPendingPolls = 0
    let onlyUndatedPending = true
    let lastWait: 'pending' | 'throttled' | 'transient' = 'pending'
    for (let attempt = 0; attempt < maxPolls && delay < deadline - performance.now(); attempt++) {
      if (delay) {
        if (lastWait === 'throttled') progress?.('cooldown', now() + delay)
        await pause(delay)
        if (lastWait === 'throttled') progress?.('waiting')
      }
      const remainingMs = Math.floor(deadline - performance.now())
      if (remainingMs <= 0) break
      let status
      try {
        status = await session.getExportStatus(exportCode, AbortSignal.timeout(remainingMs))
        limitHits = 0
        lastWait = 'pending'
      } catch (error) {
        onlyUndatedPending = false
        if (error instanceof NoonError && error.upstreamStatus === 429) {
          const fallbackSeconds = 60 * 2 ** Math.min(limitHits, 2)
          limitHits++
          delay = Math.max(pollIntervalMs, (error.retryAfterSeconds ?? fallbackSeconds) * 1000)
          lastWait = 'throttled'
        } else if (error instanceof NoonError && error.upstreamStatus === 404) {
          repository.finishNoonExport(project, exportCode, country)
          throw new CatalogReportError('Noon could not find the saved export. Start a new refresh to request another report.')
        } else if ((error instanceof Error && error.name === 'TimeoutError') ||
            (error instanceof NoonError && [500, 502, 503, 504].includes(error.upstreamStatus ?? 0))) {
          delay = pollIntervalMs
          lastWait = 'transient'
        } else throw error
        continue
      }
      if (status.export_status === 'ERROR' || status.export_status === 'FAILED') {
        repository.finishNoonExport(project, exportCode, country)
        throw new CatalogReportError('Noon reported a failed catalogue export.')
      }
      if (status.export_status !== 'COMPLETE') {
        const updatedAt = Date.parse(status.updated_at ?? '')
        const pendingStatus = status.export_status === 'PENDING'
        if (resuming && pendingStatus && now() - updatedAt >= stalePendingMs) {
          repository.finishNoonExport(project, exportCode, country)
          throw new CatalogReportError('The saved Noon export has been pending without an update for at least an hour. Start a new refresh to request another report.')
        }
        if (pendingStatus && !Number.isFinite(updatedAt)) undatedPendingPolls++
        else onlyUndatedPending = false
        delay = pollIntervalMs
        continue
      }

      if (!isLiveCatalogueExport(status, exportCode, project, country)) {
        repository.finishNoonExport(project, exportCode, country)
        throw new CatalogReportError(`Noon did not confirm the completed export belongs to the ${country === 'sa' ? 'KSA' : 'UAE'} project and live catalogue request.`)
      }
      stage = 'download'
      progress?.('downloading')
      const bytes = await downloadCatalogReportBytes(status, 'storage.googleapis.com', request)
      stage = 'validation'
      progress?.('validating')
      let report
      try {
        report = parseCatalogReport(bytes)
      } catch (error) {
        repository.finishNoonExport(project, exportCode, country)
        throw error
      }
      const liveRows = report.listings.filter(listing => listing.listingStatus?.trim().toLowerCase() === 'live').length
      if ((report.uniquePartnerSkus === 0 && (country !== 'sa' ||
            report.columns.filter(column => column === 'noon_status').length !== 1)) ||
          (expectedUniqueSkus !== undefined && report.uniquePartnerSkus !== expectedUniqueSkus) ||
          report.totalRows !== report.uniquePartnerSkus ||
          report.listings.some(listing => !isPartnerSku(listing.partnerSku)) ||
          liveRows !== report.totalRows) {
        repository.finishNoonExport(project, exportCode, country)
        const expected = expectedUniqueSkus === undefined ? '' : `Expected ${expectedUniqueSkus}. `
        throw new CatalogReportError('The report does not contain the expected complete set of unique live listings. ' +
          expected + `Found ${report.totalRows} rows, ${report.uniquePartnerSkus} unique SKUs, and ${liveRows} live rows.`)
      }
      stage = 'SQLite import transaction'
      progress?.('saving')
      const fetchedAt = new Date(now()).toISOString()
      const result = repository.noonImports.importReport(project, country, report, fetchedAt, {
        exportCode, reservationUntil, trackPipeline,
      })
      return { exportCode, ...result }
    }
    // Older responses may omit updated_at. Require a full, clean resume window before retiring one.
    if (resuming && onlyUndatedPending && undatedPendingPolls > 1) {
      repository.finishNoonExport(project, exportCode, country)
      throw new CatalogReportError('The saved Noon export stayed pending throughout the resume window. Start a new refresh to request another report.')
    }
    const detail = lastWait === 'throttled' ?
      `Noon rate limiting paused polling. Wait at least ${Math.ceil(delay / 1000)} seconds before resuming.` :
      lastWait === 'transient' ? 'The last Noon status request did not return a usable result.' :
        'Noon had not completed the report when the polling window ended.'
    throw new NoonCatalogPollingTimeout(`Polling limit reached. ${detail} Resume using the same export.`)
  } catch (error) {
    if (error instanceof NoonCatalogPollingTimeout) throw error
    throw catalogSyncFailure(stage, error)
  } finally {
    if (reservationUntil !== undefined) {
      try {
        const finishedAt = now()
        repository.updateNoonReservation(project, reservationUntil, finishedAt, finishedAt)
      } catch {
        // The bounded reservation expires if cleanup fails. A committed import remains successful.
      }
    }
  }
}

export function isNoonCatalogSyncInput(exportCode: string, expectedUniqueSkus: number, country: NoonCountry = 'ae') {
  return isNoonExportCode(exportCode) && Number.isSafeInteger(expectedUniqueSkus) &&
    expectedUniqueSkus >= (country === 'sa' ? 0 : 1)
}

export function isNoonExportCode(exportCode: string) {
  return typeof exportCode === 'string' && /^[a-z0-9_.-]{1,256}$/i.test(exportCode)
}
