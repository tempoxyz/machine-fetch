import { describe, expect, test } from 'vitest'
import { failureCause, settleConcurrent } from './concurrent.js'

describe('settleConcurrent', () => {
  test('bounds concurrency, preserves order, drops declines, and isolates failures', async () => {
    let active = 0
    let peak = 0
    const { results, failures } = await settleConcurrent([1, 2, 3, 4, 5], 2, async (value) => {
      active++
      peak = Math.max(peak, active)
      await Promise.resolve()
      active--
      if (value === 2) throw new Error('two')
      return value === 4 ? undefined : value * 10
    })
    expect(peak).toBe(2)
    expect(results).toEqual([10, 30, 50])
    expect(failures).toEqual([new Error('two')])
  })

  test('keeps failures in input order, however they settle, including undefined ones', async () => {
    const { failures } = await settleConcurrent([30, 0, 10], 3, async (delay) => {
      await new Promise((resolve) => setTimeout(resolve, delay))
      throw delay === 0 ? undefined : new Error(`after ${delay}`)
    })
    expect(failures).toEqual([new Error('after 30'), undefined, new Error('after 10')])
  })

  test.each([
    { failures: [], expected: undefined },
    { failures: ['only'], expected: 'only' },
  ])('preserves $failures.length failures as the cause', ({ failures, expected }) => {
    expect(failureCause(failures, 'many')).toBe(expected)
  })

  test('aggregates several failures', () => {
    const cause = failureCause(['a', 'b'], 'many')
    expect(cause).toBeInstanceOf(AggregateError)
    expect(cause).toMatchObject({ errors: ['a', 'b'], message: 'many' })
  })
})
