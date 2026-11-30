import { Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'
import { ousd, pathusd, usdce } from 'viem/tokens'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const mppx = Mppx.create({
  methods: [
    tempo.charge({
      account,
      // Swaps from OUSD first, then from pathUSD and USDC.e, when the wallet lacks the charge
      // currency. mppx refuses swaps under its spend options (maxPayment, authorize, funders), so
      // the method caps each charge instead.
      autoSwap: { tokenIn: [ousd], slippage: 0.5 },
      currencies: [pathusd, usdce, ousd],
      maxAmount: '0.25',
    }),
  ],
  // mppx pays again whenever a paid retry gets another 402, and `maxAmount` checks each charge
  // alone: pay once per request.
  maxPaymentRetries: 1,
  polyfill: false,
})

await mppx.fetch('https://api.example.com/tempo-resource')
