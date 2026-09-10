import { evm, Mppx, tempo } from 'mppx/server'
import type { Account, Client } from 'viem'
import { Addresses, Chain } from 'viem/tempo'

export type AppOptions = Readonly<{
  facilitator?: string | undefined
  getTempoClient: () => Client
  recipient: Account['address']
  secretKey: string
}>

/** Creates a Fetch handler offering PATH on Tempo testnet or USDC on Base Sepolia. */
export function createApp(options: AppOptions) {
  const payments = Mppx.create({
    methods: [
      tempo.charge({
        currency: Addresses.pathUsd,
        getClient: options.getTempoClient,
        recipient: options.recipient,
        testnet: true,
      }),
      evm.charge({
        currency: evm.assets.baseSepolia.USDC,
        recipient: options.recipient,
        x402: {
          facilitator:
            options.facilitator ??
            process.env.X402_FACILITATOR_URL ??
            'https://facilitator.x402.rs',
        },
      }),
    ],
    secretKey: options.secretKey,
  })

  const paid = payments.compose(
    [
      payments.tempo.charge,
      {
        amount: '0.001',
        chainId: Chain.testnet.id,
        description: 'PATH on Tempo testnet',
      },
    ],
    [
      payments.evm.charge,
      {
        amount: '0.001',
        description: 'USDC on Base Sepolia',
      },
    ],
  )

  return async function app(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/health')
      return Response.json({ status: 'ok', tempoChainId: Chain.testnet.id })
    if (url.pathname !== '/api/paid') return new Response('Not found', { status: 404 })

    const result = await paid(request)
    if (result.status === 402) return result.challenge
    return result.withReceipt(
      Response.json({ data: 'paid', accepted: 'PATH on Tempo testnet or USDC on Base Sepolia' }),
    )
  }
}
