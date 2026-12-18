import { openCatalogRepository } from '../catalog-repository.js'
import { noonParentSku } from '../../shared/product-links.js'
import { loadNoonCredentials } from './credentials.js'
import { syncNoonHeroImages } from './hero-images.js'

async function main() {
  const args = process.argv.slice(2)
  const parent = args[0]
  if (args.length > 1 || (args.length && (!parent || noonParentSku(parent) !== parent))) {
    console.error('Supply one cached Noon parent SKU or omit it to test the first missing UAE image.')
    process.exitCode = 1
    return
  }
  const credentials = await loadNoonCredentials('ae')
  const repository = openCatalogRepository()
  try {
    const result = await syncNoonHeroImages(repository, credentials, 'ae', fetch, undefined, { single: true, parent })
    console.log(JSON.stringify(result))
    if (!result.parents) console.error('No matching live UAE listing with a missing image and a usable Noon SKU.')
    else if (!result.matched) console.error('GetContent did not verify the parent. Check access and the cached SKU.')
    else if (!result.saved) console.error('Parent verified, but no approved visible image could be cached.')
    if (!result.saved) process.exitCode = 1
  } finally {
    repository.close()
  }
}

main().catch(() => {
  console.error('Unable to run the Noon image check. Check protected UAE credentials and the SmartHub database.')
  process.exitCode = 1
})
