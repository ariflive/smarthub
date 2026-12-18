export const defaultPageLimit = 25
export const maximumPageLimit = 100

export interface Page<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

export function isPage(value: unknown): value is Page<unknown> {
  if (!value || typeof value !== 'object') return false
  const page = value as Partial<Page<unknown>>
  return Array.isArray(page.items) && Number.isSafeInteger(page.total) && (page.total as number) >= 0 &&
    Number.isSafeInteger(page.limit) && (page.limit as number) >= 1 &&
    (page.limit as number) <= maximumPageLimit && Number.isSafeInteger(page.offset) &&
    (page.offset as number) >= 0
}
