import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

export interface AmazonCredentials {
  clientId: string
  clientSecret: string
  refreshToken: string
  sellerId?: string
  projectCode?: string
}

const decrypt = `
$ErrorActionPreference = 'Stop'
$encrypted = [Console]::In.ReadToEnd().Trim()
$secret = ConvertTo-SecureString -String $encrypted
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
`

export async function loadAmazonCredentials(): Promise<AmazonCredentials> {
  const directory = process.env.LOCALAPPDATA
  if (!directory || !isAbsolute(directory)) throw new Error('LocalAppData is unavailable')
  let encrypted: string
  try {
    encrypted = await readFile(join(directory, 'SmartHub', 'amazon-credentials.dpapi'), 'utf8')
  } catch {
    throw new Error('Amazon credentials are not configured for this Windows account.')
  }
  try {
    const child = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', decrypt],
      { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 })
    child.child.stdin?.on('error', () => {})
    child.child.stdin?.end(encrypted)
    const { stdout } = await child
    return parseAmazonCredentials(JSON.parse(stdout.replace(/^\uFEFF/, '')))
  } catch {
    throw new Error('Amazon credentials are unreadable or invalid.')
  }
}

export function parseAmazonCredentials(value: unknown): AmazonCredentials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Amazon credentials')
  }
  const data = value as Record<string, unknown>
  if (typeof data.client_id !== 'string' || !data.client_id.trim() ||
    typeof data.client_secret !== 'string' || !data.client_secret.trim() ||
    typeof data.refresh_token !== 'string' || !data.refresh_token.trim()) {
    throw new Error('Invalid Amazon credentials')
  }
  if ((data.seller_id !== undefined &&
      (typeof data.seller_id !== 'string' || !data.seller_id.trim())) ||
    (data.project_code !== undefined &&
      (typeof data.project_code !== 'string' || !data.project_code.trim()))) {
    throw new Error('Invalid Amazon credentials')
  }
  return {
    clientId: data.client_id,
    clientSecret: data.client_secret,
    refreshToken: data.refresh_token,
    ...(typeof data.seller_id === 'string' ? { sellerId: data.seller_id } : {}),
    ...(typeof data.project_code === 'string' ? { projectCode: data.project_code } : {}),
  }
}

/** Stable non-secret scope key for coordinating this seller/application quota in SQLite. */
export function amazonRateScopeId(credentials: AmazonCredentials): string {
  return createHash('sha256').update(credentials.clientId).update('\0').update(credentials.refreshToken).digest('hex')
}

/** Stable non-secret scope key for Sandbox quota coordination (isolated from Production). */
export function amazonSandboxRateScopeId(credentials: AmazonCredentials): string {
  return createHash('sha256').update('sandbox').update('\0').update(credentials.clientId).update('\0').update(credentials.refreshToken).digest('hex')
}

export async function loadAmazonSandboxCredentials(): Promise<AmazonCredentials> {
  const directory = process.env.LOCALAPPDATA
  if (!directory || !isAbsolute(directory)) throw new Error('LocalAppData is unavailable')
  let encrypted: string
  try {
    encrypted = await readFile(join(directory, 'SmartHub', 'amazon-sandbox-credentials.dpapi'), 'utf8')
  } catch {
    throw new Error('Amazon Sandbox credentials are not configured for this Windows account.')
  }
  try {
    const child = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', decrypt],
      { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 })
    child.child.stdin?.on('error', () => {})
    child.child.stdin?.end(encrypted)
    const { stdout } = await child
    return parseAmazonCredentials(JSON.parse(stdout.replace(/^\uFEFF/, '')))
  } catch {
    throw new Error('Amazon Sandbox credentials are unreadable or invalid.')
  }
}
