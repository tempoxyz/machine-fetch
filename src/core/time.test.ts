import { afterEach, describe, expect, test, vi } from 'vitest'
import { sleep, untilDeadline, withTimeout } from './time.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('withTimeout', () => {
  const timeoutError = () => new Error('timed out')

  test.each([
    {
      name: 'resolves with the work result',
      run: () => Promise.resolve('done'),
      expected: { resolves: 'done' },
    },
    {
      name: 'rejects with the work failure',
      run: () => Promise.reject(new Error('work failed')),
      expected: { rejects: 'work failed' },
    },
    {
      name: 'rejects with the timeout error and aborts the work signal',
      run: (signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('late'))),
        ),
      expected: { rejects: 'timed out' },
    },
  ])('$name', async ({ run, expected }) => {
    const result = withTimeout(run, { milliseconds: 5, timeoutError })
    if ('resolves' in expected) await expect(result).resolves.toBe(expected.resolves)
    else await expect(result).rejects.toThrow(expected.rejects)
  })

  test('maps an outer abort before or during the work', async () => {
    const abortError = (reason: unknown) => new Error(`aborted: ${String(reason)}`)
    const run = vi.fn((_signal: AbortSignal) => new Promise<never>(() => {}))

    await expect(
      withTimeout(run, {
        milliseconds: 1_000,
        signal: AbortSignal.abort('early'),
        timeoutError,
        abortError,
      }),
    ).rejects.toThrow('aborted: early')
    expect(run).not.toHaveBeenCalled()

    const controller = new AbortController()
    const pending = withTimeout(run, {
      milliseconds: 1_000,
      signal: controller.signal,
      timeoutError,
      abortError,
    })
    controller.abort('late')
    await expect(pending).rejects.toThrow('aborted: late')
    expect(run.mock.calls[0]?.[0].aborted).toBe(true)
  })

  test('rejects with the raw reason when no mapping is configured', async () => {
    const controller = new AbortController()
    const pending = withTimeout(() => new Promise<never>(() => {}), {
      milliseconds: 1_000,
      signal: controller.signal,
      timeoutError,
    })
    controller.abort('reason')
    await expect(pending).rejects.toBe('reason')
  })
})

describe('sleep', () => {
  test('resolves after the delay', async () => {
    vi.useFakeTimers()
    const done = vi.fn()
    void sleep(100).then(done)
    await vi.advanceTimersByTimeAsync(99)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledOnce()
  })

  test.each([
    { name: 'already aborted', abortEarly: true },
    { name: 'aborted while waiting', abortEarly: false },
  ])('rejects when $name', async ({ abortEarly }) => {
    const controller = new AbortController()
    if (abortEarly) controller.abort('stop')
    const pending = sleep(1_000, controller.signal)
    controller.abort('stop')
    await expect(pending).rejects.toBe('stop')
  })

  test('clamps deadlines in the past to zero', () => {
    expect(untilDeadline(0)).toBe(0)
  })
})
