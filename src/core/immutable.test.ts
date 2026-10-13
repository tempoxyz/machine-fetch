import fc from 'fast-check'
import { describe, expect, test, vi } from 'vitest'
import { immutableSnapshot } from './immutable.js'

const plainData = fc.anything({ maxDepth: 4, withBigInt: true, withNullPrototype: true })
const properties = { numRuns: 100, seed: 1 } as const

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

  test('omits generated record accessors without invoking them', () => {
    const accessor = Symbol('accessor')
    fc.assert(
      fc.property(plainData, (input) => {
        const get = vi.fn()
        for (const node of nodes(input))
          if (!Array.isArray(node)) Object.defineProperty(node, accessor, { enumerable: true, get })

        const snapshot = immutableSnapshot(input)

        expect(get).not.toHaveBeenCalled()
        for (const node of nodes(snapshot)) expect(Object.hasOwn(node, accessor)).toBe(false)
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
