import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { openCatalogRepository } from '../dist/server/server/catalog-repository.js'

const workerSource = `
  import { openCatalogRepository } from './dist/server/server/catalog-repository.js'
  const repository = openCatalogRepository()
  const project = process.env.COORDINATOR_PROJECT
  const coordinator = repository.noonRequests(project)
  const mode = process.env.COORDINATOR_MODE
  if (mode === 'hold') {
    await coordinator.request('offer', async () => {
      process.stdout.write('started\\n')
      await new Promise(() => {})
    }, { retrySafe: false })
  } else if (mode === 'once') {
    await coordinator.request('stock', async () => {
      process.stdout.write(JSON.stringify({ type: 'called', at: Date.now() }) + '\\n')
      return true
    }, { retrySafe: false })
    process.stdout.write('done\\n')
  } else if (mode === 'throttle') {
    await coordinator.request('offer', async () =>
      new Response(null, { status: 429, headers: { 'Retry-After': '2' } }), { retrySafe: false })
    process.stdout.write(JSON.stringify({ type: 'throttled', at: Date.now() }) + '\\n')
  } else if (mode === 'many') {
    const count = Number(process.env.COORDINATOR_COUNT)
    for (let index = 0; index < count; index++) {
      await coordinator.request('offer', async () => {
        process.stdout.write(JSON.stringify({ type: 'call', at: Date.now() }) + '\\n')
        return true
      }, { retrySafe: false })
    }
    process.stdout.write(JSON.stringify({ type: 'done', count }) + '\\n')
  }
  repository.close()
`

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'smarthub-noon-process-test-'))
  process.env.SMARTHUB_DATA_DIR = directory
  const repository = openCatalogRepository()
  repository.close()
  return directory
}

function startWorker(directory, project, mode, count) {
  const child = spawn(process.execPath, ['--experimental-sqlite', '--input-type=module', '-e', workerSource], {
    cwd: process.cwd(),
    env: { ...process.env, SMARTHUB_DATA_DIR: directory,
      COORDINATOR_PROJECT: project, COORDINATOR_MODE: mode, COORDINATOR_COUNT: String(count ?? 0) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.output = ''
  child.stdout.on('data', chunk => { child.output += chunk })
  child.stderr.on('data', chunk => { child.output += chunk })
  return child
}

async function waitForOutput(child, text, timeoutMs = 5000) {
  const startedAt = Date.now()
  while (!child.output.includes(text)) {
    if (child.exitCode !== null) throw new Error(`Worker exited before ${text}: ${child.output}`)
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out waiting for ${text}: ${child.output}`)
    await delay(10)
  }
}

function exitOf(child) {
  if (child.exitCode !== null) return child.exitCode === 0 ? Promise.resolve() :
    Promise.reject(new Error(`Worker exited with code ${child.exitCode}: ${child.output}`))
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(
      new Error(`Worker ended with code=${code}, signal=${signal}: ${child.output}`)))
  })
}

function processExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise(resolve => child.once('exit', resolve))
}

test('separate processes share the in-flight lease and recover after its owner terminates', async () => {
  const directory = setup()
  const holder = startWorker(directory, 'process-lease', 'hold')
  await waitForOutput(holder, 'started')
  const second = startWorker(directory, 'process-lease', 'once')
  const secondExit = exitOf(second)
  const killedAt = Date.now()
  try {
    await delay(250)
    assert.equal(second.output.includes('"type":"called"'), false,
      'the second process must wait while the first process owns the lease')
    holder.kill()
    await processExit(holder)
    await waitForOutput(second, 'done', 25_000)
    await secondExit
    const called = JSON.parse(second.output.split(/\r?\n/).find(line => line.includes('"type":"called"')))
    assert.ok(called.at - killedAt >= 14_000,
      'an abandoned lease must remain exclusive until its 15-second expiry')
  } finally {
    if (holder.exitCode === null) holder.kill()
    if (second.exitCode === null) second.kill()
  }
})

test('separate processes share Retry-After cooldowns', async () => {
  const directory = setup()
  const first = startWorker(directory, 'process-cooldown', 'throttle')
  await waitForOutput(first, '"type":"throttled"')
  await exitOf(first)
  const throttledAt = JSON.parse(first.output.split(/\r?\n/).find(line => line.includes('"type":"throttled"'))).at
  const second = startWorker(directory, 'process-cooldown', 'once')
  await waitForOutput(second, 'done', 7000)
  await exitOf(second)
  const calledAt = JSON.parse(second.output.split(/\r?\n/).find(line => line.includes('"type":"called"'))).at
  assert.ok(calledAt - throttledAt >= 1900)
})

test('parallel processes preserve each quota reservation exactly once', async () => {
  const directory = setup()
  const project = 'process-quota'
  const firstCount = 40
  const secondCount = 40
  const first = startWorker(directory, project, 'many', firstCount)
  const second = startWorker(directory, project, 'many', secondCount)
  await Promise.all([waitForOutput(first, '"type":"done"'), waitForOutput(second, '"type":"done"')])
  await Promise.all([exitOf(first), exitOf(second)])

  const allOutput = first.output + second.output
  const timestamps = allOutput.split(/\r?\n/).filter(line => line.includes('"type":"call"'))
    .map(line => JSON.parse(line).at).sort((left, right) => left - right)
  assert.equal(timestamps.length, firstCount + secondCount)
  assert.equal((allOutput.match(/"type":"done"/g) ?? []).length, 2)

  const database = new DatabaseSync(join(directory, 'smarthub.sqlite'), { readOnly: true })
  try {
    const quota = database.prepare(`
      SELECT main_theoretical_arrival AS mainArrival,
        burst_theoretical_arrival AS burstArrival
      FROM noon_request_limits WHERE project_code = ? AND endpoint = 'offer'
    `).get(project)
    assert.ok(quota)
    let expectedArrival = 0
    for (const at of timestamps) expectedArrival = Math.max(at, expectedArrival) + 50
    assert.ok(Math.abs(quota.mainArrival - expectedArrival) <= 150,
      'the shared quota counter must account for every successful request once')
    assert.ok(Math.abs(quota.burstArrival - expectedArrival) <= 150,
      'the shared burst counter must account for every successful request once')
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    database.close()
  }
})
