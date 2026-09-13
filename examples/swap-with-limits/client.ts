import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { PaymentPolicyError } from 'machine-fetch'
import { mppxFetch } from 'machine-fetch/mppx'
import { tempoDex } from 'machine-fetch/tempo'
import { tempo } from 'mppx/client'
import { Actions } from 'viem/tempo'
import { type Localnet, runLocal } from '../localnet/setup.js'
import { verifyAtomicSwap } from '../localnet/verify.js'
import { failed, printResponse, withServer } from '../shared/runtime.js'
import { tempoServer } from '../shared/tempo-server.js'

/** Proves a real atomic swap succeeds and an over-limit challenge changes no balances. */
export async function run(local: Localnet) {
  const balance = (token: `0x${string}`, account = local.payer.address) =>
    Actions.token.getBalance(local.tempoPayer, { token, account }).then((value) => value.amount)
  const before = await balance(local.ousd)
  const received = await balance(local.payUsd, local.recipient.address)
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
    policy: { maxPayment: { amount: '0.25', currency: 'USD' }, maxSlippageBps: 50 },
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
        assert.equal(await balance(local.ousd), before - 10_000n)
        assert.equal(await balance(local.payUsd, local.recipient.address), received + 10_000n)
        await assert.rejects(fetchPaid(`${origin}/api/expensive`), PaymentPolicyError)
        assert.equal(await balance(local.ousd), before - 10_000n)
        assert.equal(await balance(local.payUsd, local.recipient.address), received + 10_000n)
        console.log('Verified: $1 challenge rejected; no additional OUSD spent or PAY paid.')
      },
    )
  } finally {
    fetchPaid.dispose()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await runLocal(run).catch(failed)
