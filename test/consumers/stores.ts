import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CrossChainOperation } from 'machine-fetch/interfaces/evm'
import { baseUsdcAccount } from 'machine-fetch/presets'
import { fileStore } from 'machine-fetch/stores/file'
import { localStorageStore } from 'machine-fetch/stores/local-storage'
import { memoryStore } from 'machine-fetch/stores/memory'

const path = mkdtempSync(join(tmpdir(), 'machine-fetch-consumer-'))
const account = baseUsdcAccount('0x0000000000000000000000000000000000000001')
const operation: CrossChainOperation = {
  id: 'packed',
  route: 'test',
  requirementKey: 'payment',
  request: {
    operationId: 'packed',
    from: account,
    to: account,
    amountOut: 1n,
    maxSlippageBps: 50,
    deadline: 2_000_000_000,
  },
  quote: {
    amountIn: 1n,
    amountOut: 1n,
    minAmountOut: 1n,
    maxAmountIn: 1n,
    fees: [],
    expiresAt: 2_000_000_000,
    reference: 'quote',
  },
}
try {
  for (const store of [memoryStore(), fileStore(path)]) {
    if (!(await store.claim(operation))) throw new Error('Claim failed')
    await store.setReference(operation.id, 'tx')
    if ((await store.get(operation.id))?.reference !== 'tx') throw new Error('Reference missing')
  }
  if ((await fileStore(path).get(operation.id))?.quote.amountIn !== 1n)
    throw new Error('Persistence failed')
  // The browser entry must import in Node/SSR without accessing browser globals.
  if (typeof localStorageStore !== 'function') throw new Error('Browser export missing')
} finally {
  rmSync(path, { recursive: true, force: true })
}
