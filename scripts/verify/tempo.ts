import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PaymentPolicyError } from 'machine-fetch'
import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDex } from 'machine-fetch/funders/tempo'
import { Receipt } from 'mppx'
import { tempo } from 'mppx/client'
import {
  type Address,
  createClient,
  decodeFunctionData,
  type Hex,
  http,
  type PrivateKeyAccount,
  parseEventLogs,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { getBlockNumber, getChainId, getTransactionReceipt } from 'viem/actions'
import { tempo as chain } from 'viem/chains'
import { Abis, Actions, Addresses } from 'viem/tempo'
import { withServer } from '../../test/e2e/servers/runtime.js'
import { tempoServer } from '../../test/e2e/servers/tempo-server.js'

import { saveFailure, withRunLock } from './tempo-state.js'

// Opt-in live verification. Keys and persistent debit reservations stay outside the repository.
const registryPath = process.env.WALLET_REGISTRY
assert(registryPath, 'WALLET_REGISTRY must identify the private wallet registry')
const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
  wallets: { role: string; address: Address; keystore: string; passwordFile: string }[]
}
const payer = registry.wallets.find((wallet) => wallet.role === 'payer')
const merchant = registry.wallets.find((wallet) => wallet.role === 'merchant')
assert(payer && merchant)
const payerAddress = payer.address
const merchantAddress = merchant.address
const token = '0x20c0000000000000000000006a37da5c996874be' as const
const pathUsd = Addresses.pathUsd
const usdc = '0x20C000000000000000000000b9537d11c60E8b50' as const
const directory = dirname(registryPath)
const lockPath = join(directory, 'mainnet-run.lock')
await withRunLock(lockPath, async () => {
  const ledgerPath = join(directory, 'mainnet-ledger.json')
  type Reservation = { id: number; case: string; maximumDebit: string }
  type Ledger = { limit: string; reservations: Reservation[] }
  let ledger: Ledger
  try {
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Ledger
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    ledger = { limit: '1000000', reservations: [] }
  }
  assert.equal(ledger.limit, '1000000')
  let results: Record<string, unknown>[]
  try {
    results = JSON.parse(readFileSync(join(directory, 'mainnet-results.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    results = []
  }
  assert(
    !results.some((result) => result.status === 'FAIL' && Number(result.signatures) > 0),
    'A previous signed failure requires reconciliation before another live run',
  )
  const save = () => {
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 })
    writeFileSync(
      join(directory, 'mainnet-results.json'),
      `${JSON.stringify(results, null, 2)}\n`,
      {
        mode: 0o600,
      },
    )
  }
  let decrypted: string
  try {
    decrypted = execFileSync(
      'cast',
      ['wallet', 'decrypt-keystore', 'keystore.json', '--keystore-dir', dirname(payer.keystore)],
      {
        env: {
          ...process.env,
          CAST_UNSAFE_PASSWORD: readFileSync(payer.passwordFile, 'utf8').trim(),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).toString()
  } catch {
    throw new Error('Keystore decryption failed; upstream output suppressed')
  }
  const key = decrypted.match(/0x[0-9a-fA-F]{64}/)?.[0] as Hex | undefined
  assert(key, 'Keystore decryption failed')
  const signer = privateKeyToAccount(key)
  assert.equal(signer.address.toLowerCase(), payer.address.toLowerCase())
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
      assert.equal(decoded.args[1], 10_000n)
      const feeBound = (tx.gas * tx.maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n
      assert(feeBound > 0n && feeBound <= 1_000n, 'Fee maximum exceeds $0.001')
      const maximumDebit = 10_000n + feeBound
      const reserved = ledger.reservations.reduce(
        (sum, entry) => sum + BigInt(entry.maximumDebit),
        0n,
      )
      assert(reserved + maximumDebit <= BigInt(ledger.limit), 'Cumulative $1 budget exhausted')
      ledger.reservations.push({
        id: ledger.reservations.length + 1,
        case: currentCase,
        maximumDebit: maximumDebit.toString(),
      })
      save()
      signed++
      return signer.signTransaction(transaction, options)
    },
  }
  const client = createClient({
    account,
    chain: chain.extend({ feeToken: token }),
    transport: http('https://rpc.tempo.xyz'),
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
      results.push({
        case: name,
        status: 'PASS',
        before,
        after: await snapshot(),
        signatures: signed - initialSigned,
      })
    } catch (error) {
      // Upstream errors can contain signed transaction bytes. Retain only bounded categories.
      const failure = {
        case: name,
        status: 'FAIL',
        error: error instanceof Error ? error.name : 'UnknownError',
        before,
        signatures: signed - initialSigned,
      }
      results.push(failure)
      await saveFailure(failure, save, snapshot)
      process.exitCode = 1
    }
    save()
    console.log(`${results.at(-1)?.status}: ${name}`)
  }

  async function main() {
    assert.equal(await getChainId(client), 4217)
    results.push({ case: 'initial-state', chainId: 4217, token, ...(await snapshot()) })
    for (const output of [pathUsd, usdc] as const) {
      try {
        const quote = await Actions.dex.getBuyQuote(client, {
          tokenIn: token,
          tokenOut: output,
          amountOut: 10_000n,
        })
        results.push({
          case: 'OUSD-swap-quote',
          output,
          amountIn: quote.toString(),
          status: 'QUOTED',
        })
      } catch {
        results.push({
          case: 'OUSD-swap-quote',
          output,
          status: 'BLOCKED',
          reason: 'Mainnet exact-output quote reverted; inspect read-only RPC evidence',
        })
      }
    }
    const events: string[] = []
    const fetchPaid = mppxFetch({
      methods: [
        tempo.charge({
          account,
          expectedChainId: 4217,
          expectedRecipients: [merchantAddress],
          getClient: () => client,
        }),
      ],
      funders: [tempoDex({ inputs: [token], outputs: [token, pathUsd, usdc] })],
      policy: { maxPayment: { amount: '0.01', currency: 'USD' }, maxSlippageBps: 50 },
      maxPaymentRetries: 1,
      onEvent(event) {
        events.push(event.type)
      },
    })
    const app = tempoServer({
      recipient: merchantAddress,
      currency: token,
      rpcUrl: 'https://rpc.tempo.xyz',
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
        await check('over-limit price rejects before signing with unchanged balances', async () => {
          const before = await snapshot()
          const start = signed
          await assert.rejects(fetchPaid(`${origin}/api/expensive`), PaymentPolicyError)
          assert.equal(signed, start)
          const after = await snapshot()
          assert.equal(before.payer, after.payer)
          assert.equal(before.merchant, after.merchant)
        })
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
              results.push({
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
                    log.args.amount === 10_000n,
                ),
              )
              const after = await snapshot()
              assert.equal(BigInt(after.merchant) - BigInt(initial.merchant), 10_000n)
              const debit = BigInt(initial.payer) - BigInt(after.payer)
              assert(debit >= 10_000n && debit <= 11_000n)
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
          rpcUrl: 'https://rpc.tempo.xyz',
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
    save()
  }

  await main()
}).catch(() => {
  console.error(
    'Mainnet verification stopped; inspect sanitized results and reconcile reservations before retrying.',
  )
  process.exitCode = 1
})
