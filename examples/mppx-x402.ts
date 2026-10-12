import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDex } from 'machine-fetch/funders/tempo'
import { evm, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo as tempoChain } from 'viem/chains'
import { ousd } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
// Tempo MPP can spend OUSD via an atomic swap; x402 exact offers use the EVM method. The funder,
// not method-level auto-swap, applies machine-fetch's slippage policy. The limit is in atomic units
// ($1 of a six-decimal stablecoin) because x402 challenges carry no currency metadata to compare a
// USD limit against.
const fetchPaid = mppxFetch({
  methods: [tempo({ account }), evm({ account })],
  funders: [tempoDex({ inputs: [ousd.addresses[tempoChain.id]] })],
  policy: { maxPayment: 1_000_000n, maxSlippageBps: 50 },
})

const response = await fetchPaid('https://api.example.com/paid')
console.log(await response.json())
