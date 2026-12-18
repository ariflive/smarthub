import { CopyValueButton } from './copy-value-button'
import { useRef, useState } from 'react'
import { validQuantity, type StockTarget, type StockUpdate, type TrendyolStockUpdate } from '../shared/stock-update'

interface WriteProps {
  target?: StockTarget
  maximum?: number
  onUpdated?: (message: string) => void
}

function StockControls({ target, maximum, onUpdated, current }: WriteProps & { current: number | null }) {
  const [input, setInput] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const locked = useRef(false)
  const manual = /^\d+$/.test(input) ? Number(input) : NaN
  const disabled = !target || maximum === undefined || busy
  async function submit(quantity: number) {
    if (locked.current || !target || maximum === undefined || !validQuantity(quantity, maximum)) return
    const trendyol = target.marketplace === 'Trendyol UAE'
    const description = trendyol
      ? `Trendyol UAE / barcode ${target.barcode} / variant ${target.listingId}`
      : [target.marketplace, target.sku, target.warehouse].join(' / ')
    if (!navigator.onLine) return setMessage('Connect to the internet before updating.')
    if (!window.confirm(`Set stock for ${description} to ${quantity} units?`)) return
    locked.current = true
    setBusy(true)
    setMessage('Updating and verifying stock...')
    const body: StockUpdate | TrendyolStockUpdate = { ...target, quantity, id: crypto.randomUUID(), confirmed: true }
    try {
      const response = await fetch(trendyol ? '/api/trendyol/stock' : '/api/noon/stock', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      })
      const result: unknown = await response.json()
      const state = result && typeof result === 'object' && 'state' in result ? result.state : null
      if (response.ok && state === 'confirmed' && result && typeof result === 'object' &&
          'quantity' in result && result.quantity === quantity) {
        setMessage('Stock confirmed.')
        onUpdated?.(`Stock confirmed for ${description} at ${quantity} units.`)
        return
      }
      if (state === 'failed') {
        setMessage(trendyol
          ? 'Update failed. Wait for the cooldown, refresh stock and check seller permissions.'
          : 'Update failed. Refresh stock and check permissions.')
        locked.current = false
        setBusy(false)
        return
      }
      if (state === 'blocked') return setMessage('Stale or pending update. Check stock before retrying.')
    } catch { /* A lost response does not rule out a successful write. */ }
    setMessage(trendyol ? 'Stock unverified. Check the Trendyol seller panel before retrying.' :
      'Stock unverified. Previous quantity retained. Check Seller Lab before retrying.')
  }
  return <span className="stock-presets" role="group" aria-label="Update stock">
    <button type="button" data-primary disabled={disabled || maximum < 10}
      aria-label="Set stock to 10 units" onClick={() => void submit(10)}>10</button>
    <input type="text" inputMode="numeric" aria-label="New stock quantity" placeholder="Qty"
      disabled={disabled} value={input} onChange={event => setInput(event.target.value)} />
    <button type="button" disabled={disabled || !validQuantity(manual, maximum) || (target?.marketplace === 'Trendyol UAE' && manual === current)}
      onClick={() => void submit(manual)}>Update</button>
    <small role="status">{message || (!target ? 'Writes disabled' :
      input && !validQuantity(manual, maximum ?? -1) ? `Enter a whole number from 0 to ${maximum}.` : '')}</small>
  </span>
}

export function StockQuantity({ quantity, label, confirmedOnly = false, showControls = false, ...writes }: WriteProps & {
  quantity: number | null
  label: string
  confirmedOnly?: boolean
  showControls?: boolean
}) {
  const state = quantity === null ? 'unknown' : quantity === 0 ? 'empty' : quantity <= 3 ? 'low' : 'available'
  const text = quantity === null ? 'Unavailable' : quantity === 0 ? '0 · Out of stock' :
    quantity <= 3 ? `${quantity} · Low stock` : `${quantity.toLocaleString()} ${confirmedOnly ? 'confirmed' : 'available'}`

  return <>
    <span className="product-stock-value" data-stock={state}>{text}</span>
    {quantity !== null && <CopyValueButton value={String(quantity)} label={label} />}
    {showControls && (state === 'empty' || state === 'low') &&
      <StockControls {...writes} current={quantity} />}
  </>
}
