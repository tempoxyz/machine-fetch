import type { Hex } from 'viem'
import { erc20Abi, parseEventLogs, zeroAddress } from 'viem'
import { getBalance, getBlockNumber, getTransactionReceipt } from 'viem/actions'
import { FundingError } from '../core/errors.js'
import { sleep } from '../core/time.js'
import type { CrossChainStatus, EvmTokenAccount } from '../interfaces/cross-chain.js'
import { clientFor, type EvmClients, tokenBalance } from './evm-tx.js'
import { same } from './shared.js'

/** Clients, and the highest delivery block seen per destination account, for balance reads. */
export type DeliveryState = Readonly<{ clients: EvmClients; settled: Map<string, bigint> }>

/** A lagging destination RPC gets this many tries to reach the delivery block. */
const settledReadAttempts = 4
const settledReadPauseMs = 250
/** A 32-byte transaction hash. */
export const hash32 = /^0x[\da-fA-F]{64}$/

/**
 * Completes a delivery the provider reported. With a destination client, every destination
 * transaction needs a successful receipt, and later balance reads for the account wait for the
 * latest of their blocks; a receipt that cannot be read yet keeps the operation pending.
 */
export async function confirmedDelivery(
  viem: DeliveryState,
  destination: EvmTokenAccount,
  destinationTxs: readonly Hex[],
  signal: AbortSignal,
): Promise<CrossChainStatus> {
  const client = viem.clients[destination.chainId]
  if (!client) return { status: 'completed', destinationTxs }
  let delivered = 0n
  for (const hash of destinationTxs) {
    signal.throwIfAborted()
    let receipt: Awaited<ReturnType<typeof getTransactionReceipt>>
    try {
      receipt = await getTransactionReceipt(client, { hash })
    } catch {
      // The destination RPC may lag Relay or fail transiently; poll again until the deadline.
      return { status: 'pending' }
    }
    if (receipt.status !== 'success') return { status: 'actionRequired' }
    // Stryker disable next-line EqualityOperator: on equal blocks either comparison keeps the same value
    if (receipt.blockNumber > delivered) delivered = receipt.blockNumber
  }
  // Balance reads for this account wait for this block, so a lagging RPC node cannot hide delivery.
  const key = accountKey(destination)
  // Stryker disable next-line EqualityOperator: on equal blocks either comparison stores the same value
  if (delivered > (viem.settled.get(key) ?? 0n)) viem.settled.set(key, delivered)
  return { status: 'completed', destinationTxs }
}

/**
 * Reads how much of an ERC-20 one destination transaction transferred to an account, from its
 * receipt's `Transfer` logs. A failed transaction, a value that is not a transaction hash, and the
 * native asset, whose transfers leave no log, count as nothing delivered.
 */
export async function viemDelivered(
  viem: Pick<DeliveryState, 'clients'>,
  { account, transaction }: Readonly<{ account: EvmTokenAccount; transaction: string }>,
): Promise<bigint> {
  const client = clientFor(viem.clients, account.chainId)
  if (!hash32.test(transaction) || same(account.asset, zeroAddress)) return 0n
  const receipt = await getTransactionReceipt(client, { hash: transaction as Hex })
  if (receipt.status !== 'success') return 0n
  // Stryker disable next-line StringLiteral: Approval logs have no `to`, so the filter drops them anyway
  return parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs })
    .filter((log) => same(log.address, account.asset) && same(log.args.to, account.owner))
    .reduce((total, log) => total + log.args.value, 0n)
}

/**
 * Reads an account's token balance on its chain, or its native balance for the zero address. After
 * a delivery to the account, the read waits until the RPC reaches the delivery block and reads at
 * that height or later.
 */
export async function viemBalance(viem: DeliveryState, account: EvmTokenAccount): Promise<bigint> {
  const client = clientFor(viem.clients, account.chainId)
  const read = (blockNumber: bigint | undefined): Promise<bigint> =>
    same(account.asset, zeroAddress)
      ? getBalance(client, { address: account.owner, blockNumber } as never)
      : tokenBalance(client, account, blockNumber)
  const delivered = viem.settled.get(accountKey(account))
  if (delivered === undefined) return read(undefined)
  let failure: unknown
  for (let attempt = 1; ; attempt++) {
    try {
      const head = await getBlockNumber(client, { cacheTime: 0 })
      if (head >= delivered) return await read(head)
    } catch (cause) {
      // A load-balanced backend behind the head may not serve that block yet.
      failure = cause
    }
    if (attempt === settledReadAttempts)
      throw new FundingError('Destination RPC has not reached the delivery block', {
        cause: failure,
      })
    await sleep(settledReadPauseMs)
  }
}

function accountKey(account: EvmTokenAccount): string {
  return `${account.chainId}:${account.asset.toLowerCase()}:${account.owner.toLowerCase()}`
}
