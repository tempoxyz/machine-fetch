import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { NodeListener, Request as ServerRequest } from 'mppx/server'
import { createClient, type Hex, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Chain } from 'viem/tempo'
import { createApp } from './app.js'

export type ServerOptions = Readonly<{
  port?: number | undefined
  recipientPrivateKey?: Hex | undefined
  secretKey?: string | undefined
}>

/** Starts the combined MPP/x402 example server. */
export async function serve(options: ServerOptions = {}): Promise<{
  close(): Promise<void>
  origin: string
  recipient: `0x${string}`
}> {
  const account = privateKeyToAccount(options.recipientPrivateKey ?? generatePrivateKey())
  const tempoClient = createClient({
    chain: Chain.testnet,
    pollingInterval: 1_000,
    transport: http(process.env.TEMPO_RPC_URL),
  })
  const app = createApp({
    getTempoClient: () => tempoClient,
    recipient: account.address,
    secretKey: options.secretKey ?? randomBytes(32).toString('hex'),
  })
  const server = createServer(async (request, response) => {
    try {
      const result = await app(ServerRequest.fromNodeListener(request, response))
      await NodeListener.sendResponse(response, result)
    } catch {
      // Upstream errors can contain payment details; clients only need the failure.
      response.writeHead(500).end('Payment verification or settlement failed')
    }
  })

  await listen(server, options.port ?? 5173)
  const address = server.address() as AddressInfo
  return {
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
    origin: `http://127.0.0.1:${address.port}`,
    recipient: account.address,
  }
}

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = await serve({ port: Number(process.env.PORT ?? 5173) })
  console.log(`Combined payment server: ${server.origin}/api/paid`)
  console.log(`Tempo testnet recipient: ${server.recipient}`)
}
