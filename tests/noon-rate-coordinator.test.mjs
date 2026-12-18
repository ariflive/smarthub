import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'

function repositories() {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-noon-quota-test-'))
  process.env.SMARTHUB_DATA_DIR = directory
  return [openCatalogRepository(), openCatalogRepository()]
}

test('applies warehouse burst and rate limits below the documented quota', async () => {
  const [repository] = repositories()
  let now = 1000
  const waits = []
  const coordinator = repository.noonRequests('quota-project', async milliseconds => {
    waits.push(milliseconds)
    now += milliseconds
  }, () => now)
  try {
    const times = []
    for (let index = 0; index < 13; index++) {
      await coordinator.request('warehouse', async () => { times.push(now); return true })
    }
    assert.equal(times.length, 13)
    assert.equal(times[11], 1000)
    assert.ok(times[12] - times[11] >= 2500)
    assert.deepEqual(waits, [2500])
  } finally {
    repository.close()
  }
})

test('shares Retry-After cooldown across connections and endpoint types', async () => {
  const [first, second] = repositories()
  let now = 5000
  const pause = async milliseconds => { now += milliseconds }
  const one = first.noonRequests('shared-project', pause, () => now)
  const two = second.noonRequests('shared-project', pause, () => now)
  try {
    const throttled = await one.request('pricing', async () =>
      new Response(null, { status: 429, headers: { 'Retry-After': '3' } }), { retrySafe: false })
    assert.equal(throttled.status, 429)
    let calledAt = 0
    await two.request('stock', async () => { calledAt = now; return new Response(null) }, { retrySafe: false })
    assert.ok(calledAt >= 8000)
  } finally {
    first.close()
    second.close()
  }
})

test('serializes concurrent app connections through a shared request lease', async () => {
  const [first, second] = repositories()
  const pauseWaiters = []
  const pause = () => new Promise(resolve => pauseWaiters.push(resolve))
  const one = first.noonRequests('concurrency-project', pause, () => 10_000)
  const two = second.noonRequests('concurrency-project', pause, () => 10_000)
  let finishFirst
  const firstCall = one.request('offer', () => new Promise(resolve => { finishFirst = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  let secondStarted = false
  const secondCall = two.request('pricing', async () => { secondStarted = true; return true })
  await new Promise(resolve => setImmediate(resolve))
  try {
    assert.equal(secondStarted, false)
    finishFirst(true)
    await firstCall
    pauseWaiters.shift()?.()
    await secondCall
    assert.equal(secondStarted, true)
  } finally {
    first.close()
    second.close()
  }
})

test('retries transient fixture responses a bounded number of times with backoff', async () => {
  const [repository] = repositories()
  let now = 20_000
  let attempts = 0
  const coordinator = repository.noonRequests('retry-project', async milliseconds => { now += milliseconds }, () => now)
  try {
    const response = await coordinator.request('offer', async () => {
      attempts++
      return new Response(null, { status: attempts < 3 ? 503 : 200 })
    })
    assert.equal(response.status, 200)
    assert.equal(attempts, 3)
    assert.equal(now, 20_750)
  } finally {
    repository.close()
  }
})
