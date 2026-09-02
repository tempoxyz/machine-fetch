import type { Address } from 'viem'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { type TempoBaseRelay, tempoOusdToBaseUsdc } from '../examples/tempo-base-relay.js'
import type { PaymentRequirement, PaymentSourceContext } from './types.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const baseUsdc = usdc.addresses[base.id]
if (!baseUsdc) throw new Error('Base USDC is not defined')

const requirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: `eip155:${base.id}`,
  asset: baseUsdc,
  amount: 100n,
} satisfies PaymentRequirement

const context = {
  policy: {
    maxPayment: 100n,
    sameCurrencyOnly: true,
    maxSlippageBps: 50,
    deadlineSeconds: 1,
  },
} satisfies PaymentSourceContext

afterEach(() => vi.useRealTimers())

function source(
  fundExactOutput: TempoBaseRelay['fundExactOutput'],
  readBaseUsdcBalance: () => Promise<bigint>,
) {
  return tempoOusdToBaseUsdc({
    relay: { name: 'tempo-base-relay', fundExactOutput },
    ousd,
    sourceAccount: account,
    destinationAccount: account,
    readBaseUsdcBalance,
  })
}

describe('Tempo OUSD to Base USDC example source', () => {
  test('matches only x402 Base USDC and adds trusted currency metadata', async () => {
    const paymentSource = source(vi.fn(), async () => 100n)

    expect(paymentSource.resolve(requirement)).toMatchObject({
      currency: 'USD',
      decimals: 6,
    })
    for (const other of [
      { ...requirement, network: 'eip155:4217' },
      { ...requirement, protocol: 'mpp' },
      { ...requirement, asset: '0x0000000000000000000000000000000000000003' },
    ])
      expect(paymentSource.resolve(other)).toBeUndefined()
  })

  test('does not call the relay when Base already has enough USDC', async () => {
    const fund = vi.fn<TempoBaseRelay['fundExactOutput']>()

    await expect(
      source(fund, async () => 100n).prepare(requirement, context),
    ).resolves.toMatchObject({
      funding: { status: 'available', network: `eip155:${base.id}`, assetOut: baseUsdc },
    })
    expect(fund).not.toHaveBeenCalled()
  })

  test.each([
    [100n, 0n, 'Relay returned an invalid OUSD amount'],
    [99n, 1n, 'Relay completed without funding the required Base USDC balance'],
  ])('fails closed for invalid relay delivery %#', async (fundedBalance, amountIn, message) => {
    let calls = 0
    const paymentSource = source(
      async () => ({ amountIn, reference: 'fill-1' }),
      async () => (calls++ === 0 ? 0n : fundedBalance),
    )

    await expect(paymentSource.prepare(requirement, context)).rejects.toThrow(message)
  })

  test('aborts timed-out relay work and exposes the operation ID for reconciliation', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const paymentSource = source(
      (request) => {
        signal = request.signal
        return new Promise(() => undefined)
      },
      async () => 0n,
    )

    const preparation = paymentSource.prepare(requirement, context)
    const rejection = expect(preparation).rejects.toThrow(
      /^Relay funding timed out; reconcile operation .+ before retrying$/,
    )
    await vi.advanceTimersByTimeAsync(1_000)

    await rejection
    expect(signal?.aborted).toBe(true)
  })
})
