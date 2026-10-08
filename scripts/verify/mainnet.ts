import assert from 'node:assert/strict'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { mppxFetch } from 'machine-fetch/mppx'
import type { EvmAccount } from 'machine-fetch/presets'
import { type RelayOperation, relayFund } from 'machine-fetch/relay'
import { relayProtocol, resumableRelayProtocol } from 'machine-fetch/relay/protocol'
import { x402Fetch } from 'machine-fetch/x402'
import { evm } from 'mppx/client'
import {
  type Address,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  erc20Abi,
  fallback,
  type Hex,
  http,
  type PrivateKeyAccount,
  parseAbi,
  zeroAddress,
} from 'viem'
import { prepareTransactionRequest, sendTransaction, waitForTransactionReceipt } from 'viem/actions'
import { base, mainnet, tempo } from 'viem/chains'
import { withServer } from '../../test/e2e/servers/runtime.js'
import { x402Server } from '../../test/e2e/servers/x402-server.js'
import {
  type MatrixCase,
  type MatrixReport,
  recordStage,
  runMatrix,
  selectCases,
} from './matrix.js'
import { errorSummary } from './relay-diagnostics.js'
import {
  canRecoverLegacyAuthorization,
  canResumeFunding,
  canRetryValidation,
} from './relay-retry.js'
import { quoteRejection, readSettledBalance } from './relay-rpc.js'
import { authorizationEvents, verifySettlement } from './relay-settlement.js'
import { relayCalls } from './relay-validation.js'
import { read, save, stringify } from './store.js'
import { loadAccount, type WalletRecord } from './wallets.js'

/** Runs the opt-in funded verification suite; importing this module has no side effects. */
export async function verify() {
  const registryFile = process.env.WALLET_REGISTRY
  assert(registryFile, 'WALLET_REGISTRY required')
  const root = dirname(registryFile)
  const lockPath = join(root, 'mainnet-run.lock')
  const lock = openSync(lockPath, 'wx', 0o600)
  try {
    const runDir = join(root, 'relay-2026-10-07')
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
    const ousd = {
      4217: '0x20c0000000000000000000006a37da5c996874be',
      8453: '0xb2000000000000000000002feb517dfec7415344',
      1: '0x9f6f3991d525015a6f8caf062c83b62fd3ac4436',
    } as const
    const baseUsdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as const
    const networks = { 4217: tempo.extend({ feeToken: ousd[4217] }), 8453: base, 1: mainnet }
    type ChainId = keyof typeof networks
    const rpc = {
      4217: 'https://rpc.tempo.xyz',
      8453: 'https://mainnet.base.org',
      1: 'https://ethereum.publicnode.com',
    }
    const publicClient = (id: ChainId) =>
      createPublicClient({
        chain: networks[id],
        transport:
          id === 8453
            ? fallback(
                [
                  http(process.env.BASE_READ_RPC_URL ?? rpc[id], { retryCount: 1 }),
                  http('https://base-rpc.publicnode.com', { retryCount: 1 }),
                ],
                { shouldThrow: () => false },
              )
            : http(rpc[id]),
        pollingInterval: 1_000,
      })
    const asset = (
      chainId: ChainId,
      token: Address = ousd[chainId],
      address: Address = payer.address,
    ): EvmAccount => ({
      account: address,
      asset: token,
      chainId,
      network: `eip155:${chainId}`,
      decimals: token === zeroAddress ? 18 : 6,
      currency: token === zeroAddress ? 'ETH' : 'USD',
    })
    const settlementBlocks = new Map<string, bigint>()
    const balanceKey = (account: EvmAccount) =>
      `${account.chainId}:${account.asset.toLowerCase()}:${account.account.toLowerCase()}`
    async function balance(account: EvmAccount) {
      const client = publicClient(account.chainId as ChainId)
      const readBalance = (blockNumber?: bigint) =>
        account.asset === zeroAddress
          ? client.getBalance({
              address: account.account,
              ...(blockNumber === undefined ? {} : { blockNumber }),
            })
          : client.readContract({
              address: account.asset,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [account.account],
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

    type Ledger = {
      limit: string
      reservations: { id: number; case: string; maximumDebit: string }[]
    }
    const ledgerFile = join(root, 'mainnet-ledger.json')
    const ledger = read<Ledger>(ledgerFile)
    const totalLimit = BigInt(process.env.MAX_TOTAL_MICROUSD ?? ledger.limit)
    assert(totalLimit > 0n && totalLimit <= 4_990_000n, 'Total limit must be at most $4.99')
    ledger.limit = totalLimit.toString()
    let phase = 'initializing'
    let activeCase = ''
    let trackingWork = false
    const stateFile = join(runDir, 'results.json')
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

    function checkBudget(amount: bigint) {
      assert(amount >= 0n)
      const total = ledger.reservations.reduce((sum, entry) => sum + BigInt(entry.maximumDebit), 0n)
      assert(total + amount <= totalLimit, 'BUDGET_EXHAUSTED')
    }
    function reserve(amount: bigint) {
      checkBudget(amount)
      ledger.reservations.push({
        id: ledger.reservations.length + 1,
        case: activeCase,
        maximumDebit: amount.toString(),
      })
      save(ledgerFile, ledger)
      const reserved = ledger.reservations.reduce(
        (sum, entry) => sum + BigInt(entry.maximumDebit),
        0n,
      )
      log('budget.reserved', {
        debitMicroUsd: amount.toString(),
        reservedMicroUsd: reserved.toString(),
        remainingMicroUsd: (totalLimit - reserved).toString(),
      })
    }
    const ceil = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor
    // A deliberately conservative native-gas valuation: $10,000/ETH. Full native balance
    // bounds Base execution and L1 data fees together; no concurrent funding is permitted.
    async function feeBound(chain: ChainId, address: Address) {
      if (chain === 4217) return 4_000n
      const native = await publicClient(chain).getBalance({ address })
      return ceil(native * 10_000_000_000n, 10n ** 18n)
    }
    let chains: { id: number; protocol?: { v2?: { depository?: Address } } }[] = []
    function depository(chainId: number) {
      const value = chains.find((chain) => chain.id === chainId)?.protocol?.v2?.depository
      assert(value)
      return value
    }
    async function sendCall(
      chainId: ChainId,
      call: { to: Address; data: Hex; value: bigint },
      inputDebit: bigint,
    ) {
      phase = 'prepare-source-transaction'
      log('transaction.preparing', { chainId, inputDebit: inputDebit.toString() })
      const wallet = createWalletClient({
        account: payerKey,
        chain: networks[chainId],
        transport: http(rpc[chainId]),
      })
      const prepared = await prepareTransactionRequest(
        wallet,
        chainId === 4217
          ? ({
              account: payerKey,
              calls: [call],
              nonceKey: 'expiring',
              validBefore: Math.floor(Date.now() / 1000) + 25,
            } as never)
          : { account: payerKey, ...call },
      )
      const gas = prepared.gas ?? 0n
      const maxFee = prepared.maxFeePerGas ?? 0n
      assert(gas > 0n && maxFee > 0n)
      const gasUsd =
        chainId === 4217 ? ceil(gas * maxFee, 10n ** 12n) : await feeBound(chainId, payer.address)
      assert(gasUsd <= (chainId === 4217 ? 2_000n : 250_000n))
      reserve(inputDebit + gasUsd)
      phase = 'submit-source-transaction'
      const hash = await sendTransaction(wallet, { ...prepared, account: payerKey } as never)
      const path = join(runDir, 'source-transactions.json')
      const transactions = existsSync(path) ? read<unknown[]>(path) : []
      transactions.push({ case: activeCase, chainId, hash, inputDebit, maximumGasUsd: gasUsd })
      save(path, transactions)
      log('transaction.submitted', { chainId, hash })
      phase = 'wait-source-receipt'
      const receipt = await waitForTransactionReceipt(wallet, { hash, timeout: 60_000 })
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
      return resumableRelayProtocol({
        useDepositAddress,
        async guarantees(quote, request) {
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
              ? 4_000n
              : await publicClient(request.from.chainId as ChainId).getBalance({
                  address: request.from.account,
                })
          return {
            maxAmountIn: BigInt(quote.details?.currencyIn?.amount ?? '0'),
            expiresAt: Math.min(request.deadline, Math.floor(Date.now() / 1000) + 25),
            fees: [
              {
                kind: 'gas' as const,
                network: request.from.network,
                asset: request.from.chainId === 4217 ? ousd[4217] : zeroAddress,
                amount: gas,
                includedInAmountIn: false,
              },
            ],
          }
        },
        async submit(quote, request) {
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
          assert(input <= 250_000n, 'SOURCE_DEBIT_LIMIT')
          const gasPerCall =
            request.from.chainId === 4217
              ? 2_000n
              : await feeBound(request.from.chainId as ChainId, request.from.account)
          checkBudget(input + gasPerCall * BigInt(calls.length))
          for (const [index, call] of calls.entries()) {
            request.signal.throwIfAborted()
            await sendCall(
              request.from.chainId as ChainId,
              call,
              index === calls.length - 1 ? BigInt(quote.details?.currencyIn?.amount ?? '0') : 0n,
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
            txHashes: (result.txHashes ?? [])
              .filter((hash) => /^0x[0-9a-fA-F]{64}$/.test(hash))
              .slice(0, 20),
            originChainId: operation.request.from.chainId,
            destinationChainId: operation.request.to.chainId,
          })
          if (result.status === 'success') {
            assert(result.txHashes?.length, 'Relay success requires a destination receipt')
            phase = 'verify-destination-receipt'
            for (const hash of result.txHashes ?? []) {
              assert(/^0x[0-9a-fA-F]{64}$/.test(hash))
              log('destination.receipt-check', { chainId: operation.request.to.chainId, hash })
              const receipt = await publicClient(
                operation.request.to.chainId as ChainId,
              ).waitForTransactionReceipt({ hash, timeout: 60_000 })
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
        return existsSync(file) ? read<RelayOperation>(file) : undefined
      },
      claim(operation: RelayOperation) {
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
        const operation = read<RelayOperation>(operationFile(id))
        assert(!operation.reference || operation.reference === reference)
        save(operationFile(id), { ...operation, reference })
      },
    }
    function funding(from: EvmAccount, to: EvmAccount, useDepositAddress = false) {
      return relayFund({
        from,
        to,
        routes: [makeRoute(useDepositAddress)],
        balance,
        id: () => activeCase,
        operations,
        timeoutMs: 15_000,
        pollIntervalMs: 1_000,
      })
    }
    const policy = { maxPayment: 10_000n, maxSlippageBps: 50, deadlineSeconds: 120 }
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
        for (let from = bridgeReceipt.blockNumber; from <= head; from += 500n) {
          const to = from + 499n < head ? from + 499n : head
          log('payment.authorization-search', {
            fromBlock: from.toString(),
            toBlock: to.toString(),
          })
          const matches = await client.getContractEvents({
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
      assert(hash && /^0x[0-9a-fA-F]{64}$/.test(hash), 'Invalid settlement transaction hash')
      const settlementHash = hash as Hex
      log('payment.settlement-receipt-check', { hash: settlementHash })
      const receipt = await client.getTransactionReceipt({ hash: settlementHash })
      verifySettlement(receipt, {
        token: baseUsdc,
        payer: payer.address,
        merchant: merchant.address,
        nonce: authorization.nonce,
        amount: 10_000n,
      })
      save(savedFile, { hash: settlementHash, blockNumber: receipt.blockNumber })
      return { hash: settlementHash, blockNumber: receipt.blockNumber, amount: '10000' }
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
      const retryable =
        canRetryValidation({
          status: previous?.status,
          phase: previous?.phase,
          hasOperation: existsSync(operationFile(name)),
          hasReservation: ledger.reservations.some((entry) => entry.case === name),
          hasTransaction: transactions.some((entry) => entry.case === name),
        }) ||
        (Boolean(previous) &&
          !existsSync(operationFile(name)) &&
          !ledger.reservations.some((entry) => entry.case === name) &&
          !transactions.some((entry) => entry.case === name))
      let resumed = false
      if (previous && !retryable) {
        const recovery = {
          name,
          status: previous.status,
          phase: previous.phase,
          hasOperation: existsSync(operationFile(name)),
          authorizationCount: existsSync(join(runDir, 'payment-authorizations.json'))
            ? read<RecordedAuthorization[]>(join(runDir, 'payment-authorizations.json')).filter(
                (entry) => entry.case === name,
              ).length
            : 0,
          reservationDebits: ledger.reservations
            .filter((entry) => entry.case === name)
            .map((entry) => BigInt(entry.maximumDebit)),
          sourceDebits: transactions
            .filter((entry) => entry.case === name)
            .map((entry) => entry.inputDebit + entry.maximumGasUsd),
        }
        const isTopup = [
          'base-merchant-gas',
          'base-payer-gas',
          'tempo-to-base-ousd',
          'base-deposit-to-tempo',
        ].includes(name)
        let legacy = false
        if (!isTopup && !canResumeFunding(recovery)) {
          phase = 'reconcile-legacy-authorization'
          assert(
            !existsSync(join(runDir, 'payment-authorizations.json')),
            'Use recorded authorization metadata for newer failures',
          )
          const progress = readFileSync(join(runDir, 'progress.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { case: string; event: string; at: string })
          const attempts = progress.filter(
            (entry) => entry.case === name && entry.event === 'payment.authorizing',
          )
          assert(
            canRecoverLegacyAuthorization({ ...recovery, authorizationCount: attempts.length }),
            'Legacy recovery evidence does not match',
          )
          const signedAt = Date.parse(attempts[0]?.at ?? '')
          assert(Number.isFinite(signedAt))
          // The legacy local server used mppx 0.9.1's five-minute default challenge.
          // The challenge predates authorization; add 30 seconds beyond that upper bound.
          const expiresBefore = BigInt(Math.ceil(signedAt / 1000) + 330)
          const block = await publicClient(8453).getBlock()
          log('authorization.expiry-check', {
            chainTimestamp: block.timestamp.toString(),
            retryAfter: new Date(Number(expiresBefore) * 1000).toISOString(),
          })
          assert(
            block.timestamp > expiresBefore,
            'Prior authorization may still be valid; wait until retryAfter',
          )
          legacy = true
        }
        const operation = operations.get(name)
        assert(operation && operation.id === name)
        if (!isTopup) {
          assert.equal(operation.request.to.account.toLowerCase(), payer.address.toLowerCase())
          assert.equal(operation.request.to.chainId, 8453)
          assert.equal(operation.request.to.asset.toLowerCase(), baseUsdc)
        }
        const result = await makeRoute().status(operation, { signal: AbortSignal.timeout(60_000) })
        assert.equal(result.status, 'completed', 'Existing bridge is not completed')
        const available = await balance(operation.request.to)
        if (!isTopup) assert(available >= 10_000n, 'Recovered payment balance is insufficient')
        if (legacy) {
          phase = 'verify-no-legacy-settlement'
          const status = read<{ txHashes: Hex[] }>(join(runDir, `${name}-status.json`))
          const hash = status.txHashes[0]
          assert(hash)
          const receipt = await publicClient(8453).getTransactionReceipt({ hash })
          const transfers = await publicClient(8453).getContractEvents({
            address: baseUsdc,
            abi: erc20Abi,
            eventName: 'Transfer',
            args: { from: payer.address, to: merchant.address },
            fromBlock: receipt.blockNumber,
            toBlock: 'latest',
          })
          assert.equal(transfers.length, 0, 'A payment transfer exists; reconcile its receipt')
          assert.equal(
            await balance(asset(8453, baseUsdc, merchant.address)),
            0n,
            'Merchant already has USDC; manual reconciliation required',
          )
          log('authorization.expired-unsettled', { retainedReservationMicroUsd: '10000' })
        }
        resumeOnlyCases.add(name)
        resumed = true
        log('case.reconciled', {
          available: available.toString(),
          reference: operation.reference ?? operation.quote.reference,
        })
      }
      assert(
        !previous || previous.status === 'BLOCKED' || retryable || resumed,
        'Reconcile a failed live case before retrying it',
      )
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
      to: EvmAccount,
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
          assert(
            !existsSync(operationFile(name)),
            'Legacy top-up requires its original target before recovery',
          )
          save(targetFile, { ...snapshot, before, from, to })
        }
        const funder = funding(from, to, depositAddress)
        const receipt = await funder.ensureBalance({
          minimum: snapshot.target,
          target: snapshot.target,
          operationId: activeCase,
          policy: { ...policy, sameCurrencyOnly: from.currency === to.currency },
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
        assert.equal(decoded.args[2], 10_000n)
        const gas = await feeBound(8453, merchant.address)
        assert(gas <= 20_000n)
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
        assert.equal(BigInt(message.value), 10_000n)
        phase = 'authorize-payment'
        log('payment.authorizing', { amount: '10000', chainId: 8453 })
        reserve(10_000n)
        const authorization = data.message as {
          nonce: Hex
          validAfter: bigint
          validBefore: bigint
        }
        assert(/^0x[0-9a-fA-F]{64}$/.test(authorization.nonce))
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
          amount: '10000',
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
        const options = {
          funders: [funder],
          policy,
          onEvent: (event: { type: string }) => {
            events.push(event.type)
          },
        }
        const paid =
          adapter === 'mppx'
            ? mppxFetch({
                ...options,
                methods: [evm({ account: guardedPayer, currencies: [evm.assets.base.USDC] })],
                maxPaymentRetries: 1,
              })
            : x402Fetch(
                new x402Client().register('eip155:8453', new ExactEvmScheme(guardedPayer)),
                options,
              )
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
              amount: '0.01',
              rpcUrl: rpc[8453],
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
          paid.dispose()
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
        assert.equal(after - initial, 10_000n)
        log('stage.passed')
        phase = 'verify-payment-events'
        log('payment.events', { events })
        assert.deepEqual(events, ['payment.challenge', 'funding.complete', 'payment.ready'])
        return { initial, after, events }
      })
    }
    async function main() {
      const matrix = JSON.parse(
        readFileSync(fileURLToPath(new URL('./relay-matrix.json', import.meta.url)), 'utf8'),
      ) as { version: number; cases: MatrixCase[] }
      assert.equal(matrix.version, 1)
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
          chains = ((await response.json()) as { chains: typeof chains }).chains
        },
        ...Object.fromEntries(
          (
            [
              ['tempo', 4217],
              ['base', 8453],
              ['ethereum', 1],
            ] as const
          ).map(([name, id]) => [
            `${name}-rpc`,
            async () => {
              phase = `verify-chain-${id}`
              assert.equal(await publicClient(id).getChainId(), id)
            },
          ]),
        ),
        'base-merchant-gas': () =>
          topup(
            'base-merchant-gas',
            asset(8453, zeroAddress, merchant.address),
            1_000_000_000_000n,
          ),
        'mppx-relay-payment': () => payment('mppx'),
        'x402-relay-payment': () => payment('x402'),
        'base-payer-gas': () =>
          topup('base-payer-gas', asset(8453, zeroAddress), 1_000_000_000_000n),
        'tempo-to-base-ousd': () => topup('tempo-to-base-ousd', asset(8453), 50_000n),
        'base-deposit-to-tempo': () =>
          topup('base-deposit-to-tempo', asset(4217), 10_000n, asset(8453), true),
      }
      for (const entry of matrix.cases) {
        const quote = entry.quote
        if (!quote) continue
        assert(entry.readOnly && entry.group === 'quotes')
        assert([4217, 8453, 1].includes(quote.from) && [4217, 8453, 1].includes(quote.to))
        assert(['10000', '50000'].includes(quote.amount))
        handlers[entry.id] = async () => {
          phase = 'read-only-quote'
          let rejection: string | undefined
          const route = relayProtocol({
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
            execute: () => {
              throw Error('Quote-only case cannot execute')
            },
          })
          let result: Awaited<ReturnType<typeof route.quote>>
          try {
            result = await route.quote({
              id: entry.id,
              from: asset(quote.from),
              to: asset(quote.to),
              amountOut: BigInt(quote.amount),
              deadline: Math.floor(Date.now() / 1000) + 120,
              maxSlippageBps: 50,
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
  } finally {
    closeSync(lock)
    unlinkSync(lockPath)
  }
}
