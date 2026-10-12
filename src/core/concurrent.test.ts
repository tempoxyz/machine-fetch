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
