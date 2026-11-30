import { Budget, evm, Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
// One mppx client pays Tempo MPP offers with its tempo method and x402 exact offers with its evm
// method, under one set of limits mppx enforces before signing. Add `MppxFunder.from` to its
// `funders` to fund payments first, as in cross-chain-mppx.ts.
const mppx = Mppx.create({
  methods: [tempo.charge({ account }), evm({ account })],
  // Tempo stablecoins are known; USDC's configured metadata lets the same USD limit count x402
  // offers on Base.
  tokens: [usdc(base.id)],
  maxPayment: { value: '1', currency: 'USD' },
  authorize: Budget.create({ total: { value: '10', currency: 'USD' } }),
  // Pays once per request: mppx otherwise pays each new 402 a paid retry gets, up to three times.
  maxPaymentRetries: 1,
  polyfill: false,
})

const response = await mppx.fetch('https://api.example.com/paid')
console.log(await response.json())
