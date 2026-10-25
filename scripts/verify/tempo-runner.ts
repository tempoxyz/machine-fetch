import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MachineFetch, Policy } from 'machine-fetch'
import { MppxFetch } from 'machine-fetch/mppx'
import { Receipt } from 'mppx'
import { Mppx, tempo } from 'mppx/client'
import {
  type Address,
  createClient,
  decodeFunctionData,
  formatUnits,
  type Hex,
  http,
  type PrivateKeyAccount,
  parseEventLogs,
} from 'viem'
import { getBlockNumber, getChainId, getTransactionReceipt } from 'viem/actions'
import { Abis, Actions, Addresses } from 'viem/tempo'
import { defineToken } from 'viem/tokens'
import { withServer } from '../../test/e2e/servers/runtime.js'
import { tempoServer } from '../../test/e2e/servers/tempo-server.js'
import { chains } from './chains.js'
import { ledgerFileName, loadLedger, reserveDebit, tempoFeeMicroUsd } from './ledger.js'
import { errorSummary } from './relay-diagnostics.js'
import { runLockFileName, saveFailure, withRunLock } from './run-state.js'
import { read, save } from './store.js'
import { loadAccount, type WalletRecord } from './wallets.js'

const token = chains[4217].ousd
const pathUsd = Addresses.pathUsd
const usdc = chains[4217].usdc
const paymentAmount = 10_000n // OUSD per paid request ($0.01).
const maxFee = 1_000n // Per payment transaction ($0.001).

/** One persisted outcome; a later outcome replaces an earlier one with the same case ID. */
type Result = { case: string; [key: string]: unknown }

/**
 * Runs the opt-in Tempo mainnet payment verification. Importing this module has no side effects;
 * keys and debit reservations stay outside the repository.
 */
export async function verifyTempo() {
  const registryPath = process.env.WALLET_REGISTRY
  assert(registryPath, 'WALLET_REGISTRY must identify the private wallet registry')
  const registry = read<{ wallets: WalletRecord[] }>(registryPath)
  const payer = registry.wallets.find((wallet) => wallet.role === 'payer')
  const merchant = registry.wallets.find((wallet) => wallet.role === 'merchant')
  assert(payer && merchant)
  const payerAddress = payer.address
  const merchantAddress = merchant.address
  const directory = dirname(registryPath)
  await withRunLock(join(directory, runLockFileName), async () => {
    const ledgerPath = join(directory, ledgerFileName)
    const ledger = loadLedger(ledgerPath, process.env.MAX_TOTAL_MICROUSD)
    const resultsPath = join(directory, 'mainnet-results.json')
    let results = existsSync(resultsPath) ? read<Result[]>(resultsPath) : []
    assert(
      !results.some((result) => result.status === 'FAIL' && Number(result.signatures) > 0),
      'A previous signed failure requires reconciliation before another live run',
    )
    const record = (result: Result) => {
      results = [...results.filter((entry) => entry.case !== result.case), result]
    }
    const saveResults = () => save(resultsPath, results)
    const signer = loadAccount(payer)
    let currentCase = ''
    let signed = 0
    const account: PrivateKeyAccount = {
      ...signer,
      async signTransaction(transaction, options) {
        const tx = transaction as unknown as {
          chainId: number
          feeToken: Address
          gas: bigint
          maxFeePerGas: bigint
          calls: { to: Address; data: Hex; value?: bigint }[]
          validBefore: number
          feePayer?: unknown
          authorizationList?: unknown
        }
        assert.equal(tx.chainId, 4217)
        assert.equal(tx.feeToken.toLowerCase(), token.toLowerCase())
        assert(!tx.feePayer && !tx.authorizationList)
        assert(tx.validBefore <= Math.floor(Date.now() / 1000) + 60)
        assert.equal(tx.calls.length, 1, 'This run only permits direct payments')
        const call = tx.calls[0]
        assert(call)
        assert.equal(call.to.toLowerCase(), token.toLowerCase())
        assert(!call.value)
        const decoded = decodeFunctionData({ abi: Abis.tip20, data: call.data })
        assert(decoded.functionName === 'transfer' || decoded.functionName === 'transferWithMemo')
        assert.equal(decoded.args[0].toLowerCase(), merchantAddress.toLowerCase())
        assert.equal(decoded.args[1], paymentAmount)
        const fee = tempoFeeMicroUsd(tx.gas, tx.maxFeePerGas)
        assert(fee > 0n && fee <= maxFee, 'Fee maximum exceeds $0.001')
        reserveDebit(ledgerPath, ledger, currentCase, paymentAmount + fee)
        signed++
        return signer.signTransaction(transaction, options)
      },
    }
    const client = createClient({
      account,
      chain: chains[4217].chain,
      transport: http(chains[4217].rpc),
    })
    const balance = async (asset: Address, address: Address) =>
      (await Actions.token.getBalance(client, { token: asset, account: address })).amount
    const snapshot = async () => ({
      payer: (await balance(token, payerAddress)).toString(),
      merchant: (await balance(token, merchantAddress)).toString(),
      block: (await getBlockNumber(client)).toString(),
    })

    async function check(name: string, run: () => Promise<void>) {
      if (results.some((result) => result.case === name && result.status === 'PASS')) return
      currentCase = name
      const before = await snapshot()
      const initialSigned = signed
      try {
        await run()
        record({
          case: name,
          status: 'PASS',
          before,
          after: await snapshot(),
          signatures: signed - initialSigned,
        })
      } catch (error) {
        // Upstream errors can contain signed transaction bytes. Retain only bounded categories.
        const failure: Result = {
          case: name,
          status: 'FAIL',
          errors: errorSummary(error),
          before,
          signatures: signed - initialSigned,
        }
        record(failure)
        await saveFailure(failure, saveResults, snapshot)
        process.exitCode = 1
      }
      saveResults()
      console.log(`${results.at(-1)?.status}: ${name}`)
    }

    async function main() {
      assert.equal(await getChainId(client), 4217)
      record({ case: 'initial-state', chainId: 4217, token, ...(await snapshot()) })
      for (const output of [pathUsd, usdc] as const) {
        const id = `OUSD swap quote to ${output}`
        try {
          const quote = await Actions.dex.getBuyQuote(client, {
            tokenIn: token,
            tokenOut: output,
            amountOut: paymentAmount,
          })
          record({ case: id, output, amountIn: quote.toString(), status: 'QUOTED' })
        } catch (error) {
          record({
            case: id,
            output,
            status: 'BLOCKED',
            errors: errorSummary(error),
            reason: 'Mainnet exact-output quote failed; errors distinguish reverts from RPC faults',
          })
        }
      }
      const events: string[] = []
      const fetchPaid = MachineFetch.create({
        client: MppxFetch.client(
          Mppx.create({
            methods: [
              tempo.charge({
                account,
                expectedChainId: 4217,
                expectedRecipients: [merchantAddress],
                getClient: () => client,
              }),
            ],
            polyfill: false,
          }),
          {
            autoSwap: {
              tokens: [defineToken({ addresses: { 4217: token }, currency: 'USD', decimals: 6 })],
            },
            maxPaymentRetries: 1,
          },
        ),
        maxPayment: { value: formatUnits(paymentAmount, 6), currency: 'USD' },
        maxSlippageBps: 50,
        onPaymentRequired: () => void events.push('payment.challenge'),
        onFundingComplete: () => void events.push('funding.complete'),
        onPaymentReady: () => void events.push('payment.ready'),
        onPaymentFailed: () => void events.push('payment.failed'),
      })
      const app = tempoServer({
        recipient: merchantAddress,
        currency: token,
        rpcUrl: chains[4217].rpc,
      })
      await withServer(
        async (request) =>
          new URL(request.url).pathname === '/free' ? new Response('free') : app(request),
        async (origin) => {
          await check('free response passes through without signing', async () => {
            const start = signed
            assert.equal(await (await fetchPaid(`${origin}/free`)).text(), 'free')
            assert.equal(signed, start)
          })
          await check('raw fetch returns unpaid 402 without signing', async () => {
            const start = signed
            assert.equal((await fetchPaid.raw(`${origin}/api/paid`)).status, 402)
            assert.equal(signed, start)
          })
          await check(
            'over-limit price rejects before signing with unchanged balances',
            async () => {
              const before = await snapshot()
              const start = signed
              await assert.rejects(fetchPaid(`${origin}/api/expensive`), Policy.PaymentPolicyError)
              assert.equal(signed, start)
              const after = await snapshot()
              assert.equal(before.payer, after.payer)
              assert.equal(before.merchant, after.merchant)
            },
          )
          await check('pre-aborted request creates no signature', async () => {
            const start = signed
            await assert.rejects(async () =>
              fetchPaid(`${origin}/api/paid`, { signal: AbortSignal.abort() }),
            )
            assert.equal(signed, start)
          })
          for (const method of ['GET', 'POST']) {
            await check(
              `OUSD direct ${method}: exact cap, receipt, merchant delivery, bounded fee`,
              async () => {
                const initial = await snapshot()
                const eventStart = events.length
                const response = await fetchPaid(
                  `${origin}/api/paid`,
                  method === 'POST' ? { method, body: 'verification' } : undefined,
                )
                assert.equal(response.status, 200)
                const hash = Receipt.fromResponse(response).reference as Hex
                const receipt = await getTransactionReceipt(client, { hash })
                record({
                  case: `${method} settlement`,
                  hash,
                  block: receipt.blockNumber.toString(),
                  receiptStatus: receipt.status,
                })
                assert.equal(receipt.status, 'success')
                const transfers = parseEventLogs({
                  abi: Abis.tip20,
                  logs: receipt.logs,
                  eventName: 'Transfer',
                })
                assert(
                  transfers.some(
                    (log) =>
                      log.address.toLowerCase() === token &&
                      log.args.to.toLowerCase() === merchantAddress.toLowerCase() &&
                      log.args.amount === paymentAmount,
                  ),
                )
                const after = await snapshot()
                assert.equal(BigInt(after.merchant) - BigInt(initial.merchant), paymentAmount)
                const debit = BigInt(initial.payer) - BigInt(after.payer)
                assert(debit >= paymentAmount && debit <= paymentAmount + maxFee)
                assert.deepEqual(events.slice(eventStart), ['payment.challenge', 'payment.ready'])
              },
            )
            if (process.exitCode) break
          }
        },
      )
      for (const output of [pathUsd, usdc] as const) {
        await withServer(
          tempoServer({
            recipient: merchantAddress,
            currency: output,
            rpcUrl: chains[4217].rpc,
          }),
          async (origin) => {
            await check(`unavailable OUSD route to ${output} rejects without signing`, async () => {
              const start = signed
              const before = await snapshot()
              await assert.rejects(fetchPaid(`${origin}/api/paid`))
              assert.equal(signed, start)
              assert.equal((await snapshot()).payer, before.payer)
            })
          },
        )
      }
      fetchPaid.dispose()
      saveResults()
    }

    await main()
  })
}
