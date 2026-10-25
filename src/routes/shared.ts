import type { Address } from 'viem'
import { FundingError, FundingLimitError, SourceBalanceError } from '../core/errors.js'
import type { CrossChainRequest, EvmTokenAccount } from '../interfaces/cross-chain.js'

/**
 * Reads how much of a token the signer of a source account may still spend, in atomic units, or
 * `undefined` when it is unrestricted, such as an access key's remaining spending limit.
 */
export type SpendLimit = (
  input: Readonly<{
    /** Network of the token. */
    network: string
    /** Token the limit applies to. */
    token: Address
    /** Account that holds the token; its signer, such as an access key, carries the limit. */
    owner: Address
  }>,
) => bigint | undefined | Promise<bigint | undefined>

/** Whether `value` is a string equal to `expected`, ignoring letter case, as addresses compare. */
export function same(value: unknown, expected: string): boolean {
  return typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()
}

/** Throws a FundingError with `message` unless `condition` holds. */
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new FundingError(message)
}

/** The source account's balance, read through `read` and checked to be a non-negative bigint. */
export async function readSourceBalance(
  read: (account: EvmTokenAccount) => bigint | Promise<bigint>,
  request: CrossChainRequest,
  route: string,
): Promise<bigint> {
  const held: unknown = await read(request.from)
  if (typeof held !== 'bigint' || held < 0n)
    throw new FundingError(`${route} source balance must be a non-negative bigint`)
  return held
}

/**
 * Refuses a quote whose debit the funding account does not hold, before anything is signed; an
 * unread balance refuses nothing. `what` names the debit, such as `Stargate send`, and `detail`
 * what it includes.
 */
export function assertCovers(
  request: CrossChainRequest,
  held: bigint | undefined,
  required: bigint,
  what: string,
  detail: string,
): void {
  // Stryker disable next-line ConditionalExpression: undefined < bigint is false, so the guard only narrows
  if (held !== undefined && held < required)
    throw new SourceBalanceError(
      { network: request.from.network, asset: request.from.asset, required, held },
      {
        message: `${what} needs ${required} atomic units of ${request.from.asset}${detail}; the funding account holds ${held}`,
      },
    )
}

/**
 * Refuses a quote whose signer cannot spend `required` of `token` under its spending limit,
 * before anything is signed. Every approval and every pull of the token counts against the limit.
 */
export async function assertSpendLimit(
  spendLimit: SpendLimit,
  request: CrossChainRequest,
  token: Address,
  required: bigint,
  route: string,
): Promise<void> {
  const { network, owner } = request.from
  const limit: unknown = await spendLimit({ network, token, owner })
  if (limit === undefined) return
  if (typeof limit !== 'bigint' || limit < 0n)
    throw new FundingError(`${route} spendLimit must return a non-negative bigint or undefined`)
  if (limit < required)
    throw new FundingLimitError(
      { network, asset: token, required, limit, setting: 'spendLimit' },
      {
        message: `${route} needs ${required} atomic units of the spending limit for ${token}; ${limit} remains`,
      },
    )
}
