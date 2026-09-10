import { strict as assert } from 'node:assert'
import { mppxFetch } from 'machine-fetch/mppx'
import { tempo } from 'mppx/client'
import { createClient, type Hex, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions, Addresses, Chain } from 'viem/tempo'

export type RunClientOptions = Readonly<{
  privateKey?: Hex | undefined
  url: string
}>

/** Pays the composed endpoint with faucet-funded PATH on Tempo testnet. */
export async function runClient(options: RunClientOptions): Promise<void> {
  const account = privateKeyToAccount(options.privateKey ?? generatePrivateKey())
  const tempoClient = createClient({
    chain: Chain.testnet,
    pollingInterval: 1_000,
    transport: http(process.env.TEMPO_RPC_URL),
  })

  console.log(`Funding ${account.address} from the Tempo testnet faucet`)
  await Actions.faucet.fundSync(tempoClient, { account, timeout: 30_000 })

  const events: string[] = []
  const fetchPaid = mppxFetch({
    methods: [
      tempo.charge({
        account,
        expectedChainId: Chain.testnet.id,
        getClient: () => tempoClient,
      }),
    ],
    onEvent(event) {
      events.push(event.type)
      if (event.type === 'payment.challenge') {
        assert.equal(event.requirement.protocol, 'mpp')
        assert.equal(event.requirement.method, 'tempo')
        assert.equal(event.requirement.network, `eip155:${Chain.testnet.id}`)
        assert.equal(event.requirement.asset.toLowerCase(), Addresses.pathUsd.toLowerCase())
        assert.equal(event.requirement.amount, 1_000n)
      }
    },
    policy: { maxPayment: 1_000n },
  })

  const response = await fetchPaid(options.url)
  if (!response.ok) throw new Error(`Payment failed: ${response.status} ${await response.text()}`)
  assert.ok(response.headers.get('payment-receipt'), 'Expected an MPP payment receipt')
  assert.deepEqual(events, ['payment.challenge', 'payment.ready'])
  console.log(await response.text())
  console.log('machine-fetch lifecycle: payment.challenge -> payment.ready')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const privateKey = process.env.TEMPO_PRIVATE_KEY as Hex | undefined
  await runClient({
    ...(privateKey ? { privateKey } : {}),
    url: `${process.env.BASE_URL ?? 'http://127.0.0.1:5173'}/api/paid`,
  })
}
