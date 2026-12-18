import { openCatalogRepository } from '../catalog-repository.js'
import { openNoonProductSession } from './client.js'
import { loadNoonCredentials } from './credentials.js'
import { syncNoonMetadata } from './metadata-sync.js'

async function main() {
  const args = process.argv.slice(2)
  const limit = args.length === 0 ? undefined : Number(args[1])
  if (args.length && (args.length !== 2 || args[0] !== '--limit' ||
      limit === undefined || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)) {
    console.error('Use --limit with an integer of 1 through 500, or omit it to process all confirmed listings.')
    process.exitCode = 1
    return
  }
  const credentials = await loadNoonCredentials().catch(() => null)
  if (!credentials) {
    console.error('Could not load the protected Noon credentials. Run as the Windows user who provisioned them.')
    process.exitCode = 1
    return
  }

  const project = credentials.projectCode
  const repository = openCatalogRepository()
  try {
    const metadata = await syncNoonMetadata(repository, project,
      () => openNoonProductSession(credentials, repository.noonRequests(project)),
      undefined, undefined, { productionOnly: true, limit })
    const images = { downloaded: 0, cached: 0, unsupported: 0, failed: 0 }
    if (!('stopped' in metadata)) {
      let attempts = 0
      for (const { url } of repository.listNoonProductionImageUrls(project)) {
        if (repository.noonImageCache.urlFor(url)) {
          images.cached++
          continue
        }
        if (limit !== undefined && attempts >= limit) break
        const result = await repository.noonImageCache.store(url)
        images[result]++
        if (result !== 'unsupported' && result !== 'cached') attempts++
      }
    }
    console.log(JSON.stringify({ ...metadata, images }, null, 2))
    if (metadata.failed || images.failed || 'stopped' in metadata) process.exitCode = 1
  } finally {
    repository.close()
  }
}

main().catch(() => {
  console.error('Could not complete Production metadata caching. Check the local SmartHub database and image directory.')
  process.exitCode = 1
})
