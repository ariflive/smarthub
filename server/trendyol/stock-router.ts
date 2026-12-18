import express from 'express'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isTrendyolStockUpdate } from '../../shared/stock-update.js'
import { loadTrendyolCredentials } from './credentials.js'
import { withTrendyolProductReads } from './production-check.js'
import { stockClient } from './stock-client.js'
import type { openTrendyolStockStore } from './stock-store.js'

export function trendyolStockRouter(store: ReturnType<typeof openTrendyolStockStore>, origins: readonly string[],
  credentials = loadTrendyolCredentials, request: typeof fetch = fetch, pause = wait, base = process.env.LOCALAPPDATA) {
  const router = express.Router()
  router.post('/stock', express.json({ limit: '4kb' }), async (req, res) => {
    const site = req.get('sec-fetch-site')
    if (!origins.includes(req.get('origin') ?? '') || (site && site !== 'same-origin') ||
        !req.is('application/json')) return res.sendStatus(403)
    const data: unknown = req.body
    if (!isTrendyolStockUpdate(data, store.maximum)) return res.sendStatus(400)
    if (!base || !isAbsolute(base)) return res.status(503).json({ state: 'failed' })
    const previous = store.reserve(data)
    if (previous === undefined) return res.status(409).json({ state: 'blocked' })
    try {
      const auth = await credentials()
      if (auth.sellerId !== store.sellerId) throw new Error('Configured seller changed.')
      const signal = AbortSignal.timeout(42_000)
      const state = await withTrendyolProductReads(auth, join(base, 'SmartHub'), async extend => {
        const client = stockClient(auth, data, extend, (url, options) => request(url, {
          ...options, signal: AbortSignal.any([signal, options?.signal ?? signal]),
        }), pause)
        const before = await client.read()
        if (before.quantity !== previous || res.destroyed) throw new Error('Refresh required')
        signal.throwIfAborted()
        store.submitted(data, previous)
        const batchId = await client.submit()
        store.accepted(data.id, batchId)
        if (!await client.verify(batchId)) {
          store.rejected(data.id)
          return 'failed'
        }
        const verified = await client.readBack()
        store.confirm(data, verified)
        return 'confirmed'
      }, 'stock')
      return res.json(state === 'confirmed' ? { state, quantity: data.quantity } : { state })
    } catch {
      const state = store.interrupt(data.id)
      if (state === 'confirmed') return res.json({ state, quantity: data.quantity })
      return res.status(502).json({ state })
    }
  })
  return router
}
