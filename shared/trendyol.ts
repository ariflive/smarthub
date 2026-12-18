import { isPage, type Page } from './pagination.js'

export interface TrendyolAttributeCombination {
  attributeId: number
  attributeValueId: number
  attributeValue: string | null
}

export interface TrendyolProductOption {
  id: number
  barcode: string | null
  stockCode: string | null
  price: number | null
  discountedPrice: number | null
  quantity: number | null
  attributeCombination: TrendyolAttributeCombination[] | null
}

export interface TrendyolProduct {
  id: number
  productMainId: number | null
  title: string | null
  description: string | null
  quantity: number | null
  price: number | null
  discountedPrice: number | null
  currency: string | null
  stockCode: string | null
  barcode: string | null
  categoryId: number | null
  brand: string | null
  status: string | null
  listingId: number | null
  createdDate: string | null
  updatedDate: string | null
  images: string[] | null
  optionList: TrendyolProductOption[] | null
}

export interface TrendyolInventoryItem {
  productId: number
  productMainId: number | null
  stockCode: string | null
  barcode: string | null
  quantity: number | null
  price: number | null
  discountedPrice: number | null
}

export type TrendyolProductId = number
export type TrendyolStockCode = string
export type TrendyolBarcode = string

export interface TrendyolProductResponse {
  source: 'trendyol-product'
  productId: TrendyolProductId
  product: TrendyolProduct | null
}

export interface TrendyolProductListResponse extends Page<TrendyolProduct> {
  source: 'trendyol-product-list'
}

export interface TrendyolInventoryResponse {
  source: 'trendyol-inventory'
  items: TrendyolInventoryItem[]
  total: number
}

export function isTrendyolProductId(value: unknown): value is TrendyolProductId {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function isTrendyolStockCode(value: unknown): value is TrendyolStockCode {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value === value.trim()
}

export function isTrendyolBarcode(value: unknown): value is TrendyolBarcode {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value === value.trim()
}

function isNullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isNonNegativeNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

function isAttributeCombination(value: unknown): value is TrendyolAttributeCombination {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const combo = value as TrendyolAttributeCombination
  return typeof combo.attributeId === 'number' && Number.isSafeInteger(combo.attributeId) &&
    combo.attributeId > 0 &&
    typeof combo.attributeValueId === 'number' && Number.isSafeInteger(combo.attributeValueId) &&
    combo.attributeValueId > 0 &&
    isNullableText(combo.attributeValue)
}

function isProductOption(value: unknown): value is TrendyolProductOption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const option = value as TrendyolProductOption
  return typeof option.id === 'number' && Number.isSafeInteger(option.id) && option.id > 0 &&
    isNullableText(option.barcode) && isNullableText(option.stockCode) &&
    isNonNegativeNumber(option.price) && isNonNegativeNumber(option.discountedPrice) &&
    isNonNegativeNumber(option.quantity) &&
    (option.attributeCombination === null ||
      Array.isArray(option.attributeCombination) &&
      option.attributeCombination.every(isAttributeCombination))
}

function isTrendyolProduct(value: unknown): value is TrendyolProduct {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const product = value as TrendyolProduct
  return typeof product.id === 'number' && Number.isSafeInteger(product.id) && product.id > 0 &&
    (product.productMainId === null ||
      typeof product.productMainId === 'number' && Number.isSafeInteger(product.productMainId) &&
      product.productMainId > 0) &&
    isNullableText(product.title) && isNullableText(product.description) &&
    isNonNegativeNumber(product.quantity) && isNonNegativeNumber(product.price) &&
    isNonNegativeNumber(product.discountedPrice) && isNullableText(product.currency) &&
    isNullableText(product.stockCode) && isNullableText(product.barcode) &&
    (product.categoryId === null ||
      typeof product.categoryId === 'number' && Number.isSafeInteger(product.categoryId) &&
      product.categoryId > 0) &&
    isNullableText(product.brand) && isNullableText(product.status) &&
    (product.listingId === null ||
      typeof product.listingId === 'number' && Number.isSafeInteger(product.listingId) &&
      product.listingId > 0) &&
    isNullableText(product.createdDate) && isNullableText(product.updatedDate) &&
    (product.images === null ||
      Array.isArray(product.images) && product.images.every(item => typeof item === 'string')) &&
    (product.optionList === null ||
      Array.isArray(product.optionList) && product.optionList.every(isProductOption))
}

export function isTrendyolInventoryItem(value: unknown): value is TrendyolInventoryItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as TrendyolInventoryItem
  return typeof item.productId === 'number' && Number.isSafeInteger(item.productId) && item.productId > 0 &&
    (item.productMainId === null ||
      typeof item.productMainId === 'number' && Number.isSafeInteger(item.productMainId) &&
      item.productMainId > 0) &&
    isNullableText(item.stockCode) && isNullableText(item.barcode) &&
    isNonNegativeNumber(item.quantity) && isNonNegativeNumber(item.price) &&
    isNonNegativeNumber(item.discountedPrice)
}

export function isTrendyolProductResponse(value: unknown): value is TrendyolProductResponse {
  if (!value || typeof value !== 'object') return false
  const response = value as TrendyolProductResponse
  return response.source === 'trendyol-product' &&
    isTrendyolProductId(response.productId) &&
    (response.product === null || isTrendyolProduct(response.product))
}

export function isTrendyolProductListResponse(value: unknown): value is TrendyolProductListResponse {
  if (!value || typeof value !== 'object') return false
  const response = value as TrendyolProductListResponse
  return response.source === 'trendyol-product-list' && isPage(response) &&
    response.items.every(isTrendyolProduct)
}

export function isTrendyolInventoryResponse(value: unknown): value is TrendyolInventoryResponse {
  if (!value || typeof value !== 'object') return false
  const response = value as TrendyolInventoryResponse
  return response.source === 'trendyol-inventory' &&
    Number.isSafeInteger(response.total) && (response.total as number) >= 0 &&
    Array.isArray(response.items) && response.items.every(isTrendyolInventoryItem)
}
