import type { Address } from 'viem'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { type TempoBaseRelay, tempoOusdToBaseUsdc } from '../examples/tempo-base-relay.js'
import type { FundingSourceContext, PaymentRequirement } from './types.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const operationId =
  '00000000-0000-4000-8000-000000000001' as `${string}-${string}-${string}-${string}-${string}`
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
} satisfies FundingSourceContext

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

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
  test('matches only exact x402 Base USDC and preserves the selected payment', () => {
    const paymentSource = source(vi.fn(), async () => 100n)
    const selected = {
      ...requirement,
      asset: baseUsdc.toLowerCase(),
      recipient: '0x0000000000000000000000000000000000000004',
      resource: 'https://api.example.com/data',
      metadata: { server: 'untrusted' },
    }

    expect(paymentSource.resolve(selected)).toEqual({
      ...selected,
      currency: 'USD',
      decimals: 6,
    })
    for (const other of [
      { ...requirement, network: 'eip155:4217' },
      { ...requirement, protocol: 'mpp' },
      { ...requirement, method: 'upto' },
      { ...requirement, asset: '0x0000000000000000000000000000000000000003' },
    ])
      expect(paymentSource.resolve(other)).toBeUndefined()
  })

  test('does not call the relay when Base already has enough USDC', async () => {
    const fund = vi.fn<TempoBaseRelay['fundExactOutput']>()
    const readBalance = vi.fn(async () => 100n)

    await expect(source(fund, readBalance).prepare(requirement, context)).resolves.toEqual({
      funding: {
        fundingSource: 'tempo-ousd-to-base-usdc',
        status: 'available',
        network: `eip155:${base.id}`,
        assetOut: baseUsdc,
        amountOut: 100n,
      },
    })
    expect(fund).not.toHaveBeenCalled()
    expect(readBalance).toHaveBeenCalledOnce()
    expect(readBalance).toHaveBeenCalledWith(account)
  })

  test('relays only the Base shortfall with bounded, deterministic inputs', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-02T18:00:00Z'))
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(operationId)
    const balances = [40n, 100n]
    const readBalance = vi.fn(async () => balances.shift() ?? 100n)
    const fund = vi.fn<TempoBaseRelay['fundExactOutput']>(async () => ({
      amountIn: 61n,
      reference: 'base-fill-1',
    }))

    await expect(source(fund, readBalance).prepare(requirement, context)).resolves.toEqual({
      funding: {
        route: 'tempo-base-relay',
        fundingSource: 'tempo-ousd-to-base-usdc',
        status: 'acquired',
        network: `eip155:${base.id}`,
        assetIn: ousd,
        amountIn: 61n,
        assetOut: baseUsdc,
        amountOut: 60n,
        reference: 'base-fill-1',
      },
    })
    expect(fund).toHaveBeenCalledOnce()
    expect(fund).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId,
        source: { network: 'eip155:4217', asset: ousd, account },
        destination: { network: `eip155:${base.id}`, asset: baseUsdc, account },
        amountOut: 60n,
        maxSlippageBps: 50,
        deadline: 1_788_372_001,
      }),
    )
    expect(fund.mock.calls[0]?.[0].signal.aborted).toBe(false)
    expect(readBalance).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('propagates relay rejection without checking the destination again', async () => {
    vi.useFakeTimers()
    const readBalance = vi.fn(async () => 0n)
    const fund = vi.fn<TempoBaseRelay['fundExactOutput']>(async () => {
      throw new Error('relay unavailable')
    })

    await expect(source(fund, readBalance).prepare(requirement, context)).rejects.toThrow(
      'relay unavailable',
    )
    expect(readBalance).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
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
    vi.setSystemTime(new Date('2026-09-02T18:00:00Z'))
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(operationId)
    let request: Parameters<TempoBaseRelay['fundExactOutput']>[0] | undefined
    const readBalance = vi.fn(async () => 0n)
    const paymentSource = source((value) => {
      request = value
      return new Promise(() => undefined)
    }, readBalance)

    const preparation = paymentSource.prepare(requirement, context)
    const rejection = expect(preparation).rejects.toThrow(
      `Relay funding timed out; reconcile operation ${operationId} before retrying`,
    )
    await vi.advanceTimersByTimeAsync(1_000)

    await rejection
    expect(request).toMatchObject({ operationId, deadline: 1_788_372_001 })
    expect(request?.signal.aborted).toBe(true)
    expect(readBalance).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
