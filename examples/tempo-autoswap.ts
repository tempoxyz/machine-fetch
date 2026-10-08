import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDex } from 'machine-fetch/funders/tempo'
import { tempo } from 'mppx/client'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)
const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  funders: [tempoDex({ inputs: [ousd] })],
  policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
})

await fetchPaid('https://api.example.com/tempo-resource')
