import { MachineFetch } from 'machine-fetch'
import { TempoDexFunder } from 'machine-fetch/tempo'
import { tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo as tempoChain } from 'viem/chains'
import { ousd } from 'viem/tokens'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const fetchPaid = MachineFetch.create({
  methods: [tempo.charge({ account })],
  funders: [TempoDexFunder.create({ preferredInputs: [ousd.addresses[tempoChain.id]] })],
  policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
})

await fetchPaid('https://api.example.com/tempo-resource')
