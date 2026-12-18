import type { ReactNode } from 'react'
import { currentTrendyolStock, isNoonProduct, noonListingStock, type CachedProduct } from '../shared/cached-products'
import { formatDubaiDateTime } from '../shared/display-time'
import { CopyValueButton } from './copy-value-button'
import { ProductLinks } from './product-links'
import { ProductImagePreview } from './product-image-preview'
import { StockQuantity } from './stock-quantity'

const aed = new Intl.NumberFormat('en-AE', { style: 'currency', currency: 'AED' })
const sar = new Intl.NumberFormat('en-SA', { style: 'currency', currency: 'SAR' })

function Value({ label, value, className }: { label: string; value: string | null; className?: string }) {
  return <dd className={className}>{value ?? 'Unavailable'}
    {value && <CopyValueButton value={value} label={label} />}
  </dd>
}

function DateField({ label, value }: { label: string; value: string }) {
  const formatted = formatDubaiDateTime(value)
  return <div>
    <dt>{label}</dt>
    <dd><time dateTime={value}>{formatted}</time>
      {formatted && <CopyValueButton value={formatted} label={label} />}
    </dd>
  </div>
}

export function ProductCard({ onUpdated, product, store, amazonStock = null, additionalDetails }: {
  product: CachedProduct
  store: { name: string; brand: string; country: string }
  onUpdated: (message: string) => void
  amazonStock?: number | null
  additionalDetails?: ReactNode
}) {
  const noon = isNoonProduct(product) ? product : null
  const trendyol = product.marketplace === 'Trendyol UAE' ? product : null
  const title = product.title?.trim() || null
  const sellerSku = 'sellerSku' in product ? product.sellerSku?.trim() || null : null
  const identityLabel = noon ? 'Partner SKU' : trendyol && !sellerSku ? 'Barcode' : 'Seller SKU'
  const identity = noon?.partnerSku ?? sellerSku ?? trendyol?.barcode ?? null
  const extraIdLabel = noon ? 'PSKU' : trendyol ? 'Barcode' : 'ASIN'
  const extraId = noon?.pskuCode ?? (trendyol && sellerSku ? trendyol.barcode : null) ??
    ('asin' in product ? product.asin : null)
  const status = noon?.productionConfirmedAt ? 'Live' : noon?.listingStatus?.trim() || (trendyol ? 'Approved' : null)
  const description = (noon?.description ?? trendyol?.description)?.trim()
  const stock = noon && noonListingStock(noon)
  const selected = stock?.selected
  const quantity = stock ? stock.quantity : trendyol ? trendyol.quantity : amazonStock
  const current = stock ? stock.current : trendyol ? currentTrendyolStock(trendyol) : amazonStock !== null
  const stockFetchedAt = selected?.confirmedAt ?? trendyol?.stockFetchedAt
  const amount = noon?.salePrice ?? trendyol?.salePrice
  const salePrice = amount == null ? null : (noon?.marketplace === 'Noon KSA' ? sar : aed).format(amount)

  return <li className="product-card" data-brand={store.brand}>
    <div className="product-card-row">
      <ProductImagePreview key={noon?.cachedImageUrl ?? product.imageUrl ?? ''} url={product.imageUrl}
        localUrl={noon?.cachedImageUrl} title={title ?? 'Product'} />
      <div className="product-card-identity">
        <div className="product-card-badges">
          <span className="product-store" data-brand={store.brand}>{store.name}</span>
          <span className="product-card-status" data-live={Boolean(noon?.productionConfirmedAt)}>
            <span className="sr-only">Listing status: </span>{status ?? 'Status unavailable'}
          </span>
          {status && <CopyValueButton value={status} label="listing status" />}
        </div>
        <h3>{title ?? 'Title unavailable'}{title && <CopyValueButton value={title} label="title" />}</h3>
        <dl className="product-card-sku"><dt>{identityLabel}</dt><Value label={identityLabel} value={identity} className="sku" /></dl>
        <ProductLinks product={product} />
      </div>
      <dl className="product-card-metrics">
        <div><dt>Sale price</dt><Value label="sale price" value={salePrice} className="product-card-price" /></div>
        <div><dt>Stock</dt><dd><StockQuantity key={selected?.checkedAt ?? trendyol?.stockFetchedAt} quantity={quantity} label="stock quantity"
          confirmedOnly={!current} showControls={current} onUpdated={onUpdated} maximum={selected?.writeMaximum ?? trendyol?.writeMaximum}
          target={noon?.marketplace === 'Noon UAE' && selected?.writeMaximum !== undefined ? {
            marketplace: noon.marketplace, listingId: noon.id, sku: noon.partnerSku,
            warehouse: selected.warehouseCode, checkedAt: selected.checkedAt,
          } : trendyol?.writeMaximum !== undefined && trendyol.stockFetchedAt && current ? {
            marketplace: trendyol.marketplace, listingId: trendyol.id, contentId: trendyol.contentId,
            barcode: trendyol.barcode, checkedAt: trendyol.stockFetchedAt,
          } : undefined} />
          {selected && <small className="product-stock-note">{selected.warehouseName}</small>}
          {!current && quantity !== null && <small className="product-stock-note">
            {noon?.marketplace === 'Noon KSA' ? 'Partial warehouse coverage' : 'Previously confirmed'}
          </small>}
          {'asin' in product && quantity === null && <a className="product-stock-note" href="#inventory">See Inventory</a>}
        </dd></div>
      </dl>
    </div>
    <details className="product-card-details">
      <summary>Listing details</summary>
      <div className="product-card-detail-content">
        <dl className="product-detail-fields">
          {extraId && <div><dt>{extraIdLabel}</dt><Value label={extraIdLabel} value={extraId} className="sku" /></div>}
          {noon?.priceCheckedAt && <DateField label="Price confirmed" value={noon.priceCheckedAt} />}
          <DateField label={noon?.productionConfirmedAt ? 'Listing confirmed' : 'Catalogue sync'}
            value={noon?.productionConfirmedAt ?? product.lastFetchedAt} />
          {stockFetchedAt && <DateField label={current ? 'Stock confirmed' : 'Previous stock confirmation'} value={stockFetchedAt} />}
          {product.marketplaceUpdatedAt && <DateField label="Marketplace updated" value={product.marketplaceUpdatedAt} />}
        </dl>
        {description && <p className="noon-product-description">{description}<CopyValueButton value={description} label="description" /></p>}
        {additionalDetails}
      </div>
    </details>
  </li>
}
