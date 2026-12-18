import { useState, type FormEvent } from 'react'
import { isPartnerSku, type NoonOffer } from '../shared/noon'
import { formatDubaiDateTime } from '../shared/display-time'

type Lookup = { state: 'idle' | 'loading' } |
  { state: 'error'; message: string } |
  { state: 'ready'; offer: NoonOffer }

export function NoonOfferLookup() {
  const [sku, setSku] = useState('')
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' })
  const pending = lookup.state === 'loading'

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || !isPartnerSku(sku.trim())) return
    setLookup({ state: 'loading' })
    try {
      const response = await fetch('/api/noon/offer-lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partnerSku: sku.trim() }),
        signal: AbortSignal.timeout(18000),
      })
      const data: unknown = await response.json()
      if (!response.ok) {
        if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
          throw new Error(data.error)
        }
        throw new Error('Noon lookup failed. Try again.')
      }
      if (!isOffer(data)) throw new Error('Unexpected response from the local API.')
      setLookup({ state: 'ready', offer: data })
    } catch (error) {
      const message = error instanceof Error && error.name === 'Error' ? error.message :
        'Could not reach the local API. Try again.'
      setLookup({ state: 'error', message })
    }
  }

  return (
    <section className="surface settings-panel" aria-labelledby="noon-offer-heading">
      <h2 id="noon-offer-heading">Noon UAE offer lookup</h2>
      <p>Look up a Partner SKU from Noon Seller Lab to see its live status and active net stock.</p>
      <form className="noon-lookup-form" onSubmit={submit}>
        <label htmlFor="noon-partner-sku">Partner SKU</label>
        <input id="noon-partner-sku" className="control" value={sku} required maxLength={200}
          disabled={pending} onChange={event => setSku(event.target.value)} />
        <button type="submit" className="control" disabled={pending || !isPartnerSku(sku.trim())}>Look up offer</button>
      </form>
      {pending && <p role="status">Checking Noon UAE…</p>}
      {lookup.state === 'error' && <p role="alert">{lookup.message}</p>}
      {lookup.state === 'ready' && (
        <div className="noon-result" role="status">
          <h3>{lookup.offer.title}</h3>
          <dl>
            <dt>Partner SKU</dt><dd>{lookup.offer.partnerSku}</dd>
            <dt>Noon SKU</dt><dd>{lookup.offer.noonSku}</dd>
            <dt>UAE offer code</dt><dd>{lookup.offer.offerCode}</dd>
            <dt>Active net stock</dt><dd>{lookup.offer.activeNetStock} units across the UAE offer</dd>
            <dt>Offer status</dt><dd>{lookup.offer.live ? 'Live' : 'Not live'}</dd>
            <dt>Checked at</dt><dd><time dateTime={lookup.offer.checkedAt}>{formatDubaiDateTime(lookup.offer.checkedAt)}</time></dd>
          </dl>
        </div>
      )}
    </section>
  )
}

function isOffer(data: unknown): data is NoonOffer {
  if (!data || typeof data !== 'object') return false
  const offer = data as Partial<NoonOffer>
  return typeof offer.partnerSku === 'string' && typeof offer.noonSku === 'string' &&
    typeof offer.title === 'string' && typeof offer.offerCode === 'string' &&
    typeof offer.activeNetStock === 'number' && Number.isSafeInteger(offer.activeNetStock) &&
    offer.activeNetStock >= 0 && typeof offer.live === 'boolean' &&
    typeof offer.checkedAt === 'string' && Number.isFinite(Date.parse(offer.checkedAt))
}
