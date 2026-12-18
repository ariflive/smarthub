import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Activity, AlertTriangle, Boxes, LayoutDashboard, Package, RefreshCw, Settings, Shield } from 'lucide-react'
import { NoonOfferLookup } from './noon-offer-lookup'
import { AmazonStatusCard } from './amazon-status'
import { CachedProducts } from './cached-products'
import { Inventory } from './inventory'
import { loadAmazonStatus } from '../shared/amazon-client'
import type { AmazonStatusResponse } from '../shared/amazon-client'
import './styles.css'

const navigation = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'products', label: 'Products', icon: Package },
  { id: 'inventory', label: 'Inventory', icon: Boxes },
  { id: 'sync', label: 'Sync Center', icon: RefreshCw },
  { id: 'settings', label: 'Settings', icon: Settings },
] as const

type EnvStatus = 'production' | 'sandbox' | 'unknown'

function App() {
  const [route, setRoute] = useState(() => location.hash)
  const [pageId, query] = route.slice(1).split('?')
  const page = navigation.find(({ id }) => id === pageId) ?? navigation[0]
  const storeId = page.id === 'products' ? new URLSearchParams(query).get('store') ?? '' : ''
  const [apiOnline, setApiOnline] = useState<boolean | null>(null)
  const [requestVersion, setRequestVersion] = useState(0)
  const [envStatus, setEnvStatus] = useState<EnvStatus>('unknown')
  const [amazonStatus, setAmazonStatus] = useState<AmazonStatusResponse | null>(null)

  useEffect(() => {
    const navigate = () => setRoute(location.hash)
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/health', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
      .then(response => {
        if (!controller.signal.aborted) setApiOnline(response.ok)
      })
      .catch(() => {
        if (!controller.signal.aborted) setApiOnline(false)
      })
    return () => controller.abort()
  }, [requestVersion])

  useEffect(() => {
    const controller = new AbortController()
    void loadAmazonStatus(AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]))
      .then(status => {
        if (!controller.signal.aborted) {
          setAmazonStatus(status)
          setEnvStatus(status.marketplace === 'Amazon Sandbox' ? 'sandbox' : 'production')
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setEnvStatus('unknown')
      })
    return () => controller.abort()
  }, [requestVersion])

  function reload() {
    setApiOnline(null)
    setEnvStatus('unknown')
    setAmazonStatus(null)
    setRequestVersion(version => version + 1)
  }

  const healthLabel = apiOnline === null ? 'Checking API' : apiOnline ? 'Local API online' : 'Local API offline'

  return (
    <div className="shell">
      <aside className="sidebar flex flex-col">
        <a className="brand" href="#dashboard">
          <span className="brand-mark" aria-hidden="true"><Boxes size={22} /></span>
          <span><strong>SmartHub</strong><small>Marketplace workspace</small></span>
        </a>
        <nav aria-label="Main navigation">
          {navigation.map(({ id, label, icon: Icon }) => (
            <a key={id} href={'#' + id} aria-current={page.id === id ? 'page' : undefined}>
              <Icon size={18} /> {label}
            </a>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className="local-icon"><Activity size={16} /></span>
          <span>Local workspace<small>On this computer</small></span>
          {envStatus === 'sandbox' && (
            <div className="env-badge sandbox" title="Running in Amazon SP-API Sandbox mode">
              <Shield size={12} aria-hidden="true" />
              <span>AMAZON SANDBOX</span>
            </div>
          )}
        </div>
      </aside>

      <div className="min-w-0">
        <header className="topbar flex items-center justify-between">
          <span>Workspace <span className="crumb">/</span> <strong>{page.label}</strong></span>
          <div className="topbar-right flex items-center gap-3">
            {envStatus === 'sandbox' && (
              <div className="env-indicator sandbox" role="status" aria-live="polite">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>AMAZON SANDBOX</span>
                <small>Synthetic data — not real inventory</small>
              </div>
            )}
            <span className="health"><i data-online={apiOnline === true} />{healthLabel}</span>
          </div>
        </header>
        <main>
          <div className="page-intro">
            <div>
              <h1>{page.label}</h1>
              <p>{{
                dashboard: 'An overview of your marketplace catalog and stock.',
                products: 'Browse cached marketplace listings by SKU.',
                inventory: 'Review saved Noon and Amazon stock snapshots.',
                sync: 'Review cached listing and Amazon synchronization history.',
                settings: 'Check your local API and Noon UAE connection.',
              }[page.id]}</p>
            </div>
            {page.id !== 'settings' && <span className="demo">Cached data</span>}
          </div>

          {page.id === 'settings' ? (
            <div className="settings-stack">
              <section className="surface settings-panel">
                <h2>Local API</h2>
                <p role="status">{healthLabel}</p>
                <button className="control" type="button" onClick={reload}>Check connection</button>
              </section>
              <NoonOfferLookup />
              <AmazonStatusCard status={amazonStatus} onCheckConnection={reload} />
            </div>
          ) : page.id === 'inventory' ? (
            <Inventory envStatus={envStatus} amazonStatus={amazonStatus} />
          ) : (
            <CachedProducts key={page.id} view={page.id} storeId={storeId} envStatus={envStatus} amazonStatus={amazonStatus} />
          )}
        </main>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
