import { useState } from 'react'
import type { AmazonStatusResponse } from '../shared/amazon-client'

type AmazonStatusCardProps = {
  status: AmazonStatusResponse | null
  onCheckConnection: () => void
}

export function AmazonStatusCard({ status, onCheckConnection }: AmazonStatusCardProps) {
  const [checked, setChecked] = useState<boolean | null>(null)

  const configured = status !== null
  const marketplace = configured ? status.marketplace : null
  const isSandbox = marketplace === 'Amazon Sandbox'
  const liveReadsEnabled = configured ? status.liveReadsEnabled : false
  const sandboxReadsEnabled = configured && status.sandboxReadsEnabled === true

  const connectionLabel = checked === null ? 'Not checked' :
    checked ? 'API reachable' : 'API unreachable'

  return (
    <section className="surface settings-panel" aria-labelledby="amazon-status-heading">
      <h2 id="amazon-status-heading">Amazon UAE status</h2>
      <p>Read-only status of the Amazon SP-API connection and read settings.</p>
      <dl className="status-list">
        <dt>Marketplace</dt>
        <dd>{configured ? (isSandbox ? 'Amazon Sandbox' : 'Amazon UAE') : 'Not configured'}</dd>
        <dt>Production live reads</dt>
        <dd>
          {configured ? (liveReadsEnabled ? 'Enabled' : 'Disabled') : 'Not configured'}
        </dd>
        <dt>Sandbox reads</dt>
        <dd>
          {configured ? (sandboxReadsEnabled ? 'Enabled' : 'Disabled') : 'Not configured'}
        </dd>
        <dt>API connectivity</dt>
        <dd>{connectionLabel}</dd>
      </dl>
      <button className="control" type="button" onClick={() => { setChecked(null); onCheckConnection() }}>
        Check connection
      </button>
      {configured && (
        <p className="hint" role="status">
          {isSandbox
            ? 'Amazon Sandbox mode — showing synthetic test data, not real seller inventory.'
            : 'Amazon UAE Production mode — cached read-only data; live reads are ' +
              (liveReadsEnabled ? 'enabled' : 'disabled') + '.'}
        </p>
      )}
    </section>
  )
}
