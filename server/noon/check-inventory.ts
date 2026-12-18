import { openCatalogRepository } from '../catalog-repository.js'
import { NoonError, openNoonProductSession } from './client.js'
import { loadNoonTestCredentials } from './credentials.js'
import { NoonInventoryError, retrieveNoonInventory } from './inventory.js'

const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))

async function main() {
  const credentials = await loadNoonTestCredentials().catch(() => {
    throw new NoonInventoryError('Set NOON_CREDENTIALS_FILE to a readable Noon service-account JSON file.')
  })
  const repository = openCatalogRepository()
  try {
    const summary = await retrieveNoonInventory(repository, credentials.projectCode,
      () => openNoonProductSession(credentials, repository.noonRequests(credentials.projectCode)), pause)
    console.log(JSON.stringify(summary))
    if (summary.failed || summary.ambiguous) process.exitCode = 1
  } finally {
    repository.close()
  }
}

main().catch(error => {
  let message = 'Noon inventory lookup failed. Check the connection and local database.'
  if (error instanceof NoonError || error instanceof NoonInventoryError) message = error.message
  else if (error instanceof Error && error.name === 'TimeoutError') message = 'Noon inventory lookup timed out.'
  else if (error instanceof SyntaxError) message = 'Noon returned invalid JSON.'
  console.error(message)
  process.exitCode = 1
})
