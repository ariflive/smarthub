import { isInventorySnapshotsResponse, type InventorySnapshotsResponse } from './inventory.js'
import { isInventoryRunsResponse, type InventoryRunsResponse } from './inventory-runs.js'

type Request = (input: string, init?: RequestInit) => Promise<Response>

async function getJson(url: string, signal: AbortSignal, request: Request) {
  const response = await request(url, { signal })
  if (!response.ok) throw new Error('Inventory API request failed')
  return response.json() as Promise<unknown>
}

export async function loadInventorySnapshots(params: URLSearchParams, signal: AbortSignal,
  request: Request = fetch): Promise<InventorySnapshotsResponse> {
  const data = await getJson(`/api/inventory?${params}`, signal, request)
  if (!isInventorySnapshotsResponse(data)) throw new Error('Invalid cached inventory')
  return data
}

export async function loadInventoryRuns(params: URLSearchParams, signal: AbortSignal,
  request: Request = fetch): Promise<InventoryRunsResponse> {
  const data = await getJson(`/api/inventory-runs?${params}`, signal, request)
  if (!isInventoryRunsResponse(data)) throw new Error('Invalid inventory run history')
  return data
}
