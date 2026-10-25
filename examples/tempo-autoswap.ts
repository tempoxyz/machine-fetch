import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { ousd } from 'viem/tokens'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const mppx = Mppx.create({ methods: [tempo.charge({ account })], polyfill: false })
const fetchPaid = MachineFetch.create({
  // pathUSD and USDC swap without configuration; this also spends OUSD, first.
  client: MppxFetch.client(mppx, { autoSwap: { tokens: [ousd] } }),
  maxPayment: { value: '0.25', currency: 'USD' },
  maxSlippageBps: 50,
})

await fetchPaid('https://api.example.com/tempo-resource')
