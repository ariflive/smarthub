import { ExternalLink } from 'lucide-react'
import type { CachedProduct } from '../shared/cached-products'
import { productLinks } from '../shared/product-links'
import { CopyValueButton } from './copy-value-button'

const visibleUrlLength = 45

function LinkRow({ label, url }: { label: string; url: string | null }) {
  return <>
    <dt>{label}</dt>
    <dd>{url ? <>
      <a href={url} title={url} target="_blank" rel="noopener noreferrer">
        <span>{url.length > visibleUrlLength ? `${url.slice(0, visibleUrlLength)}…` : url}</span>
        <ExternalLink size={13} aria-hidden="true" />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      <CopyValueButton key={url} value={url} label={`${label} URL`} />
    </> : 'Unavailable'}</dd>
  </>
}

export function ProductLinks({ product }: { product: CachedProduct }) {
  const links = productLinks(product)
  if (!links) return null
  return <dl className="product-links">
    <LinkRow label="Product Page" url={links.productPage} />
    <LinkRow label={links.sellerPage ? 'Seller Page' : 'Seller Catalogue'} url={links.sellerPage ?? links.sellerCatalogue} />
  </dl>
}
