import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, test } from 'vitest'
import { browserStorage, storedOperation } from '../../test/fixtures/store.js'
import { OperationStoreError } from '../core/errors.js'
import type { CrossChainOperation, CrossChainOperationStore } from '../interfaces/cross-chain.js'
import { fileStore } from './file.js'
import { localStorageStore } from './local-storage.js'
import { memoryStore } from './memory.js'

type Action =
  | { kind: 'get'; id: string }
  | { kind: 'claim'; id: string; amountIn: bigint }
  | { kind: 'setReference'; id: string; reference: string }
  | { kind: 'release'; id: string }
  | { kind: 'reopen' }

type Outcome = { value: unknown } | { error: string }

const ids = ['plain', storedOperation.id]
const id = fc.constantFrom(...ids)
/** Weighted toward valid transitions so deep histories (claim, reference, release, reclaim) are common. */
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('get'), id }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('claim'),
      id,
      amountIn: fc.bigInt({ min: 1n, max: 3n }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('setReference'),
      id,
      reference: fc.oneof(
        { weight: 4, arbitrary: fc.constantFrom('first', 'second') },
        { weight: 1, arbitrary: fc.constantFrom('', ' \t', 'with\u0000nul') },
      ),
    }),
  },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('release'), id }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('reopen') }) },
)

const directories: string[] = []
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

/**
 * Each factory returns an opener; opened instances share one backend, like separate workers. The
 * file store fsyncs every write, so it runs fewer histories.
 */
const backends = [
  {
    name: 'memory',
    runs: 200,
    create: () => {
      const store = memoryStore()
      return () => store
    },
  },
  {
    name: 'localStorage',
    runs: 200,
    create: () => {
      const options = browserStorage()
      return () => localStorageStore(options)
    },
  },
  {
    name: 'file',
    runs: 20,
    create: () => {
      const path = mkdtempSync(join(tmpdir(), 'machine-fetch-model-'))
      directories.push(path)
      return () => fileStore({ directory: path })
    },
  },
]

function operation(id: string, amountIn: bigint): CrossChainOperation {
  return {
    ...storedOperation,
    id,
    request: { ...storedOperation.request, operationId: id },
    quote: { ...storedOperation.quote, amountIn },
  }
}

/** The specified store semantics, applied to a plain map. */
function expected(model: Map<string, CrossChainOperation>, action: Action): Outcome {
  switch (action.kind) {
    case 'get':
      return { value: model.get(action.id) }
    case 'claim':
      if (model.has(action.id)) return { value: false }
      model.set(action.id, operation(action.id, action.amountIn))
      return { value: true }
    case 'setReference': {
      const current = model.get(action.id)
      if (!current) return { error: 'Unknown operation' }
      if (!action.reference.trim()) return { error: 'Operation reference must not be empty' }
      if (action.reference.includes('\u0000'))
        return { error: 'Operation reference must not contain NUL' }
      if (current.reference !== undefined && current.reference !== action.reference)
        return { error: 'Conflicting operation reference' }
      model.set(action.id, { ...current, reference: action.reference })
      return { value: undefined }
    }
    case 'release': {
      const current = model.get(action.id)
      if (!current) return { error: 'Unknown operation' }
      if (current.reference !== undefined) return { error: 'Cannot release a submitted operation' }
      model.delete(action.id)
      return { value: undefined }
    }
    case 'reopen':
      return { value: undefined }
  }
}

async function actual(store: CrossChainOperationStore, action: Action): Promise<Outcome> {
  try {
    switch (action.kind) {
      case 'get':
        return { value: await store.get(action.id) }
      case 'claim':
        return { value: await store.claim(operation(action.id, action.amountIn)) }
      case 'setReference':
        return { value: await store.setReference(action.id, action.reference) }
      case 'release':
        return { value: await store.release?.(action.id) }
      case 'reopen':
        return { value: undefined }
    }
  } catch (error) {
    expect(error).toBeInstanceOf(OperationStoreError)
    // Compare summaries: the full message adds a hint and docs link.
    return { error: (error as { shortMessage?: string }).shortMessage ?? (error as Error).message }
  }
}

describe.each(backends)('$name store model', ({ create, runs }) => {
  test('every history matches the reference model', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 8, maxLength: 40 }), async (actions) => {
        const open = create()
        const model = new Map<string, CrossChainOperation>()
        let store = open()
        for (const step of actions) {
          if (step.kind === 'reopen') store = open()
          expect(await actual(store, step)).toEqual(expected(model, step))
        }
        for (const id of ids) expect(await open().get(id)).toEqual(model.get(id))
      }),
      { numRuns: runs },
    )
  })

  test('concurrent workers agree on one claim and one reference or release', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (workers) => {
        const open = create()
        const stores = Array.from({ length: workers }, open)
        const id = storedOperation.id
        const claims = await Promise.all(
          stores.map((store, index) => store.claim(operation(id, BigInt(index + 1)))),
        )
        expect(claims.filter(Boolean)).toHaveLength(1)
        const claimed = operation(id, BigInt(claims.indexOf(true) + 1))
        expect(await open().get(id)).toEqual(claimed)

        const settled = await Promise.allSettled([
          ...stores.map((store, index) => store.setReference(id, `reference-${index}`)),
          stores[0]?.release?.(id),
        ])
        expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
        for (const result of settled)
          if (result.status === 'rejected')
            expect(result.reason).toBeInstanceOf(OperationStoreError)
        const winner = settled.findIndex((result) => result.status === 'fulfilled')
        expect(await open().get(id)).toEqual(
          winner === workers ? undefined : { ...claimed, reference: `reference-${winner}` },
        )
      }),
      { numRuns: Math.ceil(runs / 2) },
    )
  })
})
