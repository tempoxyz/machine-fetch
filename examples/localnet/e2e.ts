import { run as crossChain } from '../cross-chain-swap/client.js'
import { failed } from '../shared/runtime.js'
import { run as swap } from '../swap-and-pay/client.js'
import { run as limits } from '../swap-with-limits/client.js'
import { run as x402 } from '../swap-x402/client.js'
import { runLocal } from './setup.js'

await runLocal(async (local) => {
  for (const [name, run] of [
    ['Tempo atomic swap', swap],
    ['Tempo spending limits', limits],
    ['Uniswap + x402', x402],
    ['Cross-chain + x402', crossChain],
  ] as const) {
    console.log(`Running ${name}`)
    await run(local)
  }
  console.log('All four local end-to-end examples passed.')
}).catch(failed)
