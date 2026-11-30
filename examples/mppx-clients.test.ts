import { Challenge, Credential, Method, z } from 'mppx'
import { base } from 'viem/chains'
import { Addresses } from 'viem/tempo'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fundingState } from '../test/fixtures/cross-chain.js'
import { fakeChain, relayAccount, tempoChain } from '../test/fixtures/relay.js'
import { createCrossChainMppx } from './cross-chain-mppx.js'
import { run as swapAndPay } from './swap-and-pay/client.js'
import { run as swapWithKeyLimit } from './swap-with-key-limit/client.js'

const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const recipient = '0x0000000000000000000000000000000000000002'

const mocks = vi.hoisted(() => ({
  /** Credentials signed, with the request context each was signed under. */
  signed: [] as { challenge: string; context: unknown }[],
  /** The access key's remaining pathUSD limit. */
  remaining: 0n,
}))

const testCharge = Method.from({
  name: 'test',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({
      amount: z.string(),
      currency: z.string(),
      recipient: z.string(),
      methodDetails: z.object({ chainId: z.number() }),
    }),
  },
})

/** A charge method that records what it signs instead of paying on a chain. */
function recordingMethod() {
  return Method.toClient(testCharge, {
    context: z.object({ autoSwap: z.optional(z.any()) }),
    async createCredential({ challenge, context }) {
      mocks.signed.push({ challenge: challenge.id, context })
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    },
  })
}

// The swap examples sign through `tempo.charge` and read the key's limit from the chain.
vi.mock('mppx/client', async (importOriginal) => {
  const mppx = await importOriginal<typeof import('mppx/client')>()
  return { ...mppx, tempo: { ...mppx.tempo, charge: () => recordingMethod() } }
})
vi.mock('viem/tempo', async (importOriginal) => {
  const tempo = await importOriginal<typeof import('viem/tempo')>()
  return {
    ...tempo,
    Actions: {
      ...tempo.Actions,
      accessKey: {
        ...tempo.Actions.accessKey,
        getRemainingLimit: async () => ({ remaining: mocks.remaining }),
      },
    },
  }
})

/** A server that answers every request, paid or not, with a new $0.10 USDC charge on Base. */
function rechargingServer() {
  let issued = 0
  return vi.fn(
    async () =>
      new Response(null, {
        status: 402,
        headers: {
          'WWW-Authenticate': Challenge.serialize(
            Challenge.from({
              id: `challenge-${++issued}`,
              intent: 'charge',
              method: 'test',
              realm: 'api.example.com',
              request: {
                amount: '100000',
                currency: usdc,
                recipient,
                methodDetails: { chainId: base.id },
              },
            }),
          ),
        },
      }),
  )
}

const wallet = { account: relayAccount, chain: { id: base.id } } as never

afterEach(() => {
  mocks.signed.length = 0
  vi.unstubAllGlobals()
})

describe('mppx example clients', () => {
  test.each<{ name: string; pay: () => Promise<Response> }>([
    { name: 'swap and pay', pay: () => swapAndPay(wallet, usdc, 'https://api.example.com/data') },
    {
      name: 'swap within a key limit',
      pay: () => swapWithKeyLimit(wallet, usdc, 'https://api.example.com/data'),
    },
    {
      name: 'cross-chain funding',
      pay: () => {
        const baseChain = fakeChain(base)
        baseChain.state.balance = 1_000_000n
        const funding = {
          ...fundingState(),
          tempoClient: fakeChain(tempoChain, { account: relayAccount }).client,
          baseClient: baseChain.client,
        }
        const mppx = createCrossChainMppx(recordingMethod() as never, funding, relayAccount.address)
        return mppx.fetch('https://api.example.com/data')
      },
    },
  ])('$name signs one payment per request', async ({ pay }) => {
    const server = rechargingServer()
    vi.stubGlobal('fetch', server)
    const response = await pay()
    expect(response.status).toBe(402)
    expect(mocks.signed.map(({ challenge }) => challenge)).toEqual(['challenge-1'])
    expect(server).toHaveBeenCalledTimes(2)
  })

  // The most one $0.25 charge's swap spends is 251_250; the key pays it twice.
  test.each<{ remaining: bigint; swaps: boolean }>([
    { remaining: 0n, swaps: false },
    { remaining: 502_499n, swaps: false },
    { remaining: 502_500n, swaps: true },
    { remaining: 10_000_000n, swaps: true },
  ])(
    'a key with $remaining left offers a swap capped at parity: $swaps',
    async ({ remaining, swaps }) => {
      mocks.remaining = remaining
      vi.stubGlobal('fetch', rechargingServer())
      await swapWithKeyLimit(wallet, usdc, 'https://api.example.com/data')
      expect(mocks.signed.map(({ context }) => context)).toEqual([
        {
          autoSwap: swaps
            ? { tokenIn: [Addresses.pathUsd], fallback: false, slippage: 0.5 }
            : false,
        },
      ])
    },
  )
})
