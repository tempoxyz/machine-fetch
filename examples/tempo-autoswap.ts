import { machineFetch } from 'machine-fetch'
import { fromMppx } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)
const mppx = Mppx.create({
  methods: [
    tempo({
      account,
      autoSwap: {
        tokenIn: [ousd],
        slippage: 0.5,
      },
    }),
  ],
  polyfill: false,
})

const fetchPaid = machineFetch({
  payment: fromMppx(mppx),
  policy: { allowedProtocols: ['mpp'], maxAtomicAmount: 250_000n },
})

await fetchPaid('https://api.example.com/tempo-resource')
