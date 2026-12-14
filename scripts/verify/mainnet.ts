import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { MachineFetch } from 'machine-fetch'
import { type CrossChain, CrossChainFunder, RelayProtocolRoute } from 'machine-fetch/cross-chain'
import type { Evm } from 'machine-fetch/evm'
import { MppxFunder } from 'machine-fetch/mppx'
import { X402Fetch } from 'machine-fetch/x402'

import { evm, Mppx } from 'mppx/client'
import {
  type Address,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  erc20Abi,
  fallback,
  formatUnits,
  type Hex,
  http,
  type PrivateKeyAccount,
  parseAbi,
  zeroAddress,
} from 'viem'
import { prepareTransactionRequest, sendTransaction, waitForTransactionReceipt } from 'viem/actions'
import { estimateL1Fee } from 'viem/op-stack'
import { withServer } from '../../test/e2e/servers/runtime.js'
import { x402Server } from '../../test/e2e/servers/x402-server.js'
import { type ChainId, chainIds, chains, isChainId } from './chains.js'
import {
  assertCapacity,
  ledgerFileName,
  loadLedger,
  nativeFeeMicroUsd,
  reserveDebit,
  tempoFeeMicroUsd,
} from './ledger.js'
import {
  type MatrixCase,
  type MatrixReport,
  recordStage,
  runMatrix,
  selectCases,
} from './matrix.js'
import { errorSummary } from './relay-diagnostics.js'
import { canResumeFunding, canRetryCase, canUseRunDirectory } from './relay-retry.js'
import { quoteRejection, readSettledBalance } from './relay-rpc.js'
import { authorizationEvents, verifySettlement } from './relay-settlement.js'
import { gasBudget, sendBounded } from './relay-submit.js'
import { relayCalls } from './relay-validation.js'
import { runLockFileName, withRunLock } from './run-state.js'
import { read, save, stringify } from './store.js'
import { loadAccount, type WalletRecord } from './wallets.js'

const baseUsdc = chains[8453].usdc

// Real-money amounts and caps, in micro-USD unless noted.
const paymentAmount = 10_000n // Base USDC per paid request ($0.01).
const roundtripOutbound = 50_000n // OUSD bridged Tempo to Base.
const roundtripReturn = 10_000n // OUSD bridged back Base to Tempo.
const baseGasTopup = 1_000_000_000_000n // Wei of Base gas per gas top-up.
const maxSourceDebit = 250_000n // Source token per Relay route.
const maxTempoGasPerCall = 2_000n
const maxEvmGasPerCall = 250_000n // Payer's whole native balance at the fixed ETH valuation.
const maxMerchantGas = 20_000n // Merchant's whole native balance at the fixed ETH valuation.
const tempoFeeAllowance = 4_000n // Fee declared to the funder for a Tempo-origin quote.
const quoteValiditySeconds = 25 // Tempo source-transaction and accepted-quote expiry.
const receiptTimeoutMs = 60_000
const logPageBlocks = 500n // Base's public RPC limits eth_getLogs to 500 blocks per request.
const quoteAmounts = ['10000', '50000'] // Exact outputs allowed for read-only quote cases.
// Funding limits for payments and top-ups; maxPayment applies only to payments.
const fundingLimits = { maxSlippageBps: 50, deadlineMs: 120_000 }
const policy = {
  maxPayment: [{ network: 'eip155:8453', asset: baseUsdc, amount: paymentAmount }],
  ...fundingLimits,
}

const bytes32 = /^0x[0-9a-fA-F]{64}$/
const defaultRunDir = 'relay'

function loadMatrix() {
  const matrix = JSON.parse(
    readFileSync(fileURLToPath(new URL('./relay-matrix.json', import.meta.url)), 'utf8'),
  ) as { version: number; cases: MatrixCase[] }
  assert.equal(matrix.version, 1)
  return matrix
}

/** Runner phase recorded with every event and failed case. */
type Phase =
  | 'initializing'
  | 'check-existing-case'
  | 'recover-settled-payment'
  | 'start'
  | 'validate-quote'
  | 'prepare-source-transaction'
  | 'submit-source-transaction'
  | 'wait-source-receipt'
  | 'poll-relay-status'
  | 'verify-destination-receipt'
  | 'verify-topup-balance'
  | 'paid-fetch'
  | 'authorize-payment'
  | 'verify-paid-http-response'
  | 'verify-merchant-balance'
  | 'verify-payment-events'
  | 'load-chain-metadata'
  | `verify-chain-${ChainId}`
  | 'read-only-quote'
  | 'matrix-scheduling'
  | 'matrix-case-start'

/** Runs the opt-in funded verification suite; importing this module has no side effects. */
export async function verify() {
  const registryFile = process.env.WALLET_REGISTRY
  assert(registryFile, 'WALLET_REGISTRY required')
  const root = dirname(registryFile)
  await withRunLock(join(root, runLockFileName), async () => {
    const runDir = resolve(root, process.env.RELAY_RUN_DIR || defaultRunDir)
    const ledgerFile = join(root, ledgerFileName)
    const ledger = loadLedger(ledgerFile, process.env.MAX_TOTAL_MICROUSD)
    const matrix = loadMatrix()
    const stateFile = join(runDir, 'results.json')
    assert(
      canUseRunDirectory({
        recordedCases: existsSync(stateFile)
          ? Object.keys(read<Record<string, unknown>>(stateFile))
          : [],
        reservedCases: ledger.reservations.map((entry) => entry.case),
        fundedCases: matrix.cases.filter((entry) => !entry.readOnly).map(({ id }) => id),
      }),
      'Relay reservations exist; set RELAY_RUN_DIR to their run directory',
    )
    mkdirSync(runDir, { recursive: true, mode: 0o700 })
    const registry = read<{ wallets: WalletRecord[] }>(registryFile)
    const record = (role: string) => {
      const wallet = registry.wallets.find((w) => w.role === role)
      assert(wallet)
      return wallet
    }
    const payer = record('payer')
    const merchant = record('merchant')
    const payerKey = loadAccount(payer)
    const merchantKey = loadAccount(merchant)
    const publicClient = (id: number) => {
      assert(isChainId(id), 'Unregistered chain')
      return createPublicClient({
        chain: chains[id].chain,
        transport:
          id === 8453
            ? fallback(
                [
                  http(process.env.BASE_READ_RPC_URL ?? chains[id].rpc, { retryCount: 1 }),
                  http(chains[id].fallbackRpc, { retryCount: 1 }),
                ],
                { shouldThrow: () => false },
              )
            : http(chains[id].rpc),
        pollingInterval: 1_000,
      })
    }
    const asset = (
      chainId: ChainId,
      token: Address = chains[chainId].ousd,
      address: Address = payer.address,
    ): Evm.TokenAccount => ({
      owner: address,
      asset: token,
      chainId,
      network: `eip155:${chainId}`,
      decimals: token === zeroAddress ? 18 : 6,
      currency: token === zeroAddress ? 'ETH' : 'USD',
    })
    const settlementBlocks = new Map<string, bigint>()
    const balanceKey = (account: Evm.TokenAccount) =>
      `${account.chainId}:${account.asset.toLowerCase()}:${account.owner.toLowerCase()}`
    async function balance(account: Evm.TokenAccount) {
      const client = publicClient(account.chainId)
      const readBalance = (blockNumber?: bigint) =>
        account.asset === zeroAddress
          ? client.getBalance({
              address: account.owner,
              ...(blockNumber === undefined ? {} : { blockNumber }),
            })
          : client.readContract({
              address: account.asset,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [account.owner],
              ...(blockNumber === undefined ? {} : { blockNumber }),
            })
      const minimumBlock = settlementBlocks.get(balanceKey(account))
      return minimumBlock === undefined
        ? readBalance()
        : readSettledBalance({
            minimumBlock,
            head: () => client.getBlockNumber({ cacheTime: 0 }),
            read: readBalance,
            pause: () => new Promise((resolve) => setTimeout(resolve, 500)),
          })
    }

    let phase: Phase = 'initializing'
    let activeCase = ''
    let trackingWork = false
    type CaseResult = { status: string; [key: string]: unknown }
    const state = existsSync(stateFile) ? read<Record<string, CaseResult>>(stateFile) : {}
    const matrixReportFile = join(runDir, 'matrix-results.json')
    const matrixReport: MatrixReport = existsSync(matrixReportFile)
      ? read<MatrixReport>(matrixReportFile)
      : { version: 1, cases: {}, history: [] }
    assert.equal(matrixReport.version, 1)

    function log(event: string, details: Record<string, unknown> = {}) {
      const entry = {
        at: new Date().toISOString(),
        case: activeCase || 'setup',
        phase,
        event,
        ...details,
      }
      const line = JSON.stringify(entry)
      console.log(line)
      appendFileSync(join(runDir, 'progress.jsonl'), `${line}\n`, { mode: 0o600 })
      recordStage(matrixReport, activeCase || 'setup', phase, event, details, entry.at)
      save(matrixReportFile, matrixReport)
      if (trackingWork && state[activeCase]?.status === 'RUNNING') {
        state[activeCase] = { ...state[activeCase], status: 'RUNNING', phase }
        save(stateFile, state)
      }
    }
    const statuses = new Map<string, string>()
    const resumeOnlyCases = new Set<string>()

    function reserve(amount: bigint, caseId = activeCase) {
      const reserved = reserveDebit(ledgerFile, ledger, caseId, amount)
      log('budget.reserved', {
        debitMicroUsd: amount.toString(),
        reservedMicroUsd: reserved.toString(),
        remainingMicroUsd: (BigInt(ledger.limit) - reserved).toString(),
      })
    }
    async function feeBound(chain: number, address: Address) {
      if (chain === 4217) return tempoFeeAllowance
      return nativeFeeMicroUsd(await publicClient(chain).getBalance({ address }))
    }
    let relayChains: { id: number; protocol?: { v2?: { depository?: Address } } }[] = []
    function depository(chainId: number) {
      const value = relayChains.find((chain) => chain.id === chainId)?.protocol?.v2?.depository
      assert(value)
      return value
    }
    /**
     * Signs one source call within the saved gas fee. Books the debit and the transaction under the
     * request's operation ID, which names its case, since `activeCase` can move on while this awaits.
     */
    async function sendCall(
      chainId: ChainId,
      call: { to: Address; data: Hex; value: bigint },
      inputDebit: bigint,
      {
        operationId,
        signal,
        budget,
      }: { operationId: string; signal: AbortSignal; budget: { remaining: bigint } },
    ) {
      phase = 'prepare-source-transaction'
      log('transaction.preparing', { chainId, inputDebit: inputDebit.toString() })
      const wallet = createWalletClient({
        account: payerKey,
        chain: chains[chainId].chain,
        transport: http(chains[chainId].rpc),
      })
      const { hash, gasUsd } = await sendBounded({
        prepare: () =>
          prepareTransactionRequest(
            wallet,
            chainId === 4217
              ? ({
                  account: payerKey,
                  calls: [call],
                  nonceKey: 'expiring',
                  validBefore: Math.floor(Date.now() / 1000) + quoteValiditySeconds,
                } as never)
              : { account: payerKey, ...call },
          ),
        // Tempo charges the fee token; Base adds its L1 data fee to native execution gas.
        cost: async ({ gas = 0n, maxFeePerGas = 0n }) =>
          chainId === 4217
            ? tempoFeeMicroUsd(gas, maxFeePerGas)
            : gas * maxFeePerGas +
              (chainId === 8453 ? await estimateL1Fee(wallet, { account: payerKey, ...call }) : 0n),
        async debit({ gas = 0n, maxFeePerGas = 0n }) {
          const gasUsd =
            chainId === 4217
              ? tempoFeeMicroUsd(gas, maxFeePerGas)
              : await feeBound(chainId, payer.address)
          assert(gasUsd <= (chainId === 4217 ? maxTempoGasPerCall : maxEvmGasPerCall))
          return gasUsd
        },
        budget,
        signal,
        reserve: (gasUsd) => reserve(inputDebit + gasUsd, operationId),
        send: (prepared) => {
          phase = 'submit-source-transaction'
          return sendTransaction(wallet, { ...prepared, account: payerKey } as never)
        },
      })
      const path = join(runDir, 'source-transactions.json')
      const transactions = existsSync(path) ? read<unknown[]>(path) : []
      transactions.push({ case: operationId, chainId, hash, inputDebit, maximumGasUsd: gasUsd })
      save(path, transactions)
      log('transaction.submitted', { chainId, hash })
      phase = 'wait-source-receipt'
      const receipt = await waitForTransactionReceipt(wallet, { hash, timeout: receiptTimeoutMs })
      log('transaction.receipt', {
        chainId,
        hash,
        status: receipt.status,
        block: receipt.blockNumber.toString(),
      })
      assert.equal(receipt.status, 'success')
      log('stage.passed')
      return hash
    }
    function makeRoute(useDepositAddress = false) {
      return RelayProtocolRoute.create({
        useDepositAddress,
        async guarantees({ quote, request }) {
          phase = 'validate-quote'
          log('quote.validating', {
            fromChain: request.from.chainId,
            toChain: request.to.chainId,
            amountOut: request.amountOut.toString(),
            amountIn: quote.details?.currencyIn?.amount,
          })
          relayCalls(quote, request, depository(request.from.chainId), useDepositAddress)
          log('stage.passed')
          const gas =
            request.from.chainId === 4217
              ? tempoFeeAllowance
              : await publicClient(request.from.chainId).getBalance({
                  address: request.from.owner,
                })
          return {
            maxAmountIn: BigInt(quote.details?.currencyIn?.amount ?? '0'),
            expiresAt: Math.min(request.deadlineAt, Date.now() + quoteValiditySeconds * 1_000),
            fees: [
              {
                kind: 'gas' as const,
                network: request.from.network,
                asset: request.from.chainId === 4217 ? chains[4217].ousd : zeroAddress,
                amount: gas,
                includedInAmountIn: false,
              },
            ],
          }
        },
        async submit({ quote, limits, request }) {
          assert(
            !resumeOnlyCases.has(activeCase),
            'Recovery must never submit a new source deposit',
          )
          const calls = relayCalls(
            quote,
            request,
            depository(request.from.chainId),
            useDepositAddress,
          )
          const input = BigInt(quote.details?.currencyIn?.amount ?? '0')
          assert(input <= maxSourceDebit, 'SOURCE_DEBIT_LIMIT')
          const source = request.from.chainId
          assert(isChainId(source), 'Unregistered chain')
          const gasPerCall =
            source === 4217 ? maxTempoGasPerCall : await feeBound(source, request.from.owner)
          assertCapacity(ledger, input + gasPerCall * BigInt(calls.length))
          const budget = {
            remaining: gasBudget(
              limits,
              request,
              source === 4217 ? chains[4217].ousd : zeroAddress,
            ),
          }
          for (const [index, call] of calls.entries()) {
            request.signal.throwIfAborted()
            await sendCall(
              source,
              call,
              index === calls.length - 1 ? BigInt(quote.details?.currencyIn?.amount ?? '0') : 0n,
              { operationId: request.operationId, signal: request.signal, budget },
            )
          }
          const reference = quote.steps?.find((step) => step.requestId)?.requestId
          assert(reference)
          return { reference }
        },
        async status(operation, { signal }) {
          phase = 'poll-relay-status'
          const reference = operation.reference ?? operation.quote.reference
          const response = await fetch(
            `https://api.relay.link/intents/status/v3?requestId=${encodeURIComponent(reference)}`,
            { signal },
          )
          if (!response.ok) log('relay.status-http-error', { httpStatus: response.status })
          assert(response.ok)
          const result = (await response.json()) as {
            status: string
            txHashes?: Hex[]
            originChainId?: number
            destinationChainId?: number
          }
          const knownStatuses = [
            'success',
            'refund',
            'failure',
            'waiting',
            'depositing',
            'pending',
            'submitted',
            'delayed',
          ]
          const providerStatus = knownStatuses.includes(result.status)
            ? result.status
            : 'unrecognized'
          if (statuses.get(operation.id) !== providerStatus) {
            statuses.set(operation.id, providerStatus)
            log('relay.status', { reference, status: providerStatus })
          }
          save(join(runDir, `${operation.id}-status.json`), {
            status: providerStatus,
            txHashes: (result.txHashes ?? []).filter((hash) => bytes32.test(hash)).slice(0, 20),
            originChainId: operation.request.from.chainId,
            destinationChainId: operation.request.to.chainId,
          })
          if (result.status === 'success') {
            assert(result.txHashes?.length, 'Relay success requires a destination receipt')
            phase = 'verify-destination-receipt'
            for (const hash of result.txHashes ?? []) {
              assert(bytes32.test(hash))
              log('destination.receipt-check', { chainId: operation.request.to.chainId, hash })
              const receipt = await publicClient(
                operation.request.to.chainId,
              ).waitForTransactionReceipt({ hash, timeout: receiptTimeoutMs })
              log('destination.receipt', {
                hash,
                status: receipt.status,
                block: receipt.blockNumber.toString(),
              })
              assert.equal(receipt.status, 'success')
              const key = balanceKey(operation.request.to)
              const floor = settlementBlocks.get(key) ?? 0n
              settlementBlocks.set(key, receipt.blockNumber > floor ? receipt.blockNumber : floor)
              log('stage.passed')
            }
            return { status: 'completed' }
          }
          if (result.status === 'refund') return { status: 'refunded' }
          if (result.status === 'failure') return { status: 'actionRequired' }
          assert(
            ['waiting', 'depositing', 'pending', 'submitted', 'delayed'].includes(result.status),
          )
          return { status: 'pending' }
        },
      })
    }
    const operationFile = (id: string) => {
      assert(/^[a-z0-9-]+$/.test(id))
      return join(runDir, `${id}-operation.json`)
    }
    const operations = {
      get(id: string) {
        const file = operationFile(id)
        return existsSync(file) ? read<CrossChain.Operation>(file) : undefined
      },
      list() {
        const operations = readdirSync(runDir)
          .filter((name) => name.endsWith('-operation.json'))
          .map((name) => read<CrossChain.Operation>(join(runDir, name)))
        return { operations, errors: [] }
      },
      claim(operation: CrossChain.Operation) {
        try {
          writeFileSync(operationFile(operation.id), stringify(operation), {
            flag: 'wx',
            mode: 0o600,
          })
          return true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
          throw error
        }
      },
      setReference(id: string, reference: string) {
        const operation = read<CrossChain.Operation>(operationFile(id))
        assert(!operation.reference || operation.reference === reference)
        save(operationFile(id), { ...operation, reference })
      },
    }
    function funding(from: Evm.TokenAccount, to: Evm.TokenAccount, useDepositAddress = false) {
      return CrossChainFunder.create({
        from,
        to,
        routes: [makeRoute(useDepositAddress)],
        balance,
        operations,
        timeoutMs: 15_000,
        pollIntervalMs: 1_000,
      })
    }
    type RecordedAuthorization = { case: string; nonce: Hex }
    async function recoverSettlement(name: string, knownHash?: Hex) {
      const authorizations = read<RecordedAuthorization[]>(
        join(runDir, 'payment-authorizations.json'),
      ).filter((entry) => entry.case === name)
      assert.equal(authorizations.length, 1, 'Expected one recorded authorization')
      const authorization = authorizations[0]
      assert(authorization)
      const client = publicClient(8453)
      const savedFile = join(runDir, `${name}-settlement.json`)
      const suppliedHash =
        process.env.RESUME_CASE === name ? process.env.SETTLEMENT_TX_HASH : undefined
      let hash =
        knownHash ?? (existsSync(savedFile) ? read<{ hash: Hex }>(savedFile).hash : suppliedHash)
      if (!hash) {
        const operation = operations.get(name)
        assert(operation)
        const status = read<{ txHashes: Hex[] }>(join(runDir, `${name}-status.json`))
        const bridgeHash = status.txHashes[0]
        assert(bridgeHash)
        const bridgeReceipt = await client.getTransactionReceipt({ hash: bridgeHash })
        const head = await client.getBlockNumber()
        for (let from = bridgeReceipt.blockNumber; from <= head; from += logPageBlocks) {
          const last = from + logPageBlocks - 1n
          const to = last < head ? last : head
          log('payment.authorization-search', {
            fromBlock: from.toString(),
            toBlock: to.toString(),
          })
          const matches: readonly { transactionHash: Hex }[] = await client.getContractEvents({
            address: baseUsdc,
            abi: authorizationEvents,
            eventName: 'AuthorizationUsed',
            args: { authorizer: payer.address, nonce: authorization.nonce },
            fromBlock: from,
            toBlock: to,
          })
          assert(matches.length <= 1, 'Multiple authorization events require reconciliation')
          if (matches[0]) {
            hash = matches[0].transactionHash
            break
          }
        }
      }
      assert(hash && bytes32.test(hash), 'Invalid settlement transaction hash')
      const settlementHash = hash as Hex
      log('payment.settlement-receipt-check', { hash: settlementHash })
      const receipt = await client.getTransactionReceipt({ hash: settlementHash })
      verifySettlement(receipt, {
        token: baseUsdc,
        payer: payer.address,
        merchant: merchant.address,
        nonce: authorization.nonce,
        amount: paymentAmount,
      })
      save(savedFile, { hash: settlementHash, blockNumber: receipt.blockNumber })
      return {
        hash: settlementHash,
        blockNumber: receipt.blockNumber,
        amount: paymentAmount.toString(),
      }
    }
    async function run(name: string, work: () => Promise<unknown>) {
      if (state[name]?.status === 'PASS') {
        console.log(`SKIP passed: ${name}`)
        return
      }
      activeCase = name
      phase = 'check-existing-case'
      const previous = state[name]
      if (previous?.status === 'FAIL' && previous.phase === 'verify-merchant-balance') {
        phase = 'recover-settled-payment'
        const evidence = await recoverSettlement(name)
        const progress = readFileSync(join(runDir, 'progress.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { case: string; event: string; status?: number })
        assert(
          progress.some(
            (entry) =>
              entry.case === name &&
              entry.event === 'payment.http-response' &&
              entry.status === 200,
          ),
        )
        state[name] = {
          status: 'PASS',
          evidence,
          previousFailure: previous,
          recovered: true,
          eventSequence: 'Not retained by original run',
        }
        save(stateFile, state)
        log('case.recovered-settlement', { hash: evidence.hash, amount: evidence.amount })
        return
      }
      const transactionsFile = join(runDir, 'source-transactions.json')
      const transactions = existsSync(transactionsFile)
        ? read<{ case: string; inputDebit: bigint; maximumGasUsd: bigint }[]>(transactionsFile)
        : []
      const hasOperation = existsSync(operationFile(name))
      const caseReservations = ledger.reservations.filter((entry) => entry.case === name)
      const caseTransactions = transactions.filter((entry) => entry.case === name)
      const retryable = canRetryCase({
        status: previous?.status,
        hasOperation,
        hasReservation: caseReservations.length > 0,
        hasTransaction: caseTransactions.length > 0,
      })
      let resumed = false
      if (previous && !retryable) {
        const authorizationsFile = join(runDir, 'payment-authorizations.json')
        const recovery = {
          name,
          status: previous.status,
          phase: previous.phase,
          hasOperation,
          authorizationCount: existsSync(authorizationsFile)
            ? read<RecordedAuthorization[]>(authorizationsFile).filter(
                (entry) => entry.case === name,
              ).length
            : 0,
          reservationDebits: caseReservations.map((entry) => BigInt(entry.maximumDebit)),
          sourceDebits: caseTransactions.map((entry) => entry.inputDebit + entry.maximumGasUsd),
        }
        const isTopup = [
          'base-merchant-gas',
          'base-payer-gas',
          'tempo-to-base-ousd',
          'base-deposit-to-tempo',
        ].includes(name)
        assert(
          isTopup || canResumeFunding(recovery),
          'Saved payment evidence requires manual reconciliation',
        )
        const operation = operations.get(name)
        assert(operation && operation.id === name)
        if (!isTopup) {
          assert.equal(operation.request.to.owner.toLowerCase(), payer.address.toLowerCase())
          assert.equal(operation.request.to.chainId, 8453)
          assert.equal(operation.request.to.asset.toLowerCase(), baseUsdc)
        }
        assert('maxAmountIn' in operation.quote && 'fees' in operation.quote)
        const result = await makeRoute().status(
          { ...operation, quote: operation.quote },
          { signal: AbortSignal.timeout(receiptTimeoutMs) },
        )
        assert.equal(result.status, 'completed', 'Existing bridge is not completed')
        const available = await balance(operation.request.to)
        if (!isTopup)
          assert(available >= paymentAmount, 'Recovered payment balance is insufficient')
        resumeOnlyCases.add(name)
        resumed = true
        log('case.reconciled', {
          available: available.toString(),
          reference: operation.reference ?? operation.quote.reference,
        })
      }
      assert(!previous || retryable || resumed, 'Reconcile a failed live case before retrying it')
      if (retryable || resumed) {
        const historyFile = join(runDir, 'validation-retry-history.json')
        const history = existsSync(historyFile) ? read<unknown[]>(historyFile) : []
        history.push({ case: name, previous, retriedAt: new Date().toISOString() })
        save(historyFile, history)
      }
      phase = 'start'
      log('case.started')
      state[name] = { status: 'RUNNING', phase }
      save(stateFile, state)
      trackingWork = true
      try {
        const evidence = await work()
        state[name] = { status: 'PASS', evidence }
        save(stateFile, state)
        log('case.passed')
      } catch (error) {
        state[name] = {
          status: 'FAIL',
          phase,
          errors: errorSummary(error),
        }
        save(stateFile, state)
        throw error
      } finally {
        trackingWork = false
      }
    }
    async function topup(
      name: string,
      to: Evm.TokenAccount,
      amount: bigint,
      from = asset(4217),
      depositAddress = false,
    ): Promise<undefined> {
      await run(name, async () => {
        const targetFile = join(runDir, `${name}-target.json`)
        const before = await balance(to)
        const snapshot = existsSync(targetFile)
          ? read<{ target: bigint }>(targetFile)
          : { target: before + amount }
        if (!existsSync(targetFile)) {
          assert(!existsSync(operationFile(name)), 'Top-up recovery requires its original target')
          save(targetFile, { ...snapshot, before, from, to })
        }
        const funder = funding(from, to, depositAddress)
        const receipt = await funder.ensureBalance({
          minimum: snapshot.target,
          target: snapshot.target,
          operationId: activeCase,
          ...fundingLimits,
          sameCurrencyOnly: from.currency === to.currency,
        })
        phase = 'verify-topup-balance'
        const after = await balance(to)
        log('topup.balance', { after: after.toString(), target: snapshot.target.toString() })
        assert(after >= snapshot.target)
        log('stage.passed')
        return { before, after, receipt }
      })
    }
    const authorizationAbi = parseAbi([
      'function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)',
    ])
    const guardedMerchant: PrivateKeyAccount = {
      ...merchantKey,
      async signTransaction(tx, options) {
        assert.equal(tx.chainId, 8453)
        assert.equal(tx.to?.toLowerCase(), baseUsdc)
        assert(!tx.value && tx.data)
        const decoded = decodeFunctionData({ abi: authorizationAbi, data: tx.data })
        assert.equal(decoded.args[0].toLowerCase(), payer.address.toLowerCase())
        assert.equal(decoded.args[1].toLowerCase(), merchant.address.toLowerCase())
        assert.equal(decoded.args[2], paymentAmount)
        const gas = await feeBound(8453, merchant.address)
        assert(gas <= maxMerchantGas)
        reserve(gas)
        return merchantKey.signTransaction(tx, options)
      },
    }
    const guardedPayer: PrivateKeyAccount = {
      ...payerKey,
      async signTypedData(data) {
        const domain = data.domain as { chainId: number; verifyingContract: Address }
        assert.equal(Number(domain.chainId), 8453)
        assert.equal(domain.verifyingContract.toLowerCase(), baseUsdc)
        const message = data.message as { from: string; to: string; value: bigint }
        assert.equal(message.from.toLowerCase(), payer.address.toLowerCase())
        assert.equal(message.to.toLowerCase(), merchant.address.toLowerCase())
        assert.equal(BigInt(message.value), paymentAmount)
        phase = 'authorize-payment'
        log('payment.authorizing', { amount: paymentAmount.toString(), chainId: 8453 })
        reserve(paymentAmount)
        const authorization = data.message as {
          nonce: Hex
          validAfter: bigint
          validBefore: bigint
        }
        assert(bytes32.test(authorization.nonce))
        const authorizationsFile = join(runDir, 'payment-authorizations.json')
        const authorizations = existsSync(authorizationsFile)
          ? read<unknown[]>(authorizationsFile)
          : []
        authorizations.push({
          case: activeCase,
          chainId: 8453,
          token: baseUsdc,
          payer: payer.address,
          recipient: merchant.address,
          amount: paymentAmount.toString(),
          nonce: authorization.nonce,
          validAfter: BigInt(authorization.validAfter).toString(),
          validBefore: BigInt(authorization.validBefore).toString(),
        })
        save(authorizationsFile, authorizations)
        return payerKey.signTypedData(data)
      },
    }
    async function payment(adapter: 'mppx' | 'x402'): Promise<undefined> {
      await run(`${adapter}-relay-payment`, async () => {
        const from = asset(4217)
        const to = asset(8453, baseUsdc)
        const funder = funding(from, to)
        const events: string[] = []
        const fetchPaid = (): { paid: typeof fetch; dispose?: () => void } => {
          if (adapter === 'x402') {
            const paid = MachineFetch.create({
              client: X402Fetch.client(
                new x402Client().register('eip155:8453', new ExactEvmScheme(guardedPayer)),
              ),
              funders: [funder],
              ...policy,
              onPaymentRequired: () => void events.push('payment.challenge'),
              onFundingComplete: () => void events.push('funding.complete'),
              onPaymentReady: () => void events.push('payment.ready'),
              onPaymentFailed: () => void events.push('payment.failed'),
            })
            return {
              // The case name is the operation ID, so a rerun reconciles instead of funding again.
              paid: (input, init) => paid(input, { ...init, operationId: activeCase }),
              dispose: () => paid.dispose(),
            }
          }
          // mppx enforces maxPayment and pays; MppxFunder funds before it signs.
          const funded = MppxFunder.from({
            funders: [funder],
            payer: guardedPayer.address,
            // The case name is the operation ID, so a rerun reconciles instead of funding again.
            operationId: () => activeCase,
            ...fundingLimits,
          })
          const mppx = Mppx.create({
            methods: [evm({ account: guardedPayer, currencies: [evm.assets.base.USDC] })],
            maxPayment: policy.maxPayment,
            funders: [
              {
                async fund(requirement, context) {
                  await funded.fund(requirement, context)
                  events.push('funding.complete')
                },
              },
            ],
            maxPaymentRetries: 1,
            polyfill: false,
          })
          mppx.onChallengeReceived(() => void events.push('payment.challenge'))
          mppx.onCredentialCreated(() => void events.push('payment.ready'))
          mppx.onPaymentFailed(() => void events.push('payment.failed'))
          return { paid: mppx.fetch }
        }
        const { paid, dispose } = fetchPaid()
        const initialBlock = await publicClient(8453).getBlockNumber()
        const initial = await publicClient(8453).readContract({
          address: baseUsdc,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [merchant.address],
          blockNumber: initialBlock,
        })
        let settlement: { hash: Hex; blockNumber: bigint } | undefined
        try {
          await withServer(
            x402Server({
              account: guardedMerchant,
              amount: formatUnits(paymentAmount, 6),
              rpcUrl: chains[8453].rpc,
              authorization: { name: 'USD Coin', version: '2' },
              onSubmitted: (hash) => save(join(runDir, `${activeCase}-settlement.json`), { hash }),
              onSettlement: (receipt) => {
                settlement = receipt
                save(join(runDir, `${activeCase}-settlement.json`), receipt)
              },
            }),
            async (origin) => {
              phase = 'paid-fetch'
              const result = await paid(`${origin}/api/paid`)
              phase = 'verify-paid-http-response'
              log('payment.http-response', { status: result.status })
              assert.equal(result.status, 200, 'Paid endpoint did not return HTTP 200')
              log('stage.passed')
            },
          )
        } finally {
          dispose?.()
        }
        phase = 'verify-merchant-balance'
        assert(settlement, 'Server must provide a settlement receipt')
        const verified = await recoverSettlement(activeCase, settlement.hash)
        assert.equal(verified.hash, settlement.hash)
        const after = await publicClient(8453).readContract({
          address: baseUsdc,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [merchant.address],
          blockNumber: settlement.blockNumber,
        })
        log('payment.balance-check', {
          initial: initial.toString(),
          after: after.toString(),
          initialBlock: initialBlock.toString(),
          settlementBlock: settlement.blockNumber.toString(),
        })
        assert.equal(after - initial, paymentAmount)
        log('stage.passed')
        phase = 'verify-payment-events'
        log('payment.events', { events })
        assert.deepEqual(events, ['payment.challenge', 'funding.complete', 'payment.ready'])
        return { initial, after, events }
      })
    }
    async function main() {
      const mode = process.argv[2] ?? 'all'
      const requested = process.env.MATRIX_CASES?.split(',')
        .map((id) => id.trim())
        .filter(Boolean)
      assert(
        ['all', 'payments', 'base-roundtrip', 'diagnostics', 'quotes'].includes(mode),
        'Unknown matrix group',
      )
      const selected =
        requested ??
        matrix.cases
          .filter((entry) => mode === 'all' || entry.group === mode)
          .map((entry) => entry.id)
      assert(selected.length > 0, 'Empty matrix selection')
      selectCases(matrix.cases, selected)
      const reportFile = matrixReportFile
      const report = matrixReport
      report.definition = matrix.cases
      for (const entry of matrix.cases) {
        if (!report.cases[entry.id])
          report.cases[entry.id] = {
            status:
              state[entry.id]?.status === 'PASS'
                ? 'PASS'
                : state[entry.id]
                  ? 'RECOVERY_REQUIRED'
                  : 'PENDING',
            attempts: 0,
          }
        report.stages ??= {}
        report.stages[entry.id] ??= {}
        const stageResults = report.stages[entry.id]
        assert(stageResults)
        for (const stage of entry.stages ?? []) {
          stageResults[stage] ??= {
            at: new Date().toISOString(),
            event: 'not-run',
            status: 'NOT_RUN',
            details: {},
          }
        }
      }
      save(reportFile, report)
      const handlers: Record<string, () => Promise<undefined | { status: 'UNSUPPORTED' }>> = {
        'relay-metadata': async () => {
          phase = 'load-chain-metadata'
          const response = await fetch('https://api.relay.link/chains', {
            signal: AbortSignal.timeout(20_000),
          })
          assert(response.ok)
          relayChains = ((await response.json()) as { chains: typeof relayChains }).chains
        },
        ...Object.fromEntries(
          chainIds.map((id) => [
            `${chains[id].name}-rpc`,
            async () => {
              phase = `verify-chain-${id}`
              assert.equal(await publicClient(id).getChainId(), id)
            },
          ]),
        ),
        'base-merchant-gas': () =>
          topup('base-merchant-gas', asset(8453, zeroAddress, merchant.address), baseGasTopup),
        'mppx-relay-payment': () => payment('mppx'),
        'x402-relay-payment': () => payment('x402'),
        'base-payer-gas': () => topup('base-payer-gas', asset(8453, zeroAddress), baseGasTopup),
        'tempo-to-base-ousd': () => topup('tempo-to-base-ousd', asset(8453), roundtripOutbound),
        'base-deposit-to-tempo': () =>
          topup('base-deposit-to-tempo', asset(4217), roundtripReturn, asset(8453), true),
      }
      for (const entry of matrix.cases) {
        const quote = entry.quote
        if (!quote) continue
        assert(entry.readOnly && entry.group === 'quotes')
        assert(isChainId(quote.from) && isChainId(quote.to))
        assert(quoteAmounts.includes(quote.amount))
        handlers[entry.id] = async () => {
          phase = 'read-only-quote'
          let rejection: string | undefined
          const route = RelayProtocolRoute.create({
            fetch: async (...args) => {
              const response = await fetch(...args)
              if (!response.ok) {
                const body: unknown = await response
                  .clone()
                  .json()
                  .catch(() => undefined)
                rejection = quoteRejection(response.status, body)
                log('quote.rejected', {
                  httpStatus: response.status,
                  code: rejection ?? 'UNCLASSIFIED',
                })
              }
              return response
            },
            useDepositAddress: quote.depositAddress,
            guarantees: ({ quote, request }) => ({
              maxAmountIn: BigInt(quote.details?.currencyIn?.amount ?? '0'),
              fees: [],
              expiresAt: request.deadlineAt,
            }),
            status: () => ({ status: 'actionRequired' }),
            submit: () => {
              throw Error('Quote-only case cannot execute')
            },
          })
          let result: Awaited<ReturnType<typeof route.quote>>
          try {
            result = await route.quote({
              operationId: entry.id,
              from: asset(quote.from),
              to: asset(quote.to),
              amountOut: BigInt(quote.amount),
              deadlineAt: Date.now() + fundingLimits.deadlineMs,
              maxSlippageBps: fundingLimits.maxSlippageBps,
              signal: AbortSignal.timeout(20_000),
            })
          } catch (error) {
            if (
              quote.from === 4217 &&
              quote.depositAddress &&
              rejection === 'STRICT_ORIGIN_UNSUPPORTED'
            ) {
              log('quote.unsupported', { code: rejection })
              return { status: 'UNSUPPORTED' as const }
            }
            throw error
          }
          log('quote.available', {
            amountIn: result.amountIn.toString(),
            amountOut: quote.amount,
            fromChain: quote.from,
            toChain: quote.to,
            depositAddress: quote.depositAddress,
          })
        }
      }
      assert(
        matrix.cases.every((entry) => handlers[entry.id]),
        'Matrix case has no implementation',
      )
      const passed = await runMatrix({
        cases: matrix.cases,
        selected,
        report,
        save: (value) => save(reportFile, value),
        summarize: errorSummary,
        onResult: (id, result) => {
          activeCase = id
          phase = 'matrix-scheduling'
          log('matrix.case', { id, status: result.status, blockers: result.blockers })
        },
        execute: async (id) => {
          activeCase = id
          phase = 'matrix-case-start'
          log('matrix.case-start')
          try {
            const outcome = await handlers[id]?.()
            log(outcome?.status === 'UNSUPPORTED' ? 'stage.unsupported' : 'stage.passed')
            return outcome
          } catch (error) {
            log('matrix.case-error', { errors: errorSummary(error) })
            throw error
          }
        },
      })
      log('matrix.summary', {
        reportFile,
        cases: Object.fromEntries(
          Object.entries(report.cases).map(([id, result]) => [id, result.status]),
        ),
      })
      if (!passed) process.exitCode = 1
    }

    await main().catch((error) => {
      log('run.stopped', {
        errors: errorSummary(error),
        resultsFile: stateFile,
        operationFile: activeCase ? operationFile(activeCase) : undefined,
        statusFile: activeCase ? join(runDir, `${activeCase}-status.json`) : undefined,
        nextAction:
          phase === 'check-existing-case'
            ? 'Existing case blocked: reconcile saved operation before retrying.'
            : 'Inspect saved provider status and receipts; do not delete operations or reservations.',
      })
      console.error(
        `Stopped at ${activeCase || 'setup'} / ${phase}; inspect sanitized results and reconcile before retrying.`,
      )
      process.exitCode = 1
    })
  })
}
