import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { relayFund } from 'machine-fetch/relay'
import { x402Fetch } from 'machine-fetch/x402'
import { Actions } from 'viem/tempo'
import { type Localnet, runLocal } from '../localnet/setup.js'
import { failed, printResponse, withServer } from '../shared/runtime.js'
import { x402Server } from '../shared/x402-server.js'
import { inventoryRelay } from './relay.js'

/** Relays local OUSD between two real chains, then signs and settles an x402 payment. */
export async function run(local: Localnet) {
  const sourceBalance = async () =>
    (
      await Actions.token.getBalance(local.tempoPayer, {
        token: local.ousd,
        account: local.payer.address,
      })
    ).amount
  const before = await sourceBalance()
  const received = await local.balance(local.usdc, local.recipient.address)
  const inventory = await local.balance(local.usdc, local.maker.address)
  assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
  const source = relayFund({
    from: {
      chainId: local.tempoChain.id,
      network: `eip155:${local.tempoChain.id}`,
      asset: local.ousd,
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
    routes: [inventoryRelay(local)],
    balance: ({ asset, account }) => local.balance(asset, account),
  })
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
    funders: [source],
    policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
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
    assert.equal(await sourceBalance(), before - 100_000n)
    assert.equal(await local.balance(local.usdc, local.maker.address), inventory - 100_000n)
    assert.equal(await local.balance(local.usdc, local.recipient.address), received + 100_000n)
    assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
    console.log('Verified on both chains: OUSD deposited, USDC relayed, x402 payment settled.')
  } finally {
    fetchPaid.dispose()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await runLocal(run).catch(failed)
