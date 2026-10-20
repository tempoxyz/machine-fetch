/**
 * An in-memory operation store for tests and short-lived processes; records do not survive a
 * restart.
 * @module
 */
import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import { memoryStore } from '../stores/memory.js'

/** Creates an empty in-memory operation store. */
export const create: () => CrossChainOperationStore = memoryStore
