import { machineFetch } from 'machine-fetch'
import { fromMppx } from 'machine-fetch/mppx'
import { evm, Mppx, tempo } from 'mppx/client'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)
const mppx = Mppx.create({
  methods: [tempo({ account, autoSwap: { tokenIn: [ousd], slippage: 0.5 } }), evm({ account })],
  polyfill: false,
})

// Tempo MPP can spend OUSD via an atomic swap; x402 exact offers use the EVM method.
const fetchPaid = machineFetch({
  payment: fromMppx(mppx),
  policy: {
    allowedProtocols: ['mpp', 'x402'],
    maxAtomicAmount: 1_000_000n,
  },
})

const response = await fetchPaid('https://api.example.com/paid')
console.log(await response.json())
