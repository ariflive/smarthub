import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

export interface TrendyolCredentials {
  sellerId: string
  apiKey: string
  apiSecret: string
  environment: 'stage' | 'production'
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

export async function loadTrendyolCredentials(): Promise<TrendyolCredentials> {
  const directory = process.env.LOCALAPPDATA
  if (!directory || !isAbsolute(directory)) throw new Error('LocalAppData is unavailable')
  const encrypted = await readFile(join(directory, 'SmartHub', 'trendyol-credentials.dpapi'), 'utf8')
  const child = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', decrypt],
    { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 })
  child.child.stdin?.on('error', () => {})
  child.child.stdin?.end(encrypted)
  const { stdout } = await child
  return parseTrendyolCredentials(stdout)
}

export async function loadTrendyolTestCredentials(): Promise<TrendyolCredentials> {
  const path = process.env.TRENDYOL_CREDENTIALS_FILE
  if (!path?.trim()) throw new Error('Set TRENDYOL_CREDENTIALS_FILE to your Trendyol credentials JSON path.')
  const contents = await readFile(path, 'utf8').catch(() => {
    throw new Error('Cannot read the file specified by TRENDYOL_CREDENTIALS_FILE.')
  })
  return parseTrendyolCredentials(contents)
}

export function parseTrendyolCredentials(contents: string): TrendyolCredentials {
  let data: unknown
  try {
    data = JSON.parse(contents.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('The Trendyol credentials file is not valid JSON.')
  }
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid Trendyol seller credentials')
  }
  const row = data as Record<string, unknown>
  if (!('seller_id' in row) || typeof row.seller_id !== 'string' || !row.seller_id.trim()) {
    throw new Error('Invalid Trendyol seller credentials: seller_id is required.')
  }
  if (!('api_key' in row) || typeof row.api_key !== 'string' || !row.api_key.trim()) {
    throw new Error('Invalid Trendyol seller credentials: api_key is required.')
  }
  if (!('api_secret' in row) || typeof row.api_secret !== 'string' || !row.api_secret.trim()) {
    throw new Error('Invalid Trendyol seller credentials: api_secret is required.')
  }
  if (!('environment' in row) ||
    (row.environment !== 'stage' && row.environment !== 'production')) {
    throw new Error('Invalid Trendyol seller credentials: environment must be "stage" or "production".')
  }
  return {
    sellerId: row.seller_id,
    apiKey: row.api_key,
    apiSecret: row.api_secret,
    environment: row.environment,
  }
}
