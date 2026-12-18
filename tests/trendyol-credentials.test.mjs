import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const parseTrendyolCredentials = (await import('../dist/server/server/trendyol/credentials.js')).parseTrendyolCredentials

const validStage = {
  seller_id: 'stage-seller-123',
  api_key: 'stage-api-key-abc',
  api_secret: 'stage-api-secret-xyz',
  environment: 'stage',
}
const validProduction = {
  seller_id: 'prod-seller-456',
  api_key: 'prod-api-key-def',
  api_secret: 'prod-api-secret-uvw',
  environment: 'production',
}

test('parseTrendyolCredentials accepts valid Stage credentials', () => {
  const creds = parseTrendyolCredentials(JSON.stringify(validStage))
  assert.equal(creds.sellerId, 'stage-seller-123')
  assert.equal(creds.apiKey, 'stage-api-key-abc')
  assert.equal(creds.apiSecret, 'stage-api-secret-xyz')
  assert.equal(creds.environment, 'stage')
})

test('parseTrendyolCredentials accepts valid Production credentials', () => {
  const creds = parseTrendyolCredentials(JSON.stringify(validProduction))
  assert.equal(creds.sellerId, 'prod-seller-456')
  assert.equal(creds.apiKey, 'prod-api-key-def')
  assert.equal(creds.apiSecret, 'prod-api-secret-uvw')
  assert.equal(creds.environment, 'production')
})

test('parseTrendyolCredentials rejects missing seller_id', () => {
  assert.throws(() => parseTrendyolCredentials(JSON.stringify({ ...validStage, seller_id: undefined })), /seller_id is required/)
})

test('parseTrendyolCredentials rejects empty seller_id', () => {
  assert.throws(() => parseTrendyolCredentials(JSON.stringify({ ...validStage, seller_id: '  ' })), /seller_id is required/)
})

test('parseTrendyolCredentials rejects missing api_key', () => {
  assert.throws(() => parseTrendyolCredentials(JSON.stringify({ ...validStage, api_key: undefined })), /api_key is required/)
})

test('parseTrendyolCredentials rejects empty api_secret', () => {
  assert.throws(() => parseTrendyolCredentials(JSON.stringify({ ...validStage, api_secret: '' })), /api_secret is required/)
})

test('parseTrendyolCredentials rejects invalid environment', () => {
  assert.throws(() => parseTrendyolCredentials(JSON.stringify({ ...validStage, environment: 'sandbox' })), /environment must be "stage" or "production"/)
})

test('parseTrendyolCredentials rejects missing environment', () => {
  assert.throws(() => parseTrendyolCredentials(JSON.stringify({ ...validStage, environment: undefined })), /environment must be "stage" or "production"/)
})

test('parseTrendyolCredentials rejects malformed JSON', () => {
  assert.throws(() => parseTrendyolCredentials('{not json'), /not valid JSON/)
})

test('parseTrendyolCredentials errors never expose secret values', () => {
  let errorMessage = ''
  try {
    parseTrendyolCredentials(JSON.stringify({ ...validStage, api_secret: '' }))
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error)
  }
  assert.notEqual(errorMessage, '')
  assert.ok(!errorMessage.includes('stage-api-secret-xyz'), 'secret must not appear in error message')
  assert.ok(!errorMessage.includes('stage-api-key-abc'), 'api key must not appear in error message')
  assert.ok(!errorMessage.includes('stage-seller-123'), 'seller id must not appear in error message')
})

test('loadTrendyolCredentials fails when credential file is missing', async () => {
  const { loadTrendyolCredentials } = await import('../dist/server/server/trendyol/credentials.js')
  const originalLocalAppData = process.env.LOCALAPPDATA
  const emptyDir = mkdtempSync(join(tmpdir(), 'smarthub-trendyol-missing-'))
  process.env.LOCALAPPDATA = emptyDir
  try {
    await assert.rejects(
      loadTrendyolCredentials(),
      /trendyol-credentials.dpapi/
    )
  } finally {
    process.env.LOCALAPPDATA = originalLocalAppData
  }
})
