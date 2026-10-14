import { memoryStore } from '../../src/stores/memory.js'

/** Isolated, in-memory operation state for local tests only. */
export function fundingState() {
  return { operations: memoryStore() }
}
