import { isPartnerSku, type NoonOffer } from '../../shared/noon.js'

export interface NoonProductSample {
  marketplace: 'Noon UAE'
  partnerSku: string
  noonProductId: string
  title: string
  description: null
  imageUrls: null
  listingStatus: boolean
  warehouseCode: null
  stockQuantity: number
  lastFetchedAt: string
}

export function parseSampleSkus(args: string[]) {
  if (args.length > 10 || !args.every(isPartnerSku)) {
    throw new Error('Supply at most 10 valid Noon Partner SKUs.')
  }
  return [...new Set(args)]
}

export function normalizeNoonOffer(offer: NoonOffer): NoonProductSample {
  return {
    marketplace: 'Noon UAE',
    partnerSku: offer.partnerSku,
    noonProductId: offer.noonSku,
    title: offer.title,
    description: null,
    imageUrls: null,
    listingStatus: offer.live,
    warehouseCode: null,
    stockQuantity: offer.activeNetStock,
    lastFetchedAt: offer.checkedAt,
  }
}
