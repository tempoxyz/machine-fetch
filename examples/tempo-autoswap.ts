import { MachineFetch } from 'machine-fetch'
import { tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { ousd } from 'viem/tokens'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const fetchPaid = MachineFetch.create({
  methods: [tempo.charge({ account })],
  // pathUSD and USDC swap without configuration; this also spends OUSD, first.
  autoSwap: { tokens: [ousd] },
  maxPayment: { amount: '0.25', currency: 'USD' },
  maxSlippageBps: 50,
})

await fetchPaid('https://api.example.com/tempo-resource')
