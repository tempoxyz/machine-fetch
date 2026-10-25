import { Payment } from 'machine-fetch'
import { base } from 'viem/chains'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount } from '../test/fixtures/accounts.js'
import { fundingState } from '../test/fixtures/cross-chain.js'
import {
  fakeChain,
  fillHash,
  relayAccount,
  relayApi,
  relayFees,
  relayQuote,
  relayRequest,
  requestId,
  tempoChain,
} from '../test/fixtures/relay.js'
import { tempoOusdToBaseUsdc } from './tempo-base-relay.js'

const destination = baseUsdcAccount(relayAccount.address)
const requirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: destination.network,
  asset: destination.asset,
  amount: 10_000n,
}

afterEach(() => vi.unstubAllGlobals())

describe('Tempo-to-Base example', () => {
  test.each([10_000n, 4_000n])(
    'funds a payment from Viem clients alone, starting from a balance of %s',
    async (balance) => {
      const tempo = fakeChain(tempoChain, { account: relayAccount })
      const baseChain = fakeChain(base)
      baseChain.state.balance = balance
      const request = relayRequest({ amountOut: 10_000n - balance })
      // Relay's input is the output plus its itemized relayer fee, as in a captured quote.
      const fees = relayFees(request, 5_907n, 20_008n)
      const quote = relayQuote(request, request.amountOut + 25_915n, { fees })
      const api = relayApi({ quote, status: { status: 'success', txHashes: [fillHash] } })
      vi.stubGlobal('fetch', api.fetch)
      // Relay fills the destination once the Tempo deposit is broadcast.
      const client = tempo.client as unknown as {
        request(args: { method: string }): Promise<unknown>
      }
      const send = client.request
      vi.spyOn(client, 'request').mockImplementation(async (args) => {
        if (args.method === 'eth_sendRawTransaction') baseChain.state.balance = 10_000n
        return send(args)
      })
      const funder = tempoOusdToBaseUsdc({
        ...fundingState(),
        tempoClient: tempo.client,
        baseClient: baseChain.client,
      })
      const plan = await Payment.plan(requirement, {
        funders: [funder],
        maxPayment: { amount: '0.25', currency: 'USD' },
      })
      const result = await Payment.fund(plan)
      if (balance === 10_000n) {
        expect(result?.funding?.status).toBe('available')
        expect(tempo.sent).toHaveLength(0)
      } else {
        expect(result?.funding).toMatchObject({ status: 'acquired', reference: requestId })
        expect(tempo.sent).toHaveLength(1)
        expect(api.requests.map((url) => new URL(url).pathname)).toEqual([
          '/quote/v2',
          '/chains',
          '/intents/status/v3',
        ])
      }
    },
  )

  test('requires a Tempo client account', () => {
    expect(() =>
      tempoOusdToBaseUsdc({
        ...fundingState(),
        tempoClient: fakeChain(tempoChain).client,
        baseClient: fakeChain(base).client,
      }),
    ).toThrow('The Tempo client needs an account')
  })
})
