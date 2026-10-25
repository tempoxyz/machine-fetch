import assert from 'node:assert/strict'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { MachineFetch } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Receipt } from 'mppx'
import { Mppx, tempo } from 'mppx/client'
import { type Address, createClient, type Hex, http, parseEventLogs } from 'viem'
import { getTransactionReceipt } from 'viem/actions'
import { Abis, Actions, Addresses } from 'viem/tempo'
import { defineToken } from 'viem/tokens'
import { failed, withServer } from './servers/runtime.js'
import { tempoServer } from './servers/tempo-server.js'
import { runLocal } from './setup.js'

// Characterizes upstream behavior on disposable chains; never accepts mainnet RPCs or keys.
const output = process.env.CONFORMANCE_RESULTS
assert(output, 'CONFORMANCE_RESULTS must specify a local output file')
closeSync(openSync(output, 'wx', 0o600))
const results: Record<string, unknown>[] = []
const save = () => writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 })

await runLocal(async (local) => {
  const payerClient = createClient({
    account: local.payer,
    chain: { ...local.tempoChain, feeToken: Addresses.pathUsd },
    transport: http(local.tempoUrl),
  })
  results.push({
    case: 'disposable-wallet-registry',
    networks: [31337, 31338],
    wallets: [
      { role: 'payer', address: local.payer.address },
      { role: 'recipient', address: local.recipient.address },
      { role: 'fixture-maker', address: local.maker.address },
    ],
    keyRetention:
      'Ephemeral payer/recipient; standard public local-only maker mnemonic. Never fund on mainnet.',
  })
  save()
  const balance = async () =>
    (
      await Actions.token.getBalance(local.tempoPayer, {
        token: local.tempoUsdc,
        account: local.payer.address,
      })
    ).amount
  const reset = async (amount: bigint) => {
    const existing = await balance()
    if (existing)
      await Actions.token.transferSync(local.tempoPayer, {
        feeToken: Addresses.pathUsd,
        token: local.tempoUsdc,
        to: local.recipient.address,
        amount: existing,
      })
    if (amount)
      await Actions.token.mintSync(local.tempoMaker, {
        token: local.tempoUsdc,
        to: local.payer.address,
        amount,
      })
    assert.equal(await balance(), amount)
  }
  const request = async (origin: string, inputs: readonly Address[]) => {
    const paid = MachineFetch.create({
      client: MppxFetch.client(
        Mppx.create({
          methods: [
            tempo.charge({
              account: local.payer,
              expectedChainId: 31337,
              getClient: () => payerClient,
            }),
          ],
          polyfill: false,
        }),
        {
          // The local chain has no canonical tokens, so declare the payment token and every input.
          autoSwap: {
            tokens: [...inputs, local.tempoUsdc].map((address) =>
              defineToken({ addresses: { 31337: address }, currency: 'USD', decimals: 6 }),
            ),
          },
        },
      ),
      maxPayment: [{ network: 'eip155:31337', asset: local.tempoUsdc, amount: 10_000n }],
      maxSlippageBps: 50,
    })
    try {
      const response = await paid(`${origin}/api/paid`)
      assert.equal(response.status, 200)
      const hash = Receipt.fromResponse(response).reference as Hex
      const receipt = await getTransactionReceipt(local.tempoPayer, { hash })
      assert.equal(receipt.status, 'success')
      const transfers = parseEventLogs({
        abi: Abis.tip20,
        logs: receipt.logs,
        eventName: 'Transfer',
      })
      const sourceSpent = transfers
        .filter(
          (log) =>
            log.address.toLowerCase() === Addresses.pathUsd &&
            log.args.from.toLowerCase() === local.payer.address.toLowerCase() &&
            log.args.to.toLowerCase() !== Addresses.feeManager,
        )
        .reduce((sum, log) => sum + log.args.amount, 0n)
      return { hash, sourceSpent: sourceSpent.toString() }
    } finally {
      paid.dispose()
    }
  }
  await withServer(
    tempoServer({
      chain: local.tempoChain,
      rpcUrl: local.tempoUrl,
      recipient: local.recipient.address,
      currency: local.tempoUsdc,
    }),
    async (origin) => {
      for (const initial of [0n, 5_000n, 9_999n, 10_000n, 10_001n]) {
        await reset(initial)
        const settlement = await request(origin, [Addresses.pathUsd])
        const expected = initial >= 10_000n ? initial - 10_000n : 0n
        const actual = await balance()
        results.push({
          case: 'only acquire payment shortfall',
          initial: initial.toString(),
          expectedRemaining: expected.toString(),
          actualRemaining: actual.toString(),
          status: actual === expected ? 'PASS' : 'FAIL',
          ...settlement,
        })
        save()
      }
      for (const inputs of [[], [local.tempoUsdc]]) {
        await reset(0n)
        let settlement: Awaited<ReturnType<typeof request>> | undefined
        let failure: unknown
        try {
          settlement = await request(origin, inputs)
        } catch (error) {
          failure = error
        }
        // A strict input allowlist must fail on-chain for lack of funds, not for infrastructure.
        const rejected =
          failure instanceof Error &&
          (failure.name === 'TransactionExecutionError' || /reverted/.test(failure.message))
        results.push({
          case: 'configured inputs exclude pathUSD',
          inputs,
          status: rejected ? 'PASS' : 'FAIL',
          ...(failure instanceof Error ? { failure: failure.name } : {}),
          ...(settlement ?? {}),
        })
        save()
      }
    },
  )
}).catch(failed)
for (const result of results) if (result.status) console.log(JSON.stringify(result))
if (results.some((result) => result.status === 'FAIL')) process.exitCode = 1
