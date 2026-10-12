import { memoryStore } from '../../src/stores/memory.js'

/** Isolated, in-memory operation state for local tests only. */
export function fundingState() {
  return { operationId: () => 'test-operation', operations: memoryStore() }
}
