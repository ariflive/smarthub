import type { AmazonInventorySnapshot } from '../shared/amazon'
import { loadAmazonInventory, loadAmazonListings } from '../shared/amazon-client'
import { summarizeAmazonStock } from '../shared/store-dashboard'
import { readPages } from './read-pages'

export async function loadAmazonCardStock(signal: AbortSignal) {
  const [listings, inventory] = await Promise.all([
    readPages(loadAmazonListings, signal), readPages(loadAmazonInventory, signal),
  ])
  const byListing = new Map<string, AmazonInventorySnapshot[]>()
  for (const row of inventory) {
    const key = JSON.stringify([row.projectCode, row.sellerSku])
    const snapshots = byListing.get(key) ?? []
    snapshots.push(row)
    byListing.set(key, snapshots)
  }
  return new Map(listings.map(listing => [listing.id,
    summarizeAmazonStock(byListing.get(JSON.stringify([listing.projectCode, listing.sellerSku])) ?? [])]))
}
