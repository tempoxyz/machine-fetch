import { machineFetch } from 'machine-fetch'
import { fromMppx } from 'machine-fetch/mppx'
import { evm, Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const mppx = Mppx.create({
  methods: [tempo({ account, autoSwap: true }), evm({ account })],
  polyfill: false,
})

// Mppx prefers native MPP when offered and pays x402 exact offers with the same EVM method.
const fetchPaid = machineFetch({
  payment: fromMppx(mppx),
  policy: {
    allowedProtocols: ['mpp', 'x402'],
    maxAtomicAmount: 1_000_000n,
  },
})

const response = await fetchPaid('https://api.example.com/paid')
console.log(await response.json())
