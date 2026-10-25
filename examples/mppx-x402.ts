import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { evm, Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { ousd, usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
// Tempo MPP can spend OUSD via an atomic swap; x402 exact offers use the EVM method. Machine-fetch,
// not method-level auto-swap, applies its slippage policy to the swap.
const mppx = Mppx.create({
  methods: [tempo.charge({ account }), evm({ account })],
  polyfill: false,
})
const fetchPaid = MachineFetch.create({
  client: MppxFetch.client(mppx, { autoSwap: { tokens: [ousd] } }),
  // Tempo stablecoins are known; USDC's configured metadata lets the same USD limit check x402
  // offers on Base, which no funder resolves.
  maxPayment: { value: '1', currency: 'USD' },
  tokens: [usdc],
  maxSlippageBps: 50,
})

const response = await fetchPaid('https://api.example.com/paid')
console.log(await response.json())
