import type { Spend } from 'mppx/client'
import { InvalidConfigurationError, LimitExceededError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { createFunding } from '../core/prepare.js'
import { neverAborted } from '../core/time.js'
import { assertOperationId, assertPayer, isRecord } from '../core/validate.js'
import type { Funder } from '../interfaces/funder.js'
import type { MachineFetchOptions, PaymentRequirement } from '../interfaces/payment.js'
import type { FundingPolicy } from '../interfaces/policy.js'

/** Options for {@link mppxFunder}: machine-fetch funders, the payer, and funding policy. */
export type MppxFunderOptions = Readonly<{
  /**
   * Ordered machine-fetch funders, such as an `EvmFunder` or a `CrossChainFunder`. As in
   * `MachineFetch.create`, only the first whose `resolve` matches a payment prepares funds; a
   * payment none matches is paid from the wallet's balance.
   */
  funders: readonly Funder[]
  /**
   * Account that signs the mppx credentials. Funders that deliver funds to an account reject a
   * payment they would fund for a different one. Unset, funders cannot check the payer.
   */
  payer?: string | undefined
  /**
   * Returns the operation ID of the payment mppx is about to sign, which cross-chain funders
   * record their durable operations under. Return the ID persisted for the request to recover
   * funding interrupted by a crash; use one ID per payment.
   * @default a random ID per payment
   */
  operationId?: ((context: Spend.Context) => string) | undefined
}> &
  FundingPolicy

/** mppx client options, which mppx enforces itself before any funder runs. */
const mppxKeys = new Set(['authorize', 'maxPayment', 'tokens'])

/** `MachineFetch.create` options that apply to the whole paid request, not to funding. */
const machineFetchKeys = Object.keys({
  allowRepay: true,
  authorize: true,
  maxPayment: true,
  onFundingComplete: true,
  onPaymentComplete: true,
  onPaymentFailed: true,
  onPaymentReady: true,
  onPaymentRequired: true,
  tokens: true,
} satisfies Record<Exclude<keyof MachineFetchOptions, keyof MppxFunderOptions>, true>)

/**
 * Adapts machine-fetch funders into one mppx funder. mppx checks `maxPayment` and `authorize`
 * and then calls it before signing; it plans the payment against the funding policy and runs the
 * first matching funder, so its rejection stops signing.
 */
export function mppxFunder(options: MppxFunderOptions): Spend.Funder {
  if (!isRecord(options))
    throw new InvalidConfigurationError('MppxFunder.from options must be an object')
  for (const key of machineFetchKeys)
    if (key in options)
      throw new InvalidConfigurationError(
        mppxKeys.has(key)
          ? `${key} is an mppx client option, which MppxFunder.from would ignore; pass it to Mppx.create or Fetch.from`
          : `${key} is not an MppxFunder.from option; mppx reports payments through its own events`,
      )
  const { funders, operationId, payer } = options
  if (!Array.isArray(funders) || funders.length === 0)
    throw new InvalidConfigurationError('funders must be a non-empty array')
  if (payer !== undefined) assertPayer(payer)
  if (operationId !== undefined && typeof operationId !== 'function')
    throw new InvalidConfigurationError('operationId must be a function')
  const funding = createFunding(options)
  // One operation funds one payment: a second payment under an ID that funded one, or is funding
  // one, would make a durable funder resume or reject the earlier operation instead.
  const funded = new Set<string>()
  const inFlight = new Set<string>()
  return Object.freeze({
    async fund(requirement: Spend.Requirement, context: Spend.Context) {
      const id = operationId ? operationId(context) : crypto.randomUUID()
      assertOperationId(id)
      if (funded.has(id) || inFlight.has(id))
        throw new LimitExceededError('Operation already funded a payment', {
          hint: 'Return a new operation ID from `operationId` for each payment.',
        })
      inFlight.add(id)
      try {
        const prepared = await funding(
          mppxRequirement({ requirement, challenge: context.challenge }),
          Object.freeze({
            operationId: id,
            signal: context.signal ?? neverAborted(),
            ...(payer === undefined ? {} : { payer }),
          }),
        )
        // mppx signs without funder context, so a funder that relies on it must fail closed.
        if (prepared?.context !== undefined)
          throw new InvalidConfigurationError('mppx funders cannot provide credential context')
        funded.add(id)
        // Keeps the latest 10,000 funded IDs, as `MachineFetch.create` does.
        if (funded.size > 10_000) funded.delete(funded.values().next().value as string)
      } finally {
        inFlight.delete(id)
      }
    },
  })
}

/** Options for {@link mppxRequirement}: what mppx hands a funder. */
export type MppxRequirementOptions = Readonly<{
  /** The payment mppx normalized from the selected challenge. */
  requirement: Spend.Requirement
  /** The selected challenge; its `realm` becomes the requirement's `resource`. */
  challenge: Spend.Context['challenge']
}>

/**
 * Converts the payment mppx hands its funders into a machine-fetch requirement. mppx sets
 * `currency` and `decimals` only from its own client configuration, never from the challenge.
 */
export function mppxRequirement({
  requirement,
  challenge,
}: MppxRequirementOptions): PaymentRequirement {
  const { amount, asset, currency, decimals, intent, method, network, protocol, recipient } =
    requirement
  return immutableSnapshot({
    protocol,
    method,
    intent,
    network,
    asset,
    amount,
    ...(recipient === undefined ? {} : { recipient }),
    resource: challenge.realm,
    ...(currency === undefined ? {} : { currency }),
    ...(decimals === undefined ? {} : { decimals }),
  })
}
