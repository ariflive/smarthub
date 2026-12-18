import { openCatalogRepository } from '../catalog-repository.js'
import { NoonError, openNoonProductSession } from './client.js'
import { loadNoonTestCredentials } from './credentials.js'
import { NoonInventoryError, type NoonStockPair } from './inventory.js'
import { diagnoseStockResponse } from './stock-diagnostics.js'

const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))

async function main() {
  let credentials
  try {
    credentials = await loadNoonTestCredentials()
  } catch {
    console.error(JSON.stringify({ kind: 'credential_error' }))
    process.exitCode = 1
    return
  }

  let reader
  try {
    reader = openCatalogRepository()
  } catch {
    console.error(JSON.stringify({ kind: 'local_read_error' }))
    process.exitCode = 1
    return
  }

  try {
    const targets = reader.listNoonInventoryTargets(credentials.projectCode, 5)
    if (!targets.length) {
      console.log(JSON.stringify({ kind: 'complete', testedListings: 0, warehouses: 0, requestedPairs: 0,
        responseItems: 0, validItems: 0, apiErrorItems: 0, unmatchedItems: 0, duplicateItems: 0,
        missingPairs: 0, validationFailures: [] }))
      return
    }

    const session = await openNoonProductSession(credentials, reader.noonRequests(credentials.projectCode))
    const warehouses = await session.readWarehouses(pause)
    const pairs: NoonStockPair[] = targets.flatMap(({ partnerSku }) => warehouses.map(warehouse => ({
      partnerSku, warehouseCode: warehouse.warehouseCode,
    })))
    if (!pairs.length) {
      console.log(JSON.stringify({ kind: 'complete', testedListings: targets.length, warehouses: warehouses.length,
        requestedPairs: 0, responseItems: 0, validItems: 0, apiErrorItems: 0, unmatchedItems: 0,
        duplicateItems: 0, missingPairs: 0, validationFailures: [] }))
      return
    }

    const response = await session.readStockResponse(pairs)
    const diagnostics = diagnoseStockResponse(response, pairs)
    console.log(JSON.stringify({ kind: 'complete', testedListings: targets.length,
      warehouses: warehouses.length, ...diagnostics }))
    if (diagnostics.apiErrorItems || diagnostics.validationFailures.length || diagnostics.missingPairs ||
      diagnostics.unmatchedItems || diagnostics.duplicateItems) process.exitCode = 1
  } catch (error) {
    if (error instanceof NoonError) {
      console.error(JSON.stringify({ kind: 'api_error', httpStatus: error.upstreamStatus ?? error.status }))
    } else if (error instanceof NoonInventoryError) {
      console.error(JSON.stringify({ kind: 'response_validation_error', source: 'warehouse_list' }))
    } else if (error instanceof SyntaxError) {
      console.error(JSON.stringify({ kind: 'api_response_error', reason: 'invalid_json' }))
    } else if (error instanceof Error && error.name === 'TimeoutError') {
      console.error(JSON.stringify({ kind: 'api_error', reason: 'timeout' }))
    } else {
      console.error(JSON.stringify({ kind: 'local_read_error' }))
    }
    process.exitCode = 1
  } finally {
    reader.close()
  }
}

void main()
