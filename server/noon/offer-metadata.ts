import { setTimeout as wait } from 'node:timers/promises'
import type { NoonCountry } from '../../shared/noon.js'

export interface NoonOfferMetadata {
  noonSku: string | null
  title: string | null
}

export class OfferMetadataError extends Error {}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseOfferMetadata(data: unknown, partnerSku: string, country: NoonCountry = 'ae'): NoonOfferMetadata | null {
  if (!object(data) || data.partner_sku !== partnerSku || !Array.isArray(data.offers) ||
    !data.offers.every(offer => object(offer) && typeof offer.country_code === 'string') ||
    (data.sku != null && typeof data.sku !== 'string') ||
    (data.title != null && typeof data.title !== 'string')) {
    throw new OfferMetadataError('Noon returned invalid or mismatched offer metadata.')
  }
  if (!data.offers.some(offer => offer.country_code === country)) return null
  return {
    noonSku: typeof data.sku === 'string' && data.sku.trim() ? data.sku : null,
    title: typeof data.title === 'string' && data.title.trim() ? data.title : null,
  }
}

export async function readWithOneRetry<T>(
  read: () => Promise<T>,
  retryable: (error: unknown) => boolean,
  pause: (milliseconds: number) => Promise<unknown> = milliseconds => wait(milliseconds),
) {
  try {
    return await read()
  } catch (error) {
    if (!retryable(error)) throw error
    await pause(1000)
    return read()
  }
}
