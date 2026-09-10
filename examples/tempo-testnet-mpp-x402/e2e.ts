import { strict as assert } from 'node:assert'
import { evm } from 'mppx/server'
import { Types as X402, Header as X402Header } from 'mppx/x402'
import { createPublicClient, erc20Abi, type Hex, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { Addresses, Chain } from 'viem/tempo'
import { runClient } from './client.js'
import { baseSepoliaUsdc } from './inventory-relay.js'
import { startServer } from './server.js'

const relayPrivateKey = (process.env.RELAY_PRIVATE_KEY ?? process.env.PURL_PRIVATE_KEY) as
  | Hex
  | undefined
if (!relayPrivateKey) throw new Error('RELAY_PRIVATE_KEY is required')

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
  const baseClient = createPublicClient({
    chain: baseSepolia,
    transport: http(process.env.BASE_SEPOLIA_RPC_URL),
  })
  const tempoClient = createPublicClient({
    chain: Chain.testnet,
    transport: http(process.env.TEMPO_RPC_URL),
  })
  const relay = privateKeyToAccount(relayPrivateKey)
  try {
    const [gas, gasPrice, nativeBalance] = await Promise.all([
      baseClient.estimateContractGas({
        account: relay.address,
        address: baseSepoliaUsdc,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [server.recipient, 1_000n],
      }),
      baseClient.getGasPrice(),
      baseClient.getBalance({ address: relay.address }),
    ])
    if (nativeBalance < (gas * gasPrice * 120n) / 100n) throw new Error('insufficient gas')
  } catch (cause) {
    throw new Error(
      `Inventory relay ${relay.address} cannot transfer Base Sepolia USDC; fund its Base Sepolia ETH gas balance`,
      { cause },
    )
  }
  const relayPathBefore = await tempoClient.readContract({
    address: Addresses.pathUsd,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [relay.address],
  })
  const balanceBefore = await baseClient.readContract({
    address: baseSepoliaUsdc,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [server.recipient],
  })
  await runClient({ relayPrivateKey, url })
  const relayPathAfter = await tempoClient.readContract({
    address: Addresses.pathUsd,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [relay.address],
  })
  assert.equal(relayPathAfter - relayPathBefore, 1_000n)
  const expectedBalance = balanceBefore + 1_000n
  let balanceAfter = balanceBefore
  for (let attempt = 0; balanceAfter < expectedBalance && attempt < 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    balanceAfter = await baseClient.readContract({
      address: baseSepoliaUsdc,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [server.recipient],
    })
  }
  assert.equal(balanceAfter - balanceBefore, 1_000n)
  console.log('End-to-end PATH -> inventory relay -> Base Sepolia x402 payment succeeded')
} finally {
  await server.close()
}
