import { mppxFetch } from 'machine-fetch/mppx'
import { tempo } from 'mppx/client'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)
const fetchPaid = mppxFetch({
  methods: [
    tempo({
      account,
      autoSwap: {
        tokenIn: [ousd],
        slippage: 0.5,
      },
    }),
  ],
  policy: { maxPayment: 250_000n },
})

await fetchPaid('https://api.example.com/tempo-resource')
