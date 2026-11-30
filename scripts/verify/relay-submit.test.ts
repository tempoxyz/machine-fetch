import { describe, expect, test, vi } from 'vitest'
import { gasBudget, type PreparedGas, sendBounded } from './relay-submit.js'

const hash = `0x${'11'.repeat(32)}` as const
const native = '0x0000000000000000000000000000000000000000'
const token = '0x0000000000000000000000000000000000000002'

/** A promise the test settles. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** A send whose prepare and fee read resolve only when the test says so. */
function harness(prepared: PreparedGas = { gas: 100n, maxFeePerGas: 2n }) {
  const controller = new AbortController()
  const budget = { remaining: 1_000n }
  const steps = {
    prepare: deferred<PreparedGas>(),
    debit: deferred<bigint>(),
  }
  const reserve = vi.fn()
  const send = vi.fn(async () => hash)
  const debit = vi.fn(() => steps.debit.promise)
  const result = sendBounded({
    prepare: () => steps.prepare.promise,
    cost: async ({ gas = 0n, maxFeePerGas = 0n }) => gas * maxFeePerGas + 50n,
    debit,
    budget,
    signal: controller.signal,
    reserve,
    send,
  })
  return { controller, budget, steps, reserve, send, debit, result, prepared }
}

describe('bounded source transaction', () => {
  test('sends within the saved fee and spends the budget', async () => {
    const run = harness()
    run.steps.prepare.resolve(run.prepared)
    run.steps.debit.resolve(7n)
    await expect(run.result).resolves.toEqual({ hash, gasUsd: 7n })
    expect(run.reserve).toHaveBeenCalledWith(7n)
    expect(run.send).toHaveBeenCalledOnce()
    expect(run.budget.remaining).toBe(750n)
  })

  test.each([
    {
      name: 'gas over the saved fee while the balance grew',
      prepared: { gas: 100n, maxFeePerGas: 10n },
      act: (run: ReturnType<typeof harness>) => {
        run.steps.prepare.resolve(run.prepared)
        run.steps.debit.resolve(1n)
      },
    },
    {
      name: 'no gas limit',
      prepared: { gas: 0n, maxFeePerGas: 2n },
      act: (run: ReturnType<typeof harness>) => {
        run.steps.prepare.resolve(run.prepared)
        run.steps.debit.resolve(1n)
      },
    },
    {
      name: 'no fee cap',
      prepared: { gas: 100n },
      act: (run: ReturnType<typeof harness>) => {
        run.steps.prepare.resolve(run.prepared)
        run.steps.debit.resolve(1n)
      },
    },
    {
      name: 'cancelled while preparing',
      prepared: undefined,
      act: (run: ReturnType<typeof harness>) => {
        run.controller.abort()
        run.steps.prepare.resolve(run.prepared)
        run.steps.debit.resolve(1n)
      },
    },
    {
      name: 'cancelled while reading the fee',
      prepared: undefined,
      act: async (run: ReturnType<typeof harness>) => {
        run.steps.prepare.resolve(run.prepared)
        await vi.waitFor(() => expect(run.debit).toHaveBeenCalled())
        run.controller.abort()
        run.steps.debit.resolve(1n)
      },
    },
  ])('$name: never reserves or sends', async ({ prepared, act }) => {
    const run = harness(prepared)
    await act(run)
    await expect(run.result).rejects.toThrow()
    expect(run.reserve).not.toHaveBeenCalled()
    expect(run.send).not.toHaveBeenCalled()
    expect(run.budget.remaining).toBe(1_000n)
  })

  test('a later call gets only what earlier calls left of the budget', async () => {
    const budget = { remaining: 400n }
    const send = vi.fn(async () => hash)
    const options = {
      prepare: async () => ({ gas: 100n, maxFeePerGas: 2n }),
      cost: async ({ gas = 0n, maxFeePerGas = 0n }: PreparedGas) => gas * maxFeePerGas,
      debit: async () => 1n,
      budget,
      signal: new AbortController().signal,
      reserve: () => {},
      send,
    }
    await sendBounded(options)
    // The second call fits exactly; nothing is left for a third.
    await sendBounded(options)
    expect(budget.remaining).toBe(0n)
    await expect(sendBounded(options)).rejects.toThrow('GAS_EXCEEDS_QUOTE')
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('saved gas budget', () => {
  const request = { from: { network: 'eip155:8453' } } as const
  test.each([
    { name: 'matching gas fee', fee: {}, amount: 5n },
    { name: 'other kind', fee: { kind: 'relayer' }, amount: 0n },
    { name: 'other network', fee: { network: 'eip155:1' }, amount: 0n },
    { name: 'other asset', fee: { asset: token }, amount: 0n },
  ] as const)('$name', ({ fee, amount }) => {
    const fees = [
      {
        kind: 'gas',
        network: 'eip155:8453',
        asset: native,
        amount: 5n,
        includedInAmountIn: false,
        ...fee,
      },
    ] as const
    expect(gasBudget({ fees } as never, request as never, native)).toBe(amount)
  })
})
