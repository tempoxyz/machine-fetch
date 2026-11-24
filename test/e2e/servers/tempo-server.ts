import { randomBytes } from 'node:crypto'
import { Store } from 'mppx'
import { Mppx, tempo } from 'mppx/server'
import { type Account, type Address, type Chain, createClient, http } from 'viem'
import { tempo as chain } from 'viem/chains'
import { Addresses } from 'viem/tempo'
import { addressFromEnv, redact } from './runtime.js'

/** Creates two local paid endpoints on the configured Tempo chain, with different prices. */
export function tempoServer(
  options: {
    chain?: Chain
    rpcUrl?: string
    recipient?: Address
    currency?: Address
    feePayer?: Account
  } = {},
) {
  const network = options.chain ?? chain
  const client = createClient({
    chain: network,
    pollingInterval: 50,
    transport: http(options.rpcUrl ?? process.env.TEMPO_RPC_URL),
  })
  const methods = tempo.charge({
    currency: options.currency ?? Addresses.pathUsd,
    feePayer: options.feePayer,
    recipient: options.recipient ?? addressFromEnv('RECIPIENT_ADDRESS'),
    getClient: () => client,
    // One process serves each test server, so replay protection can stay in memory.
    store: Store.memory(),
  })
  const payments = Mppx.create({
    methods: [
      methods.map((method) => ({
        ...method,
        verify: redact(method.verify),
        ...(method.broadcast ? { broadcast: redact(method.broadcast) } : {}),
        ...(method.validate ? { validate: redact(method.validate) } : {}),
      })),
    ],
    secretKey: randomBytes(32).toString('hex'),
  })
  const cheap = payments.tempo.charge({ amount: '0.01', chainId: network.id })
  const expensive = payments.tempo.charge({ amount: '1', chainId: network.id })
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    if (path !== '/api/paid' && path !== '/api/expensive')
      return new Response('Not found', { status: 404 })
    const result = await (path === '/api/paid' ? cheap : expensive)(request)
    if (result.status === 402) return result.challenge
    return result.withReceipt(Response.json({ data: 'Paid with a Tempo stablecoin' }))
  }
}
