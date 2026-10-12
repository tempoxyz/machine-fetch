import assert from 'node:assert/strict'
import { PaymentPolicyError } from 'machine-fetch'
import type { Address } from 'viem'
import { Actions, Addresses } from 'viem/tempo'
import { run as crossChain } from '../../examples/cross-chain-swap/client.js'
import { run as swap } from '../../examples/swap-and-pay/client.js'
import { run as limits } from '../../examples/swap-with-limits/client.js'
import { run as x402 } from '../../examples/swap-x402/client.js'
import { fundingState } from '../fixtures/cross-chain.js'
import { inventoryRelay } from './relay.js'
import { failed, printResponse, withServer } from './servers/runtime.js'
import { tempoServer } from './servers/tempo-server.js'
import { x402Server } from './servers/x402-server.js'
import { runLocal } from './setup.js'
import { verifyAtomicSwap } from './verify.js'

await runLocal(async (local) => {
  const tempoBalance = (token: Address = Addresses.pathUsd, account = local.payer.address) =>
    Actions.token.getBalance(local.tempoPayer, { token, account }).then(({ amount }) => amount)
  const scenarios = {
    async 'swap-and-pay'() {
      await payTempo(swap)
    },
    async 'swap-with-limits'() {
      await payTempo(limits, true)
    },
    async 'swap-x402'() {
      const before = await local.balance(local.source, local.payer.address)
      await payEvm((url) =>
        x402(
          local.evmPayer,
          {
            chainId: local.evmChain.id,
            router: local.router,
            quoter: local.quoter,
            tokenIn: local.source,
            tokenOut: local.usdc,
          },
          url,
        ),
      )
      const spent = before - (await local.balance(local.source, local.payer.address))
      assert(spent >= 100_000n && spent <= 101_000n)
    },
    async 'cross-chain-swap'() {
      const before = await tempoBalance()
      const inventory = await local.balance(local.usdc, local.maker.address)
      await payEvm((url) =>
        crossChain(
          local.payer,
          {
            from: {
              chainId: local.tempoChain.id,
              network: `eip155:${local.tempoChain.id}`,
              asset: Addresses.pathUsd,
              account: local.payer.address,
              currency: 'USD',
              decimals: 6,
            },
            to: {
              chainId: local.evmChain.id,
              network: `eip155:${local.evmChain.id}`,
              asset: local.usdc,
              account: local.payer.address,
              currency: 'USD',
              decimals: 6,
            },
            ...fundingState(),
            routes: [inventoryRelay(local)],
            balance: ({ asset, account }) => local.balance(asset, account),
          },
          url,
        ),
      )
      assert(before - (await tempoBalance()) >= 100_000n)
      assert.equal(await local.balance(local.usdc, local.maker.address), inventory - 100_000n)
    },
  }
  async function payTempo(run: typeof swap, reject = false) {
    assert.equal(await tempoBalance(local.tempoUsdc), 0n)
    const before = await tempoBalance()
    const received = await tempoBalance(local.tempoUsdc, local.recipient.address)
    await withServer(
      tempoServer({
        chain: local.tempoChain,
        rpcUrl: local.tempoUrl,
        recipient: local.recipient.address,
        currency: local.tempoUsdc,
      }),
      async (origin) => {
        const response = await run(local.tempoPayer, local.tempoUsdc, `${origin}/api/paid`)
        await verifyAtomicSwap(local, response)
        await printResponse(response)
        assert(before - (await tempoBalance()) >= 10_000n)
        assert.equal(
          await tempoBalance(local.tempoUsdc, local.recipient.address),
          received + 10_000n,
        )
        assert.equal(await tempoBalance(local.tempoUsdc), 0n)
        if (reject) {
          const balances = [
            await tempoBalance(),
            await tempoBalance(local.tempoUsdc, local.recipient.address),
          ]
          await assert.rejects(
            run(local.tempoPayer, local.tempoUsdc, `${origin}/api/expensive`),
            PaymentPolicyError,
          )
          assert.deepEqual(
            [await tempoBalance(), await tempoBalance(local.tempoUsdc, local.recipient.address)],
            balances,
          )
          console.log('Verified policy rejection without a payment.')
        }
      },
    )
  }
  async function payEvm(run: (url: string) => Promise<Response>) {
    assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
    const received = await local.balance(local.usdc, local.recipient.address)
    await withServer(
      x402Server({
        chain: local.evmChain,
        rpcUrl: local.evmUrl,
        account: local.recipient,
        currency: local.usdc,
      }),
      async (origin) => {
        await printResponse(await run(`${origin}/api/paid`))
      },
    )
    assert.equal(await local.balance(local.usdc, local.recipient.address), received + 100_000n)
    assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
  }
  const selected = process.argv[2]
  if (selected && !(selected in scenarios)) throw new Error('Unknown example')
  for (const [name, run] of Object.entries(scenarios)) {
    if (selected && selected !== name) continue
    console.log(`Running ${name}`)
    await run()
    console.log(`Verified ${name}.`)
  }
}).catch(failed)
