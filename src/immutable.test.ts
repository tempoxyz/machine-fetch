import { describe, expect, test } from 'vitest'
import { immutableSnapshot } from './immutable.js'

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
