import { join } from 'node:path'
import { loadTrendyolCredentials } from './credentials.js'
import { checkTrendyolProduction, validateProductionCredentials } from './production-check.js'

async function main(): Promise<void> {
  const [mode, ...extra] = process.argv.slice(2)
  if (extra.length || (mode !== '--credentials-only' && mode !== '--live')) {
    throw new Error('Choose --credentials-only for offline verification or --live for one Production read.')
  }

  const directory = join(process.env.LOCALAPPDATA ?? '', 'SmartHub')
  const credentials = await loadTrendyolCredentials().catch(() => {
    throw new Error('Could not load Trendyol DPAPI credentials. Provision them and run the check under the same Windows account.')
  })
  validateProductionCredentials(credentials)
  if (mode === '--credentials-only') {
    console.log('Trendyol Production credentials decrypted and matched the configured seller locally.')
    return
  }

  const count = await checkTrendyolProduction(credentials, directory)
  console.log(`Trendyol UAE Production Product V2 check succeeded. Approved items returned: ${count}.`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Trendyol Production check failed.')
  process.exitCode = 1
})
