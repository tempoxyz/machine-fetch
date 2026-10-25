import { MppxFetch } from 'machine-fetch/mppx'
import { evm, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { base, tempo as tempoChain } from 'viem/chains'
import { ousd, pathusd, usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
// Tempo MPP can spend OUSD via an atomic swap; x402 exact offers use the EVM method. Machine-fetch,
// not method-level auto-swap, applies its slippage policy to the swap. Asset limits ($1 of each
// six-decimal stablecoin) apply to every payment, including x402 offers that no funder resolves.
const fetchPaid = MppxFetch.create({
  methods: [tempo.charge({ account }), evm({ account })],
  autoSwap: { tokens: [ousd] },
  maxPayment: [
    {
      network: `eip155:${tempoChain.id}`,
      asset: pathusd.addresses[tempoChain.id],
      amount: 1_000_000n,
    },
    { network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount: 1_000_000n },
  ],
  maxSlippageBps: 50,
})

const response = await fetchPaid('https://api.example.com/paid')
console.log(await response.json())
