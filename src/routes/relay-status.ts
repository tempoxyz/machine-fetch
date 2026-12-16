import type { Hex } from 'viem'
import { FundingError } from '../core/errors.js'
import { isRecord } from '../core/validate.js'
import type {
  BoundedCrossChainQuote,
  CrossChainOperation,
  CrossChainStatus,
} from '../interfaces/cross-chain.js'
import { confirmedDelivery, type DeliveryState, hash32 } from './evm-delivery.js'
import { isTempo } from './evm-tx.js'
import { orderDeadlineOf } from './relay-order.js'
import { check } from './shared.js'

/**
 * What status polling needs: delivery state, Relay's endpoint, and whether the route quotes deposit
 * addresses, whose order data it never validates.
 */
export type RelayStatusOptions = DeliveryState &
  Readonly<{ fetch: typeof globalThis.fetch; url: string; useDepositAddress: boolean }>

/** Relay fills with one or a few transactions; more is malformed, not more RPC work. */
const maxDestinationHashes = 8
const pendingStatuses: readonly unknown[] = [
  'waiting',
  'depositing',
  'pending',
  'submitted',
  'delayed',
]
/**
 * Relay reports a request it has seen no deposit for as `waiting`. Once its order deadline, or a
 * Tempo deposit's expiry, is this far behind the local clock, no deposit can still be filled, so the
 * request is `refunded`: nothing was taken, or Relay refunds a late deposit.
 */
const noDepositGraceMs = 60_000

/**
 * Default `status`: reads Relay's intent status. Success also needs every reported destination
 * transaction to have a successful receipt when a destination client is configured.
 */
export async function viemStatus(
  viem: RelayStatusOptions,
  operation: CrossChainOperation<BoundedCrossChainQuote>,
  { signal }: Readonly<{ signal: AbortSignal }>,
): Promise<CrossChainStatus> {
  const reference = operation.reference ?? operation.quote.reference
  const { fetch } = viem
  let response: Response
  try {
    response = await fetch(
      `${viem.url}/intents/status/v3?requestId=${encodeURIComponent(reference)}`,
      { signal },
    )
  } catch {
    // A network failure is polled again until the deadline; cancellation is not.
    signal.throwIfAborted()
    return { status: 'pending' }
  }
  if (response.status === 429 || response.status >= 500) return { status: 'pending' }
  if (!response.ok)
    throw new FundingError(`Relay Protocol status request failed with HTTP ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    // The connection can fail while the body streams; poll again unless cancelled.
    signal.throwIfAborted()
    return { status: 'pending' }
  }
  const status = isRecord(body) ? body.status : undefined
  if (status === 'refund') return { status: 'refunded' }
  if (status === 'failure') return { status: 'actionRequired' }
  if (status === 'waiting' && noDepositPossible(viem, operation)) return { status: 'refunded' }
  if (pendingStatuses.includes(status)) return { status: 'pending' }
  check(status === 'success', 'Relay Protocol reported an unknown status')
  // A success status means the body is an object.
  const hashes = (body as Record<string, unknown>).txHashes
  check(
    Array.isArray(hashes) &&
      hashes.length > 0 &&
      hashes.length <= maxDestinationHashes &&
      hashes.every((hash) => typeof hash === 'string' && hash32.test(hash)),
    'Relay Protocol success has no destination transaction',
  )
  return confirmedDelivery(
    viem,
    operation.request.to,
    Object.freeze([...(hashes as Hex[])]),
    signal,
  )
}

/**
 * Whether a request Relay has seen no deposit for can no longer receive one that fills: its saved
 * order's deadline passed, or, for a deposit-address quote on Tempo, the quote expired, after which
 * the expiring-nonce transfer cannot land. A deposit-address quote's order data is never validated,
 * so its deadline is never read; a deposit-address transfer outside Tempo has no such bound.
 */
function noDepositPossible(
  viem: Pick<RelayStatusOptions, 'clients' | 'useDepositAddress'>,
  operation: CrossChainOperation<BoundedCrossChainQuote>,
): boolean {
  const client = viem.clients[operation.request.from.chainId]
  const deadlineAt =
    (viem.useDepositAddress ? undefined : orderDeadlineOf(operation.quote.data)) ??
    (client && isTempo(client) ? operation.quote.expiresAt : undefined)
  // Stryker disable next-line ConditionalExpression: without a deadline the sum is NaN, so the comparison is false either way
  return deadlineAt !== undefined && Date.now() > deadlineAt + noDepositGraceMs
}
