import { getEventListeners } from 'node:events'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { neverAborted, sleep, untilDeadline, withTimeout } from './time.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('withTimeout', () => {
  const timeoutError = () => new Error('timed out')

  test.each([
    {
      name: 'resolves with the work result',
      run: () => Promise.resolve('done'),
      withSignal: true,
      expected: { resolves: 'done' },
      timedOut: false,
    },
    {
      name: 'resolves without an outer signal',
      run: () => Promise.resolve('done'),
      withSignal: false,
      expected: { resolves: 'done' },
      timedOut: false,
    },
    {
      name: 'rejects with the work failure',
      run: () => Promise.reject(new Error('work failed')),
      withSignal: true,
      expected: { rejects: 'work failed' },
      timedOut: false,
    },
    {
      name: 'rejects with the timeout error and aborts the work signal',
      run: (signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('late'))),
        ),
      withSignal: true,
      expected: { rejects: 'timed out' },
      timedOut: true,
    },
  ])('$name', async ({ run, withSignal, expected, timedOut }) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const error = new Error('timed out')
    const timeout = vi.fn(() => error)
    let workSignal: AbortSignal | undefined
    const result = withTimeout(
      (signal) => {
        workSignal = signal
        return run(signal)
      },
      {
        milliseconds: 5,
        signal: withSignal ? controller.signal : undefined,
        timeoutError: timeout,
      },
    )
    const settled =
      'resolves' in expected
        ? expect(result).resolves.toBe(expected.resolves)
        : expect(result).rejects.toThrow(expected.rejects)

    await vi.advanceTimersByTimeAsync(5)
    await settled
    await vi.advanceTimersByTimeAsync(5)

    expect(timeout).toHaveBeenCalledTimes(timedOut ? 1 : 0)
    expect(workSignal?.reason).toBe(timedOut ? error : undefined)
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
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
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
    controller.abort('late')
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
    await expect(pending).rejects.toThrow('aborted: late')
    expect(run.mock.calls[0]?.[0].reason).toBe('late')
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
  test.each([
    { name: 'without a signal', withSignal: false },
    { name: 'with a signal', withSignal: true },
  ])('resolves after the delay $name', async ({ withSignal }) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const done = vi.fn()
    void sleep(100, withSignal ? controller.signal : undefined).then(done)
    await vi.advanceTimersByTimeAsync(99)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledOnce()
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
  })

  test.each([
    { name: 'already aborted', abortEarly: true },
    { name: 'aborted while waiting', abortEarly: false },
  ])('rejects when $name and releases its timer and listener', async ({ abortEarly }) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    if (abortEarly) controller.abort('stop')
    const pending = sleep(1_000, controller.signal)
    controller.abort('stop')
    await expect(pending).rejects.toBe('stop')
    expect(vi.getTimerCount()).toBe(0)
    expect(getEventListeners(controller.signal, 'abort')).toEqual([])
  })
})

describe('neverAborted', () => {
  test('is a shared signal that never aborts', () => {
    const signal = neverAborted()
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal.aborted).toBe(false)
    expect(() => signal.throwIfAborted()).not.toThrow()
    expect(neverAborted()).toBe(signal)
  })

  test('is created on first use, not on import', async () => {
    vi.resetModules()
    const created = vi.spyOn(globalThis, 'AbortController')
    try {
      const time = await import('./time.js')
      expect(created).not.toHaveBeenCalled()
      const signal = time.neverAborted()
      expect(time.neverAborted()).toBe(signal)
      expect(created).toHaveBeenCalledTimes(1)
    } finally {
      created.mockRestore()
    }
  })
})

describe('clock', () => {
  test.each([
    { deadlineAt: 0, expected: 0 },
    { deadlineAt: 1_000, expected: 0 },
    { deadlineAt: 1_500, expected: 0 },
    { deadlineAt: 2_000, expected: 500 },
    { deadlineAt: 3_000, expected: 1_500 },
  ])('waits $expected ms for deadline $deadlineAt at 1500 ms', ({ deadlineAt, expected }) => {
    vi.useFakeTimers({ now: 1_500 })
    expect(untilDeadline(deadlineAt)).toBe(expected)
  })
})
