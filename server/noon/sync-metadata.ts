import { openCatalogRepository } from '../catalog-repository.js'
import { openNoonProductSession } from './client.js'
import { loadNoonTestCredentials } from './credentials.js'
import { syncNoonMetadata } from './metadata-sync.js'

const credentials = await loadNoonTestCredentials().catch(() => null)
if (!credentials) {
  console.error('Set NOON_CREDENTIALS_FILE to a readable Noon service-account JSON file.')
  process.exitCode = 1
} else {
  try {
    const repository = openCatalogRepository()
    try {
      const summary = await syncNoonMetadata(repository, credentials.projectCode,
        () => openNoonProductSession(credentials, repository.noonRequests(credentials.projectCode)))
      console.log(JSON.stringify(summary))
      if (summary.failed || 'stopped' in summary) process.exitCode = 1
    } finally {
      repository.close()
    }
  } catch {
    console.error('Could not read or update the local SQLite catalog.')
    process.exitCode = 1
  }
}
