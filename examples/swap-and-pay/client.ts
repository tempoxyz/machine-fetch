import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { mppxFetch } from 'machine-fetch/mppx'
import { tempoDex } from 'machine-fetch/tempo'
import { tempo } from 'mppx/client'
import { Actions } from 'viem/tempo'
import { type Localnet, runLocal } from '../localnet/setup.js'
import { verifyAtomicSwap } from '../localnet/verify.js'
import { failed, printResponse, withServer } from '../shared/runtime.js'
import { tempoServer } from '../shared/tempo-server.js'

/** Swaps local OUSD into PAY and proves that the API recipient received payment. */
export async function run(local: Localnet) {
  const before = await Actions.token.getBalance(local.tempoPayer, {
    token: local.ousd,
    account: local.payer.address,
  })
  const received = await Actions.token.getBalance(local.tempoPayer, {
    token: local.payUsd,
    account: local.recipient.address,
  })
  assert.equal(
    (
      await Actions.token.getBalance(local.tempoPayer, {
        token: local.payUsd,
        account: local.payer.address,
      })
    ).amount,
    0n,
  )
  const fetchPaid = mppxFetch({
    methods: [
      tempo.charge({
        account: local.payer,
        expectedChainId: local.tempoChain.id,
        getClient: () => local.tempoPayer,
      }),
    ],
    funders: [
      tempoDex({ chainId: local.tempoChain.id, inputs: [local.ousd], outputs: [local.payUsd] }),
    ],
    policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
  })
  try {
    await withServer(
      tempoServer({
        chain: local.tempoChain,
        rpcUrl: local.tempoUrl,
        recipient: local.recipient.address,
        currency: local.payUsd,
      }),
      async (origin) => {
        const response = await fetchPaid(`${origin}/api/paid`)
        await verifyAtomicSwap(local, response)
        await printResponse(response)
      },
    )
    assert.equal(
      (
        await Actions.token.getBalance(local.tempoPayer, {
          token: local.ousd,
          account: local.payer.address,
        })
      ).amount,
      before.amount - 10_000n,
    )
    assert.equal(
      (
        await Actions.token.getBalance(local.tempoPayer, {
          token: local.payUsd,
          account: local.recipient.address,
        })
      ).amount,
      received.amount + 10_000n,
    )
    console.log('Verified on local Tempo: OUSD spent, PAY received.')
  } finally {
    fetchPaid.dispose()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await runLocal(run).catch(failed)
