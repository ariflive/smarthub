import { isNoonProduct, type CachedProduct, type NoonCachedProduct } from './cached-products.js'

function noonIdentifiers(sku: string | null | undefined) {
  return /^(Z[A-Z0-9]{20}Z|N[0-9]{7,10}[A-Z])(?:-[1-9]\d*)?$/.exec(sku?.trim() ?? '')
}

export function noonParentSku(sku: string | null | undefined) {
  return noonIdentifiers(sku)?.[1]
}

function noonSellerPage({ noonSku, pskuCode, projectCode }: NoonCachedProduct) {
  const parent = noonParentSku(noonSku)
  if (!parent || !pskuCode || !/^[a-f0-9]{32}$/i.test(pskuCode) ||
      !projectCode || !/^PRJ\d+$/.test(projectCode)) return null
  const query = new URLSearchParams({ code: pskuCode, offerTab: 'noon', project: projectCode })
  return `https://noon-catalog.noon.partners/en/catalog/${parent}/d?${query}`
}

function noonProductPage(sku: string | null | undefined, title: string | null, country: 'uae' | 'saudi') {
  const match = noonIdentifiers(sku)
  if (!match) return null
  const [fullSku, parent] = match
  if (country === 'uae' && parent.startsWith('Z') && fullSku !== parent) {
    return `https://www.noon.com/uae-en/product/${parent}/p/?o=${fullSku.toLowerCase()}`
  }
  const slug = title?.toLowerCase().match(/[a-z0-9]+/g)?.join('-')
  if (!slug) return null
  return `https://www.noon.com/${country}-en/${slug}/${parent}/p/`
}

export function productLinks(product: CachedProduct) {
  if (isNoonProduct(product)) {
    return {
      productPage: noonProductPage(product.noonSku, product.title, product.marketplace === 'Noon KSA' ? 'saudi' : 'uae'),
      sellerPage: noonSellerPage(product),
      sellerCatalogue: 'https://noon-catalog.noon.partners/',
    }
  }
  if (product.marketplace === 'Trendyol UAE') {
    return {
      productPage: Number.isSafeInteger(product.contentId) && product.contentId > 0
        ? `https://www.trendyol.com/ty/ty-p-${product.contentId}` : null,
      sellerCatalogue: 'https://partner.trendyol.com/ae/product-listing/on-sale',
    }
  }
  return null
}
