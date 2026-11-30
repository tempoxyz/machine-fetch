import { strict as assert } from 'node:assert'
import { MppxFunder } from 'machine-fetch/mppx'
import { MemoryStore } from 'machine-fetch/stores'
import { evm, Mppx } from 'mppx/client'
import { createClient, type Hex, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions, Chain } from 'viem/tempo'
import { baseUsdc, relay } from './inventory-relay.js'

/** Configuration for the full testnet client flow. */
export type ClientOptions = Readonly<{
  privateKey?: Hex | undefined
  relayPrivateKey: Hex
  url: string
}>

/** Relays faucet-funded PATH into Base Sepolia USDC, then pays the x402 offer. */
export async function run(options: ClientOptions): Promise<void> {
  const privateKey = options.privateKey ?? generatePrivateKey()
  const account = privateKeyToAccount(privateKey)
  const tempoClient = createClient({
    account,
    chain: Chain.testnet,
    pollingInterval: 1_000,
    transport: http(process.env.TEMPO_RPC_URL),
  })

  console.log(`Funding ${account.address} from the Tempo testnet faucet`)
  await Actions.faucet.fundSync(tempoClient, { account, timeout: 30_000 })

  const funder = relay({
    // Faucet-funded demo only; use a persistent store and a persisted operation ID for restart
    // recovery.
    operations: MemoryStore.create(),
    payerPrivateKey: privateKey,
    relayPrivateKey: options.relayPrivateKey,
  })
  // Generate the payment's ID once and persist it before paying, such as with the order in your
  // database; after a crash, retry under the saved ID with a durable operation store so funding
  // resumes instead of running twice. This faucet demo keeps operations in memory, so it only logs it.
  const operationId = crypto.randomUUID()
  const funded = MppxFunder.from({
    funders: [funder],
    payer: account.address,
    operationId: () => operationId,
    deadlineMs: 90_000,
    maxSlippageBps: 0,
  })
  const events: string[] = []
  const mppx = Mppx.create({
    methods: [evm({ account, currencies: [evm.assets.baseSepolia.USDC] })],
    maxPayment: [{ network: 'eip155:84532', asset: baseUsdc, amount: 1_000n }],
    funders: [
      {
        async fund(requirement, context) {
          assert.equal(requirement.protocol, 'x402')
          assert.equal(requirement.network, 'eip155:84532')
          assert.equal(requirement.asset.toLowerCase(), baseUsdc.toLowerCase())
          assert.equal(requirement.amount, 1_000n)
          await funded.fund(requirement, context)
          events.push('funding.complete')
        },
      },
    ],
    // Funds and signs one payment per request, as the operation ID above assumes.
    maxPaymentRetries: 1,
    polyfill: false,
  })
  mppx.onChallengeReceived(() => void events.push('payment.challenge'))
  mppx.onCredentialCreated(() => void events.push('payment.ready'))
  mppx.onPaymentFailed(() => void events.push('payment.failed'))

  console.log(`Paying under operation ${operationId}`)
  const response = await mppx.fetch(options.url)
  if (!response.ok) throw new Error(`Payment failed: ${response.status} ${await response.text()}`)
  assert.ok(response.headers.get('payment-receipt'), 'Expected an MPP payment receipt')
  assert.deepEqual(events, ['payment.challenge', 'funding.complete', 'payment.ready'])
  console.log(await response.text())
  console.log('payment lifecycle: payment.challenge -> funding.complete -> payment.ready')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const privateKey = process.env.TEMPO_PRIVATE_KEY as Hex | undefined
  const relayPrivateKey = process.env.RELAY_PRIVATE_KEY as Hex | undefined
  if (!relayPrivateKey) throw new Error('RELAY_PRIVATE_KEY is required')
  await run({
    ...(privateKey ? { privateKey } : {}),
    relayPrivateKey,
    url: `${process.env.BASE_URL ?? 'http://127.0.0.1:5173'}/api/paid`,
  })
}
