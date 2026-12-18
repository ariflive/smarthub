import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { NoonCountry } from '../../shared/noon.js'
import { noonKsaProject } from './scope.js'

export interface NoonCredentials {
  keyId: string
  projectCode: string
  privateKey: string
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

function protectedCredentialsPath(country: NoonCountry) {
  const directory = process.env.LOCALAPPDATA
  if (!directory || !isAbsolute(directory)) throw new Error('LocalAppData is unavailable')
  const filename = country === 'sa' ? 'noon-ksa-credentials.dpapi' : 'noon-credentials.dpapi'
  return join(directory, 'SmartHub', filename)
}

export function authorizedKsaWarehouses() {
  const configured = process.env.SMARTHUB_NOON_KSA_AUTHORIZED_WAREHOUSES?.trim()
  if (!configured || !hasProtectedKsaCredentials()) return undefined
  const codes = configured.split(',').map(code => code.trim())
  if (codes.some(code => !code || code.length > 256 || /\s|[\x00-\x1f\x7f]/.test(code))) return undefined
  return new Set(codes)
}

export function hasProtectedKsaCredentials() {
  const directory = process.env.LOCALAPPDATA
  return !!directory && isAbsolute(directory) && existsSync(protectedCredentialsPath(ksaCredentialCountry()))
}

function ksaCredentialCountry(): NoonCountry {
  return process.env.SMARTHUB_NOON_KSA_REUSE_CREDENTIALS === 'true' ? 'ae' : 'sa'
}

export async function loadNoonCredentials(country: NoonCountry = 'ae'): Promise<NoonCredentials> {
  const sourceCountry = country === 'sa' ? ksaCredentialCountry() : country
  const encrypted = await readFile(protectedCredentialsPath(sourceCountry), 'utf8')
  const child = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', decrypt],
    { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 })
  child.child.stdin?.on('error', () => {})
  child.child.stdin?.end(encrypted)
  const { stdout } = await child
  const credentials = parseCredentials(stdout)
  if (country === 'sa' && (!noonKsaProject() || credentials.projectCode !== noonKsaProject())) {
    throw new Error('Invalid Noon service account credentials')
  }
  return credentials
}

export async function loadNoonTestCredentials(): Promise<NoonCredentials> {
  const path = process.env.NOON_CREDENTIALS_FILE
  if (!path?.trim()) throw new Error('Set NOON_CREDENTIALS_FILE to your Noon credentials JSON path.')
  const contents = await readFile(path, 'utf8').catch(() => {
    throw new Error('Cannot read the file specified by NOON_CREDENTIALS_FILE.')
  })
  return parseCredentials(contents)
}

function parseCredentials(contents: string): NoonCredentials {
  let data: unknown
  try {
    data = JSON.parse(contents.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('The Noon credentials file is not valid JSON.')
  }
  if (!data || typeof data !== 'object' ||
    !('key_id' in data) || typeof data.key_id !== 'string' || !data.key_id.trim() ||
    !('project_code' in data) || typeof data.project_code !== 'string' || !data.project_code.trim() ||
    !('private_key' in data) || typeof data.private_key !== 'string' || !data.private_key.trim()) {
    throw new Error('Invalid Noon service account credentials')
  }
  return { keyId: data.key_id, projectCode: data.project_code, privateKey: data.private_key }
}
