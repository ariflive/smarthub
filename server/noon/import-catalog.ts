import { readFile } from 'node:fs/promises'
import { openCatalogRepository } from '../catalog-repository.js'
import { CatalogReportError, parseCatalogReport } from './catalog-report.js'
import { loadNoonTestCredentials } from './credentials.js'

async function main() {
  const args = process.argv.slice(2)
  if (args.length !== 1 || !args[0].trim() || args[0].startsWith('-')) {
    throw new CatalogReportError('Provide the path to a Seller Lab Partner Catalog CSV or TSV report.')
  }
  const credentials = await loadNoonTestCredentials().catch(() => {
    throw new CatalogReportError('Set NOON_CREDENTIALS_FILE to identify the Noon seller project. No API request is made.')
  })
  const bytes = await readFile(args[0]).catch(() => {
    throw new CatalogReportError('Could not read the Seller Lab report file.')
  })
  const report = parseCatalogReport(bytes)
  const repository = openCatalogRepository()
  try {
    const summary = repository.noonImports.importReport(
      credentials.projectCode, 'ae', report, new Date().toISOString(),
    )
    console.log(JSON.stringify(summary))
  } finally {
    repository.close()
  }
}

main().catch(error => {
  console.error(error instanceof CatalogReportError ? error.message :
    'The Seller Lab catalog import could not complete. Check the local file and database.')
  process.exitCode = 1
})
