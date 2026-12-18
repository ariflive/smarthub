import { maximumPageLimit, type Page } from '../shared/pagination'

export async function readPages<T>(
  load: (params: URLSearchParams, signal: AbortSignal) => Promise<Page<T>>, signal: AbortSignal,
) {
  const items: T[] = []
  while (true) {
    const offset = items.length
    const page = await load(new URLSearchParams({ limit: String(maximumPageLimit), offset: String(offset) }), signal)
    if (page.offset !== offset) throw new Error('Cached results returned an unexpected offset')
    items.push(...page.items)
    if (items.length >= page.total) return items
    if (items.length === offset) throw new Error('Cached results ended before the reported total')
  }
}
