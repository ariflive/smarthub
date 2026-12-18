import { setTimeout as wait } from 'node:timers/promises'
import { openCatalogRepository } from '../catalog-repository.js'
import { NoonError, openNoonProductSession } from './client.js'
import { loadNoonCredentials } from './credentials.js'
import { NoonInventoryError, retrieveNoonInventory } from './inventory.js'

async function main() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== '--all')) {
    throw new NoonInventoryError('Run without arguments to check five listings, or use --all to check all confirmed listings.')
  }
  const credentials = await loadNoonCredentials().catch(() => {
    throw new NoonInventoryError('Could not load the protected Noon credentials. Run as the Windows user who provisioned them.')
  })
  const repository = openCatalogRepository()
  try {
    const result = await retrieveNoonInventory(repository, credentials.projectCode,
      () => openNoonProductSession(credentials, repository.noonRequests(credentials.projectCode),
        fetch, 15 * 60_000), wait, Date.now, { productionOnly: true, limit: args[0] === '--all' ? 2_147_483_647 : 5 })
    console.log(JSON.stringify(result, null, 2))
    if (result.failed || result.ambiguous || !result.confirmed) process.exitCode = 1
  } finally {
    repository.close()
  }
}

main().catch(error => {
  if (error instanceof NoonInventoryError || error instanceof NoonError) console.error(error.message)
  else if (error instanceof Error && error.name === 'TimeoutError') console.error('Noon stock retrieval timed out.')
  else console.error('Could not complete Production stock retrieval. Check the connection and local SmartHub database.')
  process.exitCode = 1
})
