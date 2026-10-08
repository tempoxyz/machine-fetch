import type { CrossChainOperation, CrossChainOperationStore } from 'machine-fetch/interfaces/evm'

/** Testnet demo state only; production callers must supply persistent storage. */
export function demoOperations() {
  const entries = new Map<string, CrossChainOperation>()
  const operations: CrossChainOperationStore<CrossChainOperation> = {
    get: (id) => entries.get(id),
    claim(operation) {
      if (entries.has(operation.id)) return false
      entries.set(operation.id, structuredClone(operation))
      return true
    },
    setReference(id, reference) {
      const operation = entries.get(id)
      if (!operation) throw new Error('Missing operation')
      if (operation.reference && operation.reference !== reference)
        throw new Error('Conflicting reference')
      entries.set(id, { ...operation, reference })
    },
  }
  return operations
}
