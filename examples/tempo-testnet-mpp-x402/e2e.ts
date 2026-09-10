import { strict as assert } from 'node:assert'
import { evm } from 'mppx/server'
import { Types as X402, Header as X402Header } from 'mppx/x402'
import { Chain } from 'viem/tempo'
import { runClient } from './client.js'
import { startServer } from './server.js'

const server = await startServer({ port: 0 })

try {
  const url = `${server.origin}/api/paid`
  const challenge = await fetch(url)
  assert.equal(challenge.status, 402)

  const authenticate = challenge.headers.get('www-authenticate')
  const paymentRequired = challenge.headers.get(X402.paymentRequiredHeader)
  assert.match(authenticate ?? '', /method="tempo"/)
  assert.ok(paymentRequired, 'Expected an x402 Payment-Required header')
  const x402 = X402Header.decodePaymentRequired(paymentRequired)
  assert.equal(x402.accepts[0]?.network, evm.assets.baseSepolia.USDC.network)
  assert.equal(
    x402.accepts[0]?.asset.toLowerCase(),
    evm.assets.baseSepolia.USDC.address.toLowerCase(),
  )

  console.log(`Verified composed offers: PATH on Tempo ${Chain.testnet.id} and Base Sepolia USDC`)
  await runClient({ url })
  console.log('End-to-end Tempo testnet payment succeeded')
} finally {
  await server.close()
}
