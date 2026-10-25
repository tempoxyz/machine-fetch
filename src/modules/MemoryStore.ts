/**
 * An in-memory operation store for tests and short-lived processes; records do not survive a
 * restart.
 * @module
 */
import type { CrossChainOperationStore } from '../interfaces/cross-chain.js'
import { memoryStore } from '../stores/memory.js'

/**
 * The operation store {@link create} returns: a `CrossChain.OperationStore` held in memory. An interface, so
 * consumers' inferred types name it.
 */
export interface MemoryStore extends CrossChainOperationStore {}

/** Creates an empty in-memory operation store. */
export const create: () => MemoryStore = memoryStore
