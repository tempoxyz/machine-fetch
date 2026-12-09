import type { Hex } from 'viem'
import {
  estimateFeesPerGas,
  prepareTransactionRequest,
  sendTransaction,
  waitForTransactionReceipt,
} from 'viem/actions'
import { FundingError, InvalidConfigurationError, UnsubmittedError } from '../core/errors.js'
import { untilDeadline } from '../core/time.js'
import type { CrossChainFee, CrossChainRequest } from '../interfaces/cross-chain.js'
import type { EvmClient } from '../interfaces/evm.js'
import type { DeliveryState } from './evm-delivery.js'
import {
  clientFor,
  estimateSourceGas,
  estimatingAccount,
  feeAmount,
  feeAsset,
  feeHeadroom,
  gasBudget,
  isTempo,
  l1DataFee,
  preparedCost,
  tempoSourceGas,
} from './evm-tx.js'
import { type Call, type RelayChains, relayCalls, withoutGas } from './relay-order.js'
import type { RelayApiQuote, RelayProtocolLimits } from './relay-protocol.js'
import { check, same } from './shared.js'

/** Shared configuration of the viem-backed defaults. */
export type RelayViem = DeliveryState &
  Readonly<{
    chains: RelayChains
    fetch: typeof globalThis.fetch
    url: string
    useDepositAddress: boolean
  }>

/**
 * Tempo source transactions expire with their quote; 25 seconds is the longest validity Tempo
 * accepts for an expiring nonce. Other chains send calls one at a time, so their quotes last until
 * the request deadline and an approval is never cut off from its deposit.
 */
const tempoQuoteValidityMs = 25_000
/**
 * Gas bound for a call that depends on an earlier one (a deposit after its approval) when the quote
 * gives none; it only sizes the declared fee, and signing still uses a fresh estimate.
 */
const dependentCallGas = 500_000n

/**
 * Default `guarantees`: verifies the steps, then bounds gas by twice the estimated cost of every
 * source transaction, priced in the asset the source chain charges. A Tempo transaction without
 * quoted gas is sized as signing sizes it (see {@link tempoSourceGas}). An estimation that fails
 * because the funding account cannot pay is reported as `Funder.SourceBalanceError`.
 */
export async function viemGuarantees(
  viem: RelayViem,
  { quote, request }: Readonly<{ quote: RelayApiQuote; request: CrossChainRequest }>,
): Promise<RelayProtocolLimits> {
  const { calls, deadlineAt } = await relayCalls(viem, quote, request)
  const client = clientFor(viem.clients, request.from.chainId)
  const account = estimatingAccount(client, request.from.owner)
  const tempoChain = isTempo(client)
  const amountIn = BigInt(quote.details.currencyIn.amount)
  // A Tempo transaction's `validBefore` is in whole seconds, so its quote expires on one.
  const expiresAt = tempoChain
    ? Math.floor(Math.min(deadlineAt, Date.now() + tempoQuoteValidityMs) / 1_000) * 1_000
    : deadlineAt
  let gas = 0n
  // OP-stack chains charge an L1 data fee on top of gas, in wei; zero on other chains.
  let l1Fee = 0n
  if (tempoChain && calls.some((call) => call.gas === undefined))
    // Tempo sends every call as one transaction, so the approval is in effect when the deposit runs.
    gas = await tempoSourceGas(
      client,
      {
        calls: calls.map(withoutGas),
        feeToken: feeAsset(client, request),
        validBefore: expiresAt / 1_000,
      },
      request,
      amountIn,
    )
  else
    for (const [index, call] of calls.entries()) {
      // A later call depends on the approval before it, which estimation cannot see.
      gas +=
        call.gas ??
        (index === 0
          ? await estimateSourceGas(client, { account, ...withoutGas(call) }, request, amountIn)
          : dependentCallGas)
      l1Fee += await l1DataFee(client, withoutGas(call))
    }
  const { maxFeePerGas } = await estimateFeesPerGas(client)
  const fee: CrossChainFee = {
    kind: 'gas',
    network: request.from.network,
    asset: feeAsset(client, request),
    amount: feeAmount(client, (gas * maxFeePerGas + l1Fee) * feeHeadroom),
    includedInAmountIn: false,
  }
  return {
    maxAmountIn: amountIn,
    fees: [fee],
    expiresAt,
  }
}

/**
 * Default `submit`: signs the reconstructed calls with the source client. Before each signature,
 * the prepared gas limit and fee cap must fit in the declared gas fee, so no signed transaction can
 * spend more than the quote allows. Tempo calls are one atomic transaction that expires with the
 * quote. The request ID is saved after the first transaction's checks and before its signature, so
 * a refusal before then, raised as an UnsubmittedError, leaves the claim releasable.
 */
export async function viemSubmit(
  viem: RelayViem,
  {
    quote,
    limits,
    request,
    save,
  }: Readonly<{
    quote: RelayApiQuote
    limits: RelayProtocolLimits
    request: CrossChainRequest
    /** Saves Relay's request ID as the reference; awaited once, before the first signature. */
    save: () => Promise<void>
  }>,
): Promise<{ reference: string }> {
  const { calls } = await relayCalls(viem, quote, request)
  const client = signer(viem, request)
  const tempoChain = isTempo(client)
  const asset = feeAsset(client, request)
  let budget = gasBudget(limits.fees, request, asset)
  const batches = tempoChain ? [calls] : calls.map((call) => [call])
  for (const [index, batch] of batches.entries()) {
    const prepared = (await prepareTransactionRequest(
      client,
      (tempoChain
        ? {
            account: client.account,
            calls: batch.map(({ to, data, value }) => ({ to, data, value })),
            feeToken: asset,
            nonceKey: 'expiring',
            validBefore: Math.floor(limits.expiresAt / 1_000),
          }
        : { account: client.account, ...withoutGas(batch[0] as Call) }) as never,
    )) as unknown as { gas: bigint; maxFeePerGas?: bigint }
    // An OP-stack chain adds its L1 data fee, priced now: the L1 base fee bounds it, not the
    // signature.
    const gasCost = preparedCost(client, prepared)
    const cost = gasCost + (tempoChain ? 0n : await l1DataFee(client, withoutGas(batch[0] as Call)))
    // Before the first signature nothing is signed or saved, so the funder can release the claim.
    const refusal = index === 0 ? UnsubmittedError : FundingError
    if (gasCost <= 0n || cost > budget)
      throw new refusal('Relay Protocol gas exceeds the quoted fee')
    budget -= cost
    request.signal.throwIfAborted()
    // Once an approval is out, its deposit must follow, so only the first signature checks expiry.
    if (index === 0) {
      if (limits.expiresAt <= Date.now())
        throw new UnsubmittedError('Relay Protocol quote expired before signing')
      // The request ID names the submission, so it is saved before anything is signed.
      await save()
      request.signal.throwIfAborted()
    }
    const hash: Hex = await sendTransaction(client, prepared as never)
    const receipt = await waitForTransactionReceipt(client, {
      hash,
      timeout: untilDeadline(request.deadlineAt),
    })
    check(receipt.status === 'success', 'Relay Protocol source transaction reverted')
  }
  // Quote parsing guarantees one request ID across the steps that carry one.
  return { reference: quote.steps.find((step) => step.requestId)?.requestId as string }
}

/** The source client, which must sign as the funding account. */
function signer(viem: RelayViem, request: CrossChainRequest): EvmClient {
  const client = clientFor(viem.clients, request.from.chainId)
  if (!same(client.account?.address, request.from.owner))
    throw new InvalidConfigurationError(
      'Relay Protocol source client must sign as the funding account',
    )
  return client
}
