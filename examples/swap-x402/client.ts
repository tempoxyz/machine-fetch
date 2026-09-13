import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { evmFund } from 'machine-fetch/evm'
import { x402Fetch } from 'machine-fetch/x402'
import { type Localnet, runLocal } from '../localnet/setup.js'
import { failed, printResponse, withServer } from '../shared/runtime.js'
import { x402Server } from '../shared/x402-server.js'
import { uniswap } from './uniswap.js'

/** Executes a real Uniswap swap and EIP-3009 x402 settlement on the disposable EVM chain. */
export async function run(local: Localnet) {
  assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
  const before = await local.balance(local.source, local.payer.address)
  const received = await local.balance(local.usdc, local.recipient.address)
  const x402 = new x402Client()
    .setSpendControls({
      allowedAssets: [
        {
          network: `eip155:${local.evmChain.id}`,
          asset: local.usdc,
          maxAmountPerPayment: '250000',
        },
      ],
    })
    .register(`eip155:${local.evmChain.id}`, new ExactEvmScheme(local.payer))
  const fetchPaid = x402Fetch(x402, {
    funders: [
      evmFund({
        inputs: [local.sourceToken],
        outputs: [local.outputToken],
        routes: [
          uniswap(500, {
            chainId: local.evmChain.id,
            router: local.router,
            quoter: local.quoter,
            tokenIn: local.source,
            tokenOut: local.usdc,
          }),
        ],
        client: (chainId) => (chainId === local.evmChain.id ? local.evmPayer : undefined),
      }),
    ],
    policy: {
      maxPayment: { amount: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
      deadlineSeconds: 120,
    },
  })
  try {
    await withServer(
      x402Server({
        chain: local.evmChain,
        rpcUrl: local.evmUrl,
        account: local.recipient,
        currency: local.usdc,
      }),
      async (origin) => {
        await printResponse(await fetchPaid(`${origin}/api/paid`))
      },
    )
    const spent = before - (await local.balance(local.source, local.payer.address))
    assert(spent >= 100_000n && spent <= 101_000n)
    assert.equal(await local.balance(local.usdc, local.recipient.address), received + 100_000n)
    assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
    console.log(
      'Verified: Uniswap swap mined; x402 authorization settled; recipient received USDC.',
    )
  } finally {
    fetchPaid.dispose()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await runLocal(run).catch(failed)
