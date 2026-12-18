import { NoonError, verifyNoonAuthentication } from './client.js'
import { loadNoonTestCredentials } from './credentials.js'
import { openCatalogRepository } from '../catalog-repository.js'

try {
  const credentials = await loadNoonTestCredentials()
  const repository = openCatalogRepository()
  try {
    await verifyNoonAuthentication(credentials, repository.noonRequests(credentials.projectCode))
    console.log('Noon authentication passed. Whoami verified the service account session.')
  } catch (error) {
    if (error instanceof NoonError) throw error
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error('Noon authentication timed out.')
    }
    if (error instanceof SyntaxError) throw new Error('Noon returned an invalid whoami response.')
    throw new Error('Could not reach the Noon identity API. Check the network connection and try again.')
  } finally {
    repository.close()
  }
} catch (error) {
  console.error('Noon authentication failed. ' + (error instanceof Error ? error.message : 'Unexpected error.'))
  process.exitCode = 1
}
