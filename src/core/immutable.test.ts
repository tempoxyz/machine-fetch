import fc from 'fast-check'
import { describe, expect, test, vi } from 'vitest'
import { immutableSnapshot } from './immutable.js'

const plainData = fc.anything({ maxDepth: 4, withBigInt: true, withNullPrototype: true })
const properties = { numRuns: 100 } as const

/** Collects every object node reachable through own data properties, without invoking getters. */
function nodes(value: unknown, found: object[] = []): object[] {
  if (value === null || typeof value !== 'object') return found
  found.push(value)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && 'value' in descriptor) nodes(descriptor.value, found)
  }
  return found
}

describe('immutableSnapshot', () => {
  test('leaves opaque values intact and deeply copies plain data', () => {
    const date = new Date(0)
    const input = { array: [{ value: 1 }], date }
    const snapshot = immutableSnapshot(input)

    const [first] = input.array
    if (!first) throw new Error('Missing fixture item')
    first.value = 2
    expect(snapshot).toMatchObject({ array: [{ value: 1 }], date })
    expect(snapshot.date).toBe(date)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.array)).toBe(true)
    expect(Object.isFrozen(snapshot.array[0])).toBe(true)
  })

  test('preserves cycles and enumerable symbols but omits hidden properties', () => {
    const symbol = Symbol('value')
    const input: Record<PropertyKey, unknown> = Object.create(null)
    input.self = input
    input[symbol] = 'symbol'
    Object.defineProperty(input, 'hidden', { value: 'hidden' })
    Object.defineProperty(input, 'accessor', {
      enumerable: true,
      get: () => {
        throw new Error('Getter must not execute')
      },
    })

    const snapshot = immutableSnapshot(input)

    expect(snapshot.self).toBe(snapshot)
    expect(snapshot[symbol]).toBe('symbol')
    expect(Object.hasOwn(snapshot, 'hidden')).toBe(false)
    expect(Object.hasOwn(snapshot, 'accessor')).toBe(false)
    expect(Object.isFrozen(snapshot)).toBe(true)
  })

  test.each([
    { name: 'null', value: null },
    { name: 'undefined', value: undefined },
    { name: 'a number', value: 0 },
    { name: 'a string', value: 'text' },
    { name: 'a bigint', value: 1n },
    { name: 'a symbol', value: Symbol('opaque') },
    { name: 'a function', value: () => undefined },
    { name: 'a date', value: new Date(0) },
    { name: 'a map', value: new Map([['key', { value: 1 }]]) },
    { name: 'a typed array', value: new Uint8Array([1]) },
    { name: 'a class instance', value: new (class Opaque {})() },
  ])('returns $name unchanged', ({ value }) => {
    expect(immutableSnapshot(value)).toBe(value)
    if (typeof value === 'object' && value !== null) expect(Object.isFrozen(value)).toBe(false)
  })

  test('preserves shared and cyclic arrays', () => {
    const shared = [{ value: 1 }]
    const cycle: unknown[] = []
    cycle.push(cycle)

    const snapshot = immutableSnapshot({ left: shared, right: shared, cycle })

    expect(snapshot.left).toBe(snapshot.right)
    expect(snapshot.left).not.toBe(shared)
    expect(snapshot.cycle[0]).toBe(snapshot.cycle)
    expect(Object.isFrozen(snapshot.cycle)).toBe(true)
  })

  test.each<{ name: string; input: unknown[]; length: number; present: readonly number[] }>([
    { name: 'a dense array', input: [1, 2, 3], length: 3, present: [0, 1, 2] },
    // biome-ignore lint/suspicious/noSparseArray: the hole is the fixture
    { name: 'a hole', input: [1, , 3], length: 3, present: [0, 2] },
    { name: 'only holes', input: new Array(4), length: 4, present: [] },
    {
      name: 'a trailing hole',
      input: Object.assign([1], { length: 3 }),
      length: 3,
      present: [0],
    },
  ])('keeps the length and holes of $name', ({ input, length, present }) => {
    const snapshot = immutableSnapshot(input)

    expect(snapshot).not.toBe(input)
    expect(Array.isArray(snapshot)).toBe(true)
    expect(snapshot).toHaveLength(length)
    expect(Object.keys(snapshot)).toEqual(present.map(String))
    for (const index of present) expect(snapshot[index]).toBe(input[index])
    expect(Object.isFrozen(snapshot)).toBe(true)
  })

  test('omits array index accessors and hidden indexes without invoking them', () => {
    const get = vi.fn(() => 'accessed')
    const input: unknown[] = ['first', 'second', 'third']
    Object.defineProperty(input, 1, { enumerable: true, get })
    Object.defineProperty(input, 2, { enumerable: false, value: 'hidden' })
    Object.assign(input, { label: 'kept' })

    const snapshot = immutableSnapshot(input) as unknown[] & { label?: string }

    expect(get).not.toHaveBeenCalled()
    expect(snapshot).toHaveLength(3)
    expect(Object.keys(snapshot)).toEqual(['0', 'label'])
    expect(snapshot[0]).toBe('first')
    expect(snapshot.label).toBe('kept')
  })

  test('copies generated plain data into frozen nodes that never alias the input', () => {
    fc.assert(
      fc.property(plainData, (input) => {
        const snapshot = immutableSnapshot(input)
        const originals = new Set(nodes(input))

        expect(snapshot).toStrictEqual(input)
        for (const node of nodes(snapshot)) {
          expect(Object.isFrozen(node)).toBe(true)
          expect(originals.has(node)).toBe(false)
        }
      }),
      properties,
    )
  })

  test('omits generated accessors without invoking them', () => {
    const accessor = Symbol('accessor')
    fc.assert(
      fc.property(plainData, (input) => {
        const get = vi.fn()
        for (const node of nodes(input)) {
          Object.defineProperty(node, accessor, { enumerable: true, get })
          if (Array.isArray(node))
            Object.defineProperty(node, node.length, { configurable: true, enumerable: true, get })
        }

        const snapshot = immutableSnapshot(input)

        expect(get).not.toHaveBeenCalled()
        for (const node of nodes(snapshot)) {
          expect(Object.hasOwn(node, accessor)).toBe(false)
          if (Array.isArray(node)) expect(Object.hasOwn(node, node.length - 1)).toBe(false)
        }
      }),
      properties,
    )
  })

  test('preserves generated sparse arrays', () => {
    const sparse = fc.sparseArray(fc.anything({ maxDepth: 2, withBigInt: true }), {
      maxLength: 20,
      noTrailingHole: false,
    })
    fc.assert(
      fc.property(sparse, (input) => {
        const snapshot = immutableSnapshot(input)

        expect(snapshot).toHaveLength(input.length)
        expect(Object.keys(snapshot)).toEqual(Object.keys(input))
        expect(snapshot).toStrictEqual(input)
      }),
      properties,
    )
  })

  test.each([
    ['ordinary', JSON.parse('{"__proto__":{"inherited":true}}')],
    [
      'null-prototype',
      Object.assign(
        Object.create(null) as Record<string, unknown>,
        JSON.parse('{"__proto__":{"inherited":true}}'),
      ),
    ],
  ])('copies __proto__ as data on an %s record', (_name, input) => {
    const snapshot = immutableSnapshot(input) as Record<string, unknown>

    expect(Object.getPrototypeOf(snapshot)).toBe(Object.getPrototypeOf(input))
    expect(Object.hasOwn(snapshot, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(snapshot, '__proto__')?.value).toEqual({
      inherited: true,
    })
    expect(snapshot.inherited).toBeUndefined()
  })
})
