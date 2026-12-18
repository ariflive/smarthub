import assert from 'node:assert/strict'
import { test } from 'node:test'

test('parseAmazonCredentials validates sandbox credentials structure', async () => {
  const { parseAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')

  const valid = parseAmazonCredentials({
    client_id: 'sandbox-client-id',
    client_secret: 'sandbox-client-secret',
    refresh_token: 'sandbox-refresh-token',
    seller_id: 'sandbox-seller-id',
    project_code: 'sandbox-project'
  })
  assert.equal(valid.clientId, 'sandbox-client-id')
  assert.equal(valid.clientSecret, 'sandbox-client-secret')
  assert.equal(valid.refreshToken, 'sandbox-refresh-token')
  assert.equal(valid.sellerId, 'sandbox-seller-id')
  assert.equal(valid.projectCode, 'sandbox-project')

  assert.throws(() => parseAmazonCredentials({ client_id: '', client_secret: 'x', refresh_token: 'x' }), /Invalid Amazon credentials/)
  assert.throws(() => parseAmazonCredentials({ client_id: 'x', client_secret: '', refresh_token: 'x' }), /Invalid Amazon credentials/)
  assert.throws(() => parseAmazonCredentials({ client_id: 'x', client_secret: 'x', refresh_token: '' }), /Invalid Amazon credentials/)
  assert.throws(() => parseAmazonCredentials({ client_id: 'x', client_secret: 'x', refresh_token: 'x', seller_id: '' }), /Invalid Amazon credentials/)
  assert.throws(() => parseAmazonCredentials({ client_id: 'x', client_secret: 'x', refresh_token: 'x', project_code: '' }), /Invalid Amazon credentials/)
})

test('amazonSandboxRateScopeId derives separate scope from production', async () => {
  const { amazonRateScopeId, amazonSandboxRateScopeId, parseAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')

  const prodCreds = parseAmazonCredentials({
    client_id: 'same-client-id',
    client_secret: 'secret',
    refresh_token: 'same-refresh-token'
  })
  const sandboxCreds = parseAmazonCredentials({
    client_id: 'same-client-id',
    client_secret: 'secret',
    refresh_token: 'same-refresh-token'
  })

  const prodScope = amazonRateScopeId(prodCreds)
  const sandboxScope = amazonSandboxRateScopeId(sandboxCreds)

  assert.notEqual(prodScope, sandboxScope)
  assert.equal(sandboxScope.length, 64)
  assert.equal(prodScope.length, 64)
})

test('amazonSandboxRateScopeId is stable for same credentials', async () => {
  const { amazonSandboxRateScopeId, parseAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')

  const creds = parseAmazonCredentials({
    client_id: 'stable-client',
    client_secret: 'secret',
    refresh_token: 'stable-refresh'
  })

  assert.equal(amazonSandboxRateScopeId(creds), amazonSandboxRateScopeId(creds))
})

test('amazonSandboxRateScopeId differs for different credentials', async () => {
  const { amazonSandboxRateScopeId, parseAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')

  const creds1 = parseAmazonCredentials({
    client_id: 'client-1',
    client_secret: 'secret',
    refresh_token: 'refresh-1'
  })
  const creds2 = parseAmazonCredentials({
    client_id: 'client-2',
    client_secret: 'secret',
    refresh_token: 'refresh-2'
  })

  assert.notEqual(amazonSandboxRateScopeId(creds1), amazonSandboxRateScopeId(creds2))
})

test('loadAmazonSandboxCredentials and loadAmazonCredentials are independent functions', async () => {
  const { loadAmazonSandboxCredentials, loadAmazonCredentials } = await import('../dist/server/server/amazon/credentials.js')

  assert.notEqual(loadAmazonSandboxCredentials, loadAmazonCredentials)
  assert.equal(typeof loadAmazonSandboxCredentials, 'function')
  assert.equal(typeof loadAmazonCredentials, 'function')
})